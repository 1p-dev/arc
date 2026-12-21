/**
 * The event-loop lag monitor: one interval per process, whatever happens next.
 *
 * SIGUSR1 is an in-process reload on this runtime (`cli/gateway-cli/run-loop.ts`
 * closes the server and calls `start()` again in the same process), and the
 * config-change route reaches the same signal through `emitGatewayRestart()`.
 * `startGatewayServer` runs `runPlayerOneBootSequence` on every one of those passes,
 * so a boot step that creates a timer without a guard creates another one per
 * reload. This monitor was that step: after one reload the journal carried the
 * blocked warnings in pairs, and the count grew with the restarts
 * (old tracker #685).
 *
 * The guard is first-call-wins rather than dispose-and-restart, because the
 * monitor holds nothing that belongs to a particular boot -- the logger is the
 * gateway's module-scoped subsystem logger, the same object on every pass -- and
 * a restart would reset the lag baseline for no gain.
 *
 * The handle lives on a `resolveGlobalSingleton` slot rather than in module
 * scope, like every other boot-once registration in this tree
 * (`sessions/passthrough-reaper.ts`, `events/init.ts`,
 * `platform/component-versions.ts`): a module evaluated twice would otherwise
 * start a second interval that the first evaluation's guard cannot see.
 */

import type { PluginLogger } from "../plugins/types.js";
import { takeBusiestLaneSinceLastRead } from "../process/command-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { observeBootLoopLag } from "./boot-cpu-profiler.js";
import { openLateBootStepNames } from "./boot-profiler.js";
import { type LoopHolderActivity, takeLoopHoldersSinceLastRead } from "./loop-holders.js";
import { takePeriodicTasksSinceLastRead } from "./periodic-tasks.js";
import { maybeRollQueueReport, recordLoopBlock } from "./queue-metrics-report.js";
import { deepestQueue } from "./queue-metrics.js";
import { observeSteadyLoopLag } from "./steady-block-profiler.js";

/** How often the monitor samples the loop. */
export const EVENT_LOOP_CHECK_MS = 200;

/** Lag above this (beyond the sampling interval) is worth a line in the log. */
export const EVENT_LOOP_BLOCKED_THRESHOLD_MS = 200;

/**
 * How far back `recentEventLoopBlocks` looks.
 *
 * The tenants' liveness probe calls `/healthz` every 30 s and kills the
 * gateway after three failures in a row, so every probe behind a liveness
 * kill was sent in the last 90 s before the SIGTERM. A block older than that
 * cannot have failed one of them (#64).
 */
export const RECENT_BLOCK_WINDOW_MS = 90_000;

/**
 * A block the monitor reported, by when the loop came back and for how long it
 * was held. `lagMs` is how late the tick was, so it reads short by up to one
 * `EVENT_LOOP_CHECK_MS`: the block may have started at any point after the
 * tick before it.
 */
export type RecentEventLoopBlock = { endedAtMs: number; lagMs: number };

type EventLoopMonitorState = {
  handle: ReturnType<typeof setInterval> | null;
  /** Wall clock of the last tick, so a block still being paid for can be read before the tick that reports it. */
  lastCheckMs?: number;
  /**
   * The blocks reported in the last `RECENT_BLOCK_WINDOW_MS`, oldest first.
   * Bounded by the window: every entry is a tick at least
   * `EVENT_LOOP_BLOCKED_THRESHOLD_MS` late, so 90 s holds a few hundred at most.
   * Optional, like the field above, for a state built by an older evaluation.
   */
  recentBlocks?: RecentEventLoopBlock[];
  /** When the last queue-metrics failure was logged (`guardQueueMetrics`). */
  lastMetricsFailureLogMs?: number;
};

const state = resolveGlobalSingleton<EventLoopMonitorState>(
  Symbol.for("player-one.infra.event-loop-monitor"),
  (): EventLoopMonitorState => ({ handle: null }),
);

function pruneRecentBlocks(nowMs: number): RecentEventLoopBlock[] {
  const blocks = (state.recentBlocks ??= []);
  while (blocks.length > 0 && nowMs - (blocks[0]?.endedAtMs ?? nowMs) > RECENT_BLOCK_WINDOW_MS) {
    blocks.shift();
  }
  return blocks;
}

/**
 * The event-loop blocks of the last `RECENT_BLOCK_WINDOW_MS`, oldest first,
 * or none when the monitor is not running.
 *
 * Read by the stop path for the clean-shutdown sentinel (#64), which runs on
 * the loop and therefore often runs straight after the block it should
 * report, before the monitor's tick has: a signal handler and a timer
 * callback that both became due during a block run in whichever order libuv
 * reaches them. So the block still being paid for counts too, last: the time
 * since the last tick, less the interval, when that is past the threshold.
 */
export function recentEventLoopBlocks(nowMs = Date.now()): RecentEventLoopBlock[] {
  if (!state.handle) {
    return [];
  }
  const blocks = pruneRecentBlocks(nowMs).map((block) => ({ ...block }));
  const pendingLagMs = state.lastCheckMs === undefined ? 0 : nowMs - state.lastCheckMs - EVENT_LOOP_CHECK_MS;
  if (pendingLagMs > EVENT_LOOP_BLOCKED_THRESHOLD_MS) {
    blocks.push({ endedAtMs: nowMs, lagMs: pendingLagMs });
  }
  return blocks;
}

/**
 * How the two windows are reported.
 *
 * Two windows rather than one shared map, because `process/command-queue.ts` is
 * a leaf that every entrypoint and every plugin seam pulls in, and it should not
 * take an import for a diagnostic it does not use. They are drained together and
 * described here, which is the only place either is read.
 *
 * BOTH are named when both ran, and that is the 0.3.197 correction. The busier
 * of the two used to win and the other was dropped, which loses the answer in
 * precisely the case that matters: a synchronous section inside a lane task is
 * charged to the section AND to the lane that ran it, the lane's wall time is
 * always the larger number, so the lane won every comparison and the call site
 * was never printed. The tenant's worst block named
 * `session:agent:main:main (1 task(s), 12948ms)` and no call at all.
 */
function describeLane(lane: ReturnType<typeof takeBusiestLaneSinceLastRead>): string {
  if (!lane) {
    return "";
  }
  // The synchronous share, because the lane total is WALL time: a task that
  // awaited a model for two minutes occupied its lane for two minutes and the
  // loop for none of it. This is the number that says whether a lane task IS
  // the block or merely shares a window with it.
  return `; busiest lane in that window: ${lane.lane} (${lane.tasks} task(s), ${lane.ms}ms, ${lane.syncMs}ms of it synchronous)`;
}

function describeHolder(holder: LoopHolderActivity | null): string {
  if (!holder) {
    return "";
  }
  return `; busiest synchronous section: ${holder.name} (${holder.holds} hold(s), ${Math.round(holder.ms)}ms)`;
}

/**
 * How much of the block the named lane and sections account for, and how much
 * nobody tracked, as two fields of their own.
 *
 * Printed only when a lane or a section was named, because that is the line that
 * misleads: `blocked for 2231ms ... busiest synchronous section:
 * sqlite:session-input:enqueue (2 hold(s), 28ms)` read as the enqueue's block,
 * and the enqueue held 28 ms of it. A line that names nobody already says so.
 *
 * Tracked is the larger of the lane's synchronous share and the sum of every
 * section, not their sum, because a section that ran inside a lane task is
 * charged to both. So it is a floor, and the untracked figure a ceiling: the
 * time no instrument can vouch for. Both are against the lag, the part of the
 * window that was the block; sections that ran in the ordinary 200 ms of the
 * window can push tracked past it, and untracked then reads 0.
 */
function describeTracked(params: {
  lagMs: number;
  lane: ReturnType<typeof takeBusiestLaneSinceLastRead>;
  holders: { busiest: LoopHolderActivity | null; totalMs: number };
}): string {
  if (!params.lane && !params.holders.busiest) {
    return "";
  }
  const trackedMs = Math.round(Math.max(params.lane?.syncMs ?? 0, params.holders.totalMs));
  const untrackedMs = Math.max(0, params.lagMs - trackedMs);
  return `; tracked synchronous time: ${trackedMs}ms; untracked: ${untrackedMs}ms of the ${params.lagMs}ms block`;
}

/**
 * Which periodic tasks had a tick open across the window.
 *
 * The weakest of the four clauses and the last of them, because it is WALL-time
 * evidence: a name here says a tick was open, not that it ran. It exists for the
 * shape the holder clause cannot see -- a timer whose synchronous work sits in a
 * continuation after its first await, so its measured prefix is nothing. It is
 * read against the CPU clause: a periodic task open across a window that burned
 * 96 per cent CPU is the suspect for a block on its cadence, and the same name
 * on a window that burned 3 per cent was waiting on something.
 *
 * The reason it is here at all: tenant-1a2b3c4e on 0.3.213 blocked for 205-453 ms on
 * a strict 30 second cadence, at 32 and 2 seconds past each minute, at 46-96 per
 * cent CPU, and not one of those lines named anything. A cadence that exact is a
 * timer, and nothing in the shipped build could say which.
 */
function describePeriodic(names: string[]): string {
  if (names.length === 0) {
    return "";
  }
  return `; periodic tasks in that window: ${names.join(", ")}`;
}

/**
 * The late boot steps open across a block, for a line the boot CPU window does
 * not annotate (where it does, its clause names every open step itself).
 *
 * A late step is the boot's post-ready work, the workspace watch's first walk
 * among them, and post-ready work is what outlives that window: on 2026-10-14
 * the walk blocked the loop for 7 to 14 s at a time after readiness until the
 * liveness probe killed the gateway, and nothing on the blocked lines said
 * what was running (#64). Context, like the periodic clause: an open step was
 * in flight, which is not proof that it held the thread.
 */
function describeLateSteps(names: string[]): string {
  if (names.length === 0) {
    return "";
  }
  return `; late boot steps open: ${names.join(", ")}`;
}

/** At most one metrics-failure warning in this long. */
export const QUEUE_METRICS_FAILURE_LOG_INTERVAL_MS = 10 * 60_000;

/**
 * Run a piece of the queue metrics inside the monitor's tick, failing open.
 *
 * The tick is a timer callback, so a throw here is an uncaughtException and the
 * process exits (`infra/unhandled-rejections.ts`): a bug in a measurement must
 * cost a minute's line, never the gateway. The warning is rate-limited, because
 * a failing recorder fails on every tick.
 */
function guardQueueMetrics<T>(log: Pick<PluginLogger, "warn">, nowMs: number, run: () => T, fallback: T): T {
  try {
    return run();
  } catch (error) {
    const lastAt = state.lastMetricsFailureLogMs;
    if (lastAt === undefined || nowMs - lastAt >= QUEUE_METRICS_FAILURE_LOG_INTERVAL_MS) {
      state.lastMetricsFailureLogMs = nowMs;
      log.warn(`[queues] lvl=warn evt=queue-metrics-failed error="${String(error).slice(0, 200)}"`);
    }
    return fallback;
  }
}

/**
 * The queue holding the most items when the loop came back. Context, like the
 * periodic clause: a deep queue during a block is what the block cost, and the
 * queue that waited is often what a person saw stall (`infra/queue-metrics.ts`).
 */
function describeDeepestQueue(queue: { name: string; depth: number } | null): string {
  if (!queue) {
    return "";
  }
  return `; deepest queue: ${queue.name} (${queue.depth} waiting)`;
}

/**
 * How much CPU this process actually burned in the window it blocked in.
 *
 * The two maps above are recorded at exactly two turn-time call sites, so most
 * lines name nobody: across the 0.3.210 shakedown of tenant-1a2b3c4e and the mai
 * int-4..int-8 probes, 219 of 222 blocked lines on the tenant and 78 of 78 on
 * mai carried neither a lane nor a section. When that happens the first
 * question is not WHICH code ran, it is whether any code ran at all, and
 * nothing in the shipped build could answer it. A window that blocked for
 * 4,652 ms having burned 4,600 ms of user time is our own synchronous work or
 * our own garbage collection; one that burned 30 ms was descheduled, or sat in
 * a blocking syscall, or waited on a disk. Those are different defects with
 * different owners, and the difference decides whether the next reader profiles
 * the runtime or looks at the box. (The tenant's cgroup read `nr_throttled 0`
 * over 27,822 periods on 2026-09-08, which rules out the CPU quota and nothing
 * else.)
 *
 * `process.cpuUsage()` is a synchronous counter read, which is why it is this
 * rather than a GC observer: a `PerformanceObserver` on `gc` delivers its
 * entries asynchronously, so the pauses inside a block arrive AFTER the tick
 * that reports it and land on the following line. This number is exact for the
 * window it is printed on.
 *
 * It counts every thread, the libuv pool included, so a window whose CPU
 * exceeds its wall time had parallel work in it and is not by itself a loop
 * block.
 */
function describeCpu(params: { userMs: number; systemMs: number; windowMs: number }): string {
  const share = params.windowMs > 0 ? Math.round(((params.userMs + params.systemMs) / params.windowMs) * 100) : 0;
  return `; cpu in that window: ${params.userMs}ms user + ${params.systemMs}ms system of ${params.windowMs}ms wall (${share}%)`;
}

/**
 * Start the lag monitor. Idempotent: a second call while one is running is a
 * no-op, so a reload keeps the monitor it already has instead of adding one.
 */
export function startEventLoopMonitor(log: Pick<PluginLogger, "warn" | "info">): void {
  if (state.handle) {
    return;
  }
  let lastCheck = Date.now();
  state.lastCheckMs = lastCheck;
  state.recentBlocks = [];
  let lastCpu = process.cpuUsage();
  const handle = setInterval(() => {
    const now = Date.now();
    const windowMs = now - lastCheck;
    const lag = windowMs - EVENT_LOOP_CHECK_MS;
    lastCheck = now;
    state.lastCheckMs = now;
    // Drained on every tick, warning or not, for the same reason the maps below
    // are: the line has to describe the last sampling window, and a counter read
    // only when it warns would describe everything since the previous block.
    const cpu = process.cpuUsage();
    const userMs = Math.round((cpu.user - lastCpu.user) / 1000);
    const systemMs = Math.round((cpu.system - lastCpu.system) / 1000);
    lastCpu = cpu;
    // Both drained on every tick, warning or not: the record has to describe the
    // last sampling window, not everything since the last block -- and draining
    // only the one that would have won leaves the other accumulating.
    const busiestLane = takeBusiestLaneSinceLastRead();
    const holders = takeLoopHoldersSinceLastRead();
    const busiestHolder = holders.busiest;
    const periodicTasks = takePeriodicTasksSinceLastRead();
    const blocked = lag > EVENT_LOOP_BLOCKED_THRESHOLD_MS;
    // Both windows above are recorded at exactly two turn-time call sites, so
    // every BOOT line they produce is blind: the tenant's `blocked for 9073ms`
    // at 0.3.204 named nobody and had nothing logged inside the nine seconds.
    // The boot CPU profiler covers that window. It is told about EVERY tick,
    // block or no block, because the quiet ticks are what tell it the boot is
    // over; it answers "" once it has closed, which is its whole cost
    // afterwards. It names frames later rather than here: reading a profile
    // costs a `Profiler.start` afterwards, measured at 210-296 ms on a real
    // boot on the dev box, so paying it per block would manufacture blocks.
    const boot = observeBootLoopLag(lag, blocked);
    // After boot, a long block arms one private, bounded capture (`steady-block-profiler.ts`). Its clause is a
    // pointer at most: the frames go to the private diagnostics directory, never to this line.
    const steady = guardQueueMetrics(
      log,
      now,
      () =>
        observeSteadyLoopLag(lag, blocked, log, performance.now(), {
          periodic: periodicTasks,
          ...(busiestHolder ? { holder: busiestHolder.name } : {}),
        }),
      "",
    );
    if (blocked) {
      pruneRecentBlocks(now).push({ endedAtMs: now, lagMs: lag });
      // Naming a suspect is the whole point. `[event-loop] blocked for 11023ms`
      // cost three releases on its own, because every other timing in the log is
      // wall time measured across awaits and inflates with the congestion --
      // a 244-file workspace crawl reported 12842ms in that window and had
      // contributed nothing to it. A holder's time is work that actually ran:
      // a queued lane task under its lane name and its synchronous share, and a
      // named synchronous section under its own call site and outcome. Both,
      // because a section runs INSIDE a lane task and printing only the louder
      // of the two prints the lane and drops the call.
      // The CPU clause comes FIRST, because it is the one clause that is always
      // present and it is what the others are read against: a block with no lane
      // and no section is a different question depending on whether the process
      // was busy or idle through it. The periodic clause comes LAST, because it
      // is the only one that is not work-that-ran -- a periodic task open across
      // the window may have spent it awaiting -- and it is there for the timers
      // whose synchronous work sits after their first await, where the holder
      // clause measures a prefix of nothing.
      // The late-step clause stands in for the boot clause wherever that is
      // empty: after the boot CPU window has closed, and for a block too short
      // for the window to record. Where the window records one, its clause
      // already names every open step, late ones included.
      const late = boot === "" ? describeLateSteps(openLateBootStepNames()) : "";
      const suspect = `${describeCpu({ userMs, systemMs, windowMs })}${describeLane(busiestLane)}${describeHolder(busiestHolder)}${describeTracked({ lagMs: lag, lane: busiestLane, holders })}${describePeriodic(periodicTasks)}${describeDeepestQueue(guardQueueMetrics(log, now, deepestQueue, null))}${boot}${late}${steady}`;
      log.warn(`[event-loop] blocked for ${lag}ms (check interval: ${EVENT_LOOP_CHECK_MS}ms${suspect})`);
      guardQueueMetrics(
        log,
        now,
        () => recordLoopBlock({ endedAtMs: now, lagMs: lag, suspect: suspect.replace(/^; /, "") }),
        undefined,
      );
    }
    // The queue and websocket minute (queue-metrics-report.ts): one
    // subtraction on a tick that is not due.
    guardQueueMetrics(log, now, () => maybeRollQueueReport(now, log), null);
  }, EVENT_LOOP_CHECK_MS);
  // Never the reason a process stays alive.
  handle.unref?.();
  state.handle = handle;
}

/** Stop the monitor. Safe to call when none is running. */
export function stopEventLoopMonitor(): void {
  if (!state.handle) {
    return;
  }
  clearInterval(state.handle);
  state.handle = null;
  state.lastCheckMs = undefined;
  state.recentBlocks = [];
  state.lastMetricsFailureLogMs = undefined;
}

/** Whether a monitor is currently running in this process. */
export function isEventLoopMonitorRunning(): boolean {
  return state.handle !== null;
}
