import { queueDropped, queueEnqueued, queueFinished, queueStarted } from "../infra/queue-metrics.js";
import { diagnosticLogger as diag, logLaneDequeue, logLaneEnqueue } from "../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { LANE_HOLD_IDLE_MS, type LaneHold, laneHoldForTask, startUnderLaneHold } from "./lane-hold.js";
import { CommandLane } from "./lanes.js";
/**
 * A queued command that never ran because it was cancelled: its lane was cleared (a newer message interrupting the
 * session) or its caller withdrew it. It is not a failure of the work it carried, so nothing that retries on failure
 * (the model fallback walk, an account rotation) may run that work again, and no account or model is cooled for it.
 * Check it with `isCommandLaneCancelled`, which also reads the marker across duplicated module copies.
 */
export class CommandLaneCancelledError extends Error {
  readonly commandLaneCancelled = true;
}

/** What a person sees when a turn of theirs was cancelled before it started. */
export const CANCELLED_TURN_MESSAGE =
  "This turn was cancelled before it started: a newer message or a stop replaced it.";

/** How deep `isCommandLaneCancelled` follows `cause`: wrappers seen in the run paths are one or two deep. */
const CANCELLED_CAUSE_DEPTH = 8;

/** Whether `test` holds for the error itself or anywhere in its `cause` chain. Cycle-safe and depth-capped. */
function someInCauseChain(err: unknown, test: (error: object) => boolean): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth <= CANCELLED_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null || seen.has(current)) {
      return false;
    }
    if (test(current)) {
      return true;
    }
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * True for a queued command that was cancelled before it ran (`CommandLaneCancelledError`), on the error itself or
 * anywhere in its `cause` chain (a wrapper must not turn a cancel into a failure).
 */
export function isCommandLaneCancelled(err: unknown): boolean {
  return someInCauseChain(
    err,
    (error) =>
      error instanceof CommandLaneCancelledError ||
      (error as { commandLaneCancelled?: unknown }).commandLaneCancelled === true,
  );
}

/** True for a queued command whose lane was emptied for a restart (`clearCommandLane` `forRestart`), read the same way. */
export function isLaneClearedForRestart(err: unknown): boolean {
  return someInCauseChain(err, (error) => (error as { clearedForRestart?: unknown }).clearedForRestart === true);
}

/** True for a queued command withdrawn by its caller's signal before it started (`CommandLaneWithdrawnError`). */
export function isCommandLaneWithdrawn(err: unknown): boolean {
  return someInCauseChain(
    err,
    (error) =>
      error instanceof CommandLaneWithdrawnError || (error as { name?: unknown }).name === "CommandLaneWithdrawnError",
  );
}

/**
 * Dedicated error type thrown when a queued command is rejected because
 * its lane was cleared.  Callers that fire-and-forget enqueued tasks can
 * catch (or ignore) this specific type to avoid unhandled-rejection noise.
 */
export class CommandLaneClearedError extends CommandLaneCancelledError {
  constructor(
    lane?: string,
    /** Emptied so that a steer's own turn runs next, not to stop what waited (`isLaneClearedForRestart`). */
    readonly clearedForRestart = false,
  ) {
    super(lane ? `Command lane "${lane}" cleared` : "Command lane cleared");
    this.name = "CommandLaneClearedError";
  }
}

/**
 * Thrown when a queued command is withdrawn by its own caller via the
 * AbortSignal passed at enqueue (#481). Distinct from CommandLaneClearedError
 * on purpose: cleared is lane-wide and administrative, withdrawn is one
 * caller taking back one piece of queued work -- consumers surface them
 * differently ("queue cleared" vs "cancelled by you").
 */
export class CommandLaneWithdrawnError extends CommandLaneCancelledError {
  constructor(lane?: string) {
    super(lane ? `Queued command withdrawn from lane "${lane}"` : "Queued command withdrawn");
    this.name = "CommandLaneWithdrawnError";
  }
}

/**
 * Dedicated error type thrown when a new command is rejected because the
 * runtime is currently draining for restart.
 */
export class GatewayDrainingError extends Error {
  constructor() {
    super("Gateway is draining for restart; new tasks are not accepted");
    this.name = "GatewayDrainingError";
  }
}

/**
 * Recognise a drain rejection by CLASS, wherever it surfaces (#542).
 *
 * Checks `name` rather than `instanceof`: the shipped bundle is code-split, so
 * a class identity is not reliable across chunks, and this error crosses from
 * the queue into the model-fallback walk. One owner for the check so callers
 * never string-match the message.
 */
export function isGatewayDrainingError(error: unknown): boolean {
  return (
    error instanceof GatewayDrainingError ||
    (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "GatewayDrainingError")
  );
}

// Minimal in-process queue to serialize command executions.
// Default lane ("main") preserves the existing behavior. Additional lanes allow
// low-risk parallelism (e.g. cron jobs) without interleaving stdin / logs for
// the main auto-reply workflow.

/** Where a task that could not start at once stands in its lane. */
export type LaneQueuedInfo = {
  /** Tasks ahead of it in the lane's queue, at enqueue. */
  queuedAhead: number;
  /** Tasks the lane was running, at enqueue. */
  activeCount: number;
  /** The same two numbers now; undefined once the task has left the queue (started, withdrawn or cleared). */
  current: () => { queuedAhead: number; activeCount: number } | undefined;
};

type QueueEntry = {
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  enqueuedAt: number;
  warnAfterMs: number;
  onWait?: (waitMs: number, queuedAhead: number) => void;
  onQueued?: (info: LaneQueuedInfo) => void;
  /** Unhooks the withdrawal AbortSignal listener; set only when a signal was passed. */
  detachAbort?: () => void;
  source?: string;
  /** The operator's own message: see EnqueueCommandOptions.operator. */
  operator?: boolean;
  /** The turn this task belongs to, when that turn holds the lane (`lane-hold.ts`). */
  hold?: LaneHold;
  claimsLane?: boolean;
};

export type EnqueueCommandOptions = {
  warnAfterMs?: number;
  /**
   * What this task is (`turn`, `compaction`, `cron`, ...), for the lane
   * snapshot and the lane lines. A shared lane such as `main` otherwise says
   * only that somebody held it: on 24 Nov 2026 four runs held its slots while
   * sixteen waited up to 123 s, and the log could not say whose they were.
   * Never message content: a fixed word, or an id.
   */
  source?: string;
  /**
   * Run this task even while the runtime is draining for a restart (#542).
   *
   * For work that EXISTS BECAUSE of the drain: recording the failure the drain
   * itself caused. Queued behind the same drain that produced it, the failure
   * row could not be written at all -- so the one moment the record matters most is the one
   * moment it was guaranteed to be lost.
   *
   * Serialisation is unchanged: the task still goes through its lane, so
   * session writes stay ordered. Only the drain rejection is bypassed, and
   * only for callers that opt in. Never use this for new user work; that is
   * what the drain is for.
   */
  allowWhileDraining?: boolean;
  /**
   * Retrospective wait report, UNCHANGED semantics: fires at dequeue when the
   * wait exceeded warnAfterMs -- i.e. only once the wait is already over.
   */
  onWait?: (waitMs: number, queuedAhead: number) => void;
  /**
   * The LIVE half of #481. Fires synchronously at enqueue if the task could
   * not start immediately -- while the wait is happening, not after it. This
   * is the hook a user-facing "queued behind a running turn" signal builds
   * on; `onWait` cannot carry it, because `onWait` is retrospective by
   * construction (it fires at dequeue). Not fired for tasks that start at
   * once: a false "you are queued" is the inverse defect of the silence.
   */
  onQueued?: (info: LaneQueuedInfo) => void;
  /**
   * Caller-scoped withdrawal, the second half of #481. Aborting while the
   * task is QUEUED removes it and rejects its promise with
   * CommandLaneWithdrawnError -- the caller takes back their own work without
   * touching the lane. Aborting after the task started is a no-op at this
   * layer: in-flight work belongs to the task, which is the same boundary
   * clearCommandLane keeps. A signal already aborted at enqueue is refused
   * before queueing.
   */
  signal?: AbortSignal;
  /**
   * The operator's own message (the one turn limit, 24 Nov 2026): the task
   * goes in just after the last operator task waiting in this lane, ahead of
   * every agent or system task waiting there. Operator tasks keep their own
   * order. Width is unchanged and a running task is never interrupted: it
   * takes the next free slot. The caller decides; the runner sets it only
   * under the one limit, for the operator's own message (#224b,
   * agents/pi-embedded-runner/operator-run.ts).
   */
  operator?: boolean;
  /**
   * This task is one attempt of a turn: once it has started, the lane is kept
   * for the turn's next attempt until the turn is over (`lane-hold.ts`). It does
   * nothing outside `holdLaneForTurn`.
   */
  claimsLane?: boolean;
};

type LaneState = {
  lane: string;
  queue: QueueEntry[];
  activeTaskIds: Set<number>;
  /** When each active task started, and what it is, for `snapshotCommandLanes`. */
  running: Map<number, { startedAt: number; source?: string }>;
  maxConcurrent: number;
  draining: boolean;
  generation: number;
  /** A completion-driven re-pump is already scheduled; see `repump`. */
  repumpScheduled: boolean;
  /** Task time this drain has spent since it last handed the loop a turn. */
  spentSinceYieldMs: number;
  /** The turn the lane is kept for: only its tasks start (`lane-hold.ts`). */
  heldBy?: LaneHold;
  holdTimer?: ReturnType<typeof setTimeout>;
};

/**
 * Keep queue runtime state on globalThis so every bundled entry/chunk shares
 * the same lanes, counters, and draining flag in production builds.
 */
const COMMAND_QUEUE_STATE_KEY = Symbol.for("player-one.commandQueueState");

/**
 * Optional load-governor hook (#138 Phase 3): maps a lane's configured width
 * to an effective width at dispatch time. Registered by the resource governor
 * at runtime start; the queue itself never imports the governor (it is a
 * low-level leaf shared by every entrypoint). `stats` lets the governor count
 * only narrowings that actually withhold queued work.
 */
type LaneWidthGovernor = (lane: string, configured: number, stats?: { queued: number; active: number }) => number;

/** Time a lane's completed tasks occupied it inside one loop-monitor window. */
type LaneActivity = { tasks: number; ms: number; syncMs: number };

const queueState = resolveGlobalSingleton(COMMAND_QUEUE_STATE_KEY, () => ({
  gatewayDraining: false,
  gatewayDrainCause: undefined as GatewayDrainCause | undefined,
  lanes: new Map<string, LaneState>(),
  nextTaskId: 1,
  laneWidthGovernor: null as LaneWidthGovernor | null,
  /**
   * Per-lane time spent since the loop monitor last read it. On the singleton
   * for the same reason as the lanes themselves: the shipped bundle is
   * code-split, and a module evaluated twice would give the queue one map and
   * the monitor another, so the warning would name nobody in exactly the build
   * where it matters.
   */
  laneActivity: new Map<string, LaneActivity>(),
}));

/**
 * What each lane spent since somebody last asked, so the loop-lag monitor can
 * say WHO held the loop rather than only that somebody did.
 *
 * The 0.3.196 tenant took three releases to name its worst block, and the whole
 * difficulty was that `[event-loop] blocked for 11023ms` names nothing: every
 * other number in the log (a workspace crawl's `crawlMs`, a turn's phase
 * timings, an RPC's response time) is WALL time measured across awaits, so on a
 * congested loop they all inflate together and each one looks like a suspect.
 * Lane activity is different: it is the duration of tasks that actually ran, and
 * a lane that ran 11 seconds of them inside one 11-second block is the answer.
 *
 * Deliberately not a profiler. This is two numbers per completed lane task and a
 * map that holds only the lanes active in the last sampling window, which is a
 * cost the runtime can carry always -- and always is the only time it helps,
 * because nobody can arm an instrument for a block they have not had yet.
 */
function recordLaneActivity(lane: string, durationMs: number, synchronousMs: number): void {
  const existing = queueState.laneActivity.get(lane);
  if (existing) {
    existing.tasks += 1;
    existing.ms += durationMs;
    existing.syncMs += synchronousMs;
    return;
  }
  queueState.laneActivity.set(lane, { tasks: 1, ms: durationMs, syncMs: synchronousMs });
}

/**
 * The queue-metrics series a lane reports under: its kind, never the lane
 * itself, because lanes are per session and the series map is capped
 * (`infra/queue-metrics.ts`). `session:agent:main:main` is `lane:session`.
 */
function laneSeriesName(lane: string): string {
  const colon = lane.indexOf(":");
  return `lane:${colon === -1 ? lane : lane.slice(0, colon)}`;
}

/**
 * The busiest lane since the previous call, and reset. Called once per monitor
 * tick whether or not it warns, so the window is always the last tick and never
 * an unbounded accumulation.
 */
export function takeBusiestLaneSinceLastRead(): { lane: string; tasks: number; ms: number; syncMs: number } | null {
  let best: { lane: string; tasks: number; ms: number; syncMs: number } | null = null;
  for (const [lane, activity] of queueState.laneActivity) {
    if (!best || activity.ms > best.ms) {
      best = { lane, tasks: activity.tasks, ms: activity.ms, syncMs: activity.syncMs };
    }
  }
  queueState.laneActivity.clear();
  return best;
}

function normalizeLane(lane: string): string {
  return lane.trim() || CommandLane.Main;
}

function getLaneDepth(state: LaneState): number {
  return state.queue.length + state.activeTaskIds.size;
}

function getLaneState(lane: string): LaneState {
  const existing = queueState.lanes.get(lane);
  if (existing) {
    return existing;
  }
  const created: LaneState = {
    lane,
    queue: [],
    activeTaskIds: new Set(),
    running: new Map(),
    maxConcurrent: 1,
    draining: false,
    generation: 0,
    repumpScheduled: false,
    spentSinceYieldMs: 0,
  };
  queueState.lanes.set(lane, created);
  return created;
}

/**
 * Effective dispatch width for a lane: the configured width unless the
 * registered governor narrows it. Fail-open by construction — a throwing or
 * nonsense governor falls back to the configured width, the result is
 * clamped to [1, configured] so a governor can neither park a lane at 0 nor
 * widen it, and no governor means no change.
 */
function resolveEffectiveMaxConcurrent(state: LaneState): number {
  const govern = queueState.laneWidthGovernor;
  if (!govern) {
    return state.maxConcurrent;
  }
  try {
    const governed = govern(state.lane, state.maxConcurrent, {
      queued: state.queue.length,
      active: state.activeTaskIds.size,
    });
    if (!Number.isFinite(governed)) {
      return state.maxConcurrent;
    }
    return Math.max(1, Math.min(state.maxConcurrent, Math.floor(governed)));
  } catch (err) {
    diag.error(`lane width governor failed: lane=${state.lane} error="${String(err)}"`);
    return state.maxConcurrent;
  }
}

/** Register (or clear, with null) the lane-width governor hook. */
export function setLaneWidthGovernor(fn: LaneWidthGovernor | null): void {
  queueState.laneWidthGovernor = fn;
}

/**
 * Re-run the pump on every lane with queued work. The pump only runs on
 * enqueue/completion, so when the governor loosens lane widths someone must
 * kick the queues or work sits until the next unrelated enqueue.
 */
export function redrainAllLanes(): void {
  const lanesToDrain: string[] = [];
  for (const state of queueState.lanes.values()) {
    if (state.queue.length > 0) {
      lanesToDrain.push(state.lane);
    }
  }
  for (const lane of lanesToDrain) {
    drainLane(lane);
  }
}

function endLaneHold(state: LaneState, hold: LaneHold): void {
  if (state.heldBy !== hold) {
    return;
  }
  clearTimeout(state.holdTimer);
  state.holdTimer = undefined;
  state.heldBy = undefined;
  // A re-pump already on its way starts the next task, after the loop has had its turn (`repump`).
  if (!state.repumpScheduled) {
    drainLane(state.lane);
  }
}

/** The turn's attempt starts: keep the lane for it. */
function keepLaneFor(state: LaneState, hold: LaneHold): void {
  if (!hold.open) {
    return;
  }
  state.heldBy = hold;
  hold.release = () => endLaneHold(state, hold);
}

/** A held lane went idle: wait for the turn's next attempt, but not for ever. */
function boundLaneHold(state: LaneState): void {
  const hold = state.heldBy;
  if (!hold || state.holdTimer) {
    return;
  }
  state.holdTimer = setTimeout(() => {
    diag.warn(`lane hold expired: lane=${state.lane} idleMs=${LANE_HOLD_IDLE_MS} queued=${state.queue.length}`);
    endLaneHold(state, hold);
  }, LANE_HOLD_IDLE_MS);
  state.holdTimer.unref?.();
}

/** Take the next task that may start: any, or only the holder's while the lane is held. */
function takeNextEntry(state: LaneState): QueueEntry | undefined {
  if (!state.heldBy) {
    return state.queue.shift();
  }
  const index = state.queue.findIndex((entry) => entry.hold === state.heldBy);
  return index === -1 ? undefined : state.queue.splice(index, 1)[0];
}

function completeTask(state: LaneState, taskId: number, taskGeneration: number): boolean {
  if (taskGeneration !== state.generation) {
    return false;
  }
  state.activeTaskIds.delete(taskId);
  state.running.delete(taskId);
  boundLaneHold(state);
  return true;
}

/**
 * Start the next task in a lane on a FRESH macrotask.
 *
 * `pump()` dequeues at the top of its loop and is called again from the
 * completion continuation of the task it just ran. That continuation is a
 * MICROTASK, and Node drains the microtask queue to exhaustion before it looks
 * at timers or I/O again -- so a lane draining N queued tasks runs all N
 * synchronous prefixes inside ONE macrotask and the event loop sees their SUM.
 *
 * The 0.3.196 tenant read that sum as a single block. Four turns queued behind
 * a 106-second turn on one session's lane were dequeued at 16:54:06.907,
 * 09.496, 11.454 and 15.497 -- four `lane wait exceeded` lines, `queueAhead`
 * counting 3 to 0 -- and the lag monitor, whose interval is 200 ms, could not
 * run once between the first and the last: `[event-loop] blocked for 11023ms`,
 * which is 2589 + 1958 + 4043 + 2440. Every readiness probe in that window went
 * unanswered, three WebSocket handshakes timed out, and the kubelet logged its
 * own probe failure.
 *
 * One timer between two lane tasks buys a complete loop iteration: timers fire,
 * the poll phase serves `/readyz` and the WebSocket pings, and the next task's
 * cost is reported as its own rather than added to its neighbours'. It does not
 * make any single task cheaper -- that is the task's own business -- it stops N
 * of them being charged to the loop as one.
 *
 * A TIMER AND NOT `setImmediate`, which was the first build and is measurably
 * weaker: an immediate scheduled from inside the timers phase runs in the SAME
 * iteration's check phase, so the pair either side of it still lands between two
 * timers-phase visits. On the dev box that left the first two of four tasks
 * joined -- 1201 ms became 595 / 280 / 284 rather than four separate 300s -- and
 * "between two timers-phase visits" is precisely the quantity the gateway's
 * `[event-loop] blocked` line and a kubelet readiness probe both measure.
 *
 * A BUDGET ON THE DRAIN, NOT A TEST ON ONE TASK. The first build yielded after
 * any task that had itself taken 50 ms, and that leaves the same defect open at
 * a smaller grain: 200 queued tasks of 5 ms each are all under the test and
 * still drain as one 1000 ms block. So the lane accumulates what its drain has
 * spent since it last yielded, and yields when that crosses
 * `PUMP_YIELD_BUDGET_MS`. One 4-second task and eleven 5-millisecond ones are
 * then bounded by the same rule, which is the only rule worth having: the loop
 * is never held for more than a budget's worth of queued work plus whatever the
 * single task straddling the boundary costs on its own.
 *
 * The budget is not spent on cheap drains. A handful of instant tasks never
 * reaches it, so lanes that carry cheap items keep their synchronous drain,
 * pay no timer at all, and do not start depending on `setTimeout` being real --
 * which under `vi.useFakeTimers()` it is not, and without this two existing
 * cases in `command-queue.test.ts` hang outright.
 *
 * Duration is not the same as loop occupancy: a task that awaited I/O for a
 * minute held nothing, and still spends the budget. The cost of getting that
 * wrong is one loop turn against a task that already took a minute, so the
 * cheap measure is the right one.
 *
 * Ordering is untouched: same FIFO queue, same width, same serialisation. The
 * ENQUEUE path always pumps synchronously, because a task that can start now
 * must start now (`onQueued` fires only for tasks that genuinely wait, and a
 * deferred first start would make that signal a lie).
 *
 * At most one re-pump is in flight per lane, so a burst of completions on a
 * wide lane schedules one callback rather than one per task.
 */
const PUMP_YIELD_BUDGET_MS = 50;

function repump(state: LaneState, pump: () => void, taskDurationMs: number): void {
  state.spentSinceYieldMs += taskDurationMs;
  if (state.spentSinceYieldMs < PUMP_YIELD_BUDGET_MS) {
    pump();
    return;
  }
  state.spentSinceYieldMs = 0;
  if (state.repumpScheduled) {
    return;
  }
  state.repumpScheduled = true;
  // NOT unref'd, which was the first build and is a real hazard: a pending
  // promise does not keep Node alive, so in a short-lived process (a CLI
  // invocation, a one-shot) an unreferenced timer could let the process exit
  // with the rest of the lane still queued. It fires on the next iteration, so
  // it can hold nothing open for longer than that.
  setTimeout(() => {
    state.repumpScheduled = false;
    pump();
  }, 0);
}

function drainLane(lane: string) {
  const state = getLaneState(lane);
  if (state.draining) {
    if (state.activeTaskIds.size === 0 && state.queue.length > 0) {
      diag.warn(`drainLane blocked: lane=${lane} draining=true active=0 queue=${state.queue.length}`);
    }
    return;
  }
  state.draining = true;

  const pump = () => {
    try {
      if (state.queue.length === 0) {
        // The lane is dry: the next drain starts its budget from zero rather
        // than inheriting the tail of one that finished minutes ago.
        state.spentSinceYieldMs = 0;
      }
      while (state.activeTaskIds.size < resolveEffectiveMaxConcurrent(state) && state.queue.length > 0) {
        const entry = takeNextEntry(state);
        if (!entry) {
          break; // kept for a turn that is between two attempts
        }
        clearTimeout(state.holdTimer);
        state.holdTimer = undefined;
        if (entry.claimsLane && entry.hold) {
          keepLaneFor(state, entry.hold);
        }
        entry.detachAbort?.(); // started: withdrawal is no longer possible
        const waitedMs = Date.now() - entry.enqueuedAt;
        queueStarted(laneSeriesName(lane), waitedMs);
        if (waitedMs >= entry.warnAfterMs) {
          try {
            entry.onWait?.(waitedMs, state.queue.length);
          } catch (err) {
            diag.error(`lane onWait callback failed: lane=${lane} error="${String(err)}"`);
          }
          diag.warn(
            `lane wait exceeded: lane=${lane} waitedMs=${waitedMs} queueAhead=${state.queue.length} source=${entry.source ?? "-"}`,
          );
        }
        logLaneDequeue(lane, waitedMs, state.queue.length, entry.source);
        const taskId = queueState.nextTaskId++;
        const taskGeneration = state.generation;
        state.activeTaskIds.add(taskId);
        state.running.set(taskId, { startedAt: Date.now(), source: entry.source });
        void (async () => {
          const startTime = Date.now();
          // The task's SYNCHRONOUS PREFIX, separately from its wall duration.
          //
          // A lane task is an async function, so calling it runs its body on
          // this thread until its first real await and then hands back a
          // promise: that stretch is loop time and nothing else is. Wall
          // duration is not -- a task that awaited a model for two minutes held
          // the loop for none of it -- and the difference is the whole
          // diagnosis. The 0.3.197 tenant's worst block reported
          // `session:agent:main:main (1 task(s), 12948ms)` beside
          // `blocked for 12848ms`, and nothing in that line said whether the
          // task HELD the loop for thirteen seconds or merely took thirteen
          // seconds while something else did. Two `Date.now()` calls settle it.
          //
          // It is a floor, not a total: work between two of the task's awaits
          // is loop time this cannot see. A prefix close to the block is proof;
          // a small one moves the search on rather than closing it.
          //
          // Measured INSIDE the existing try, not around it: `entry.task` is
          // typed async but a caller can hand in a plain function that throws
          // on the spot, and lifting the call out would turn that into an
          // unhandled rejection on a void-ed promise instead of the lane
          // error the queue has always reported. A synchronous throw leaves the
          // mark unset, and the catch then charges the whole (equally
          // synchronous) duration.
          let synchronousMs: number | undefined;
          try {
            const pending = startUnderLaneHold(entry.hold, entry.task);
            synchronousMs = Date.now() - startTime;
            const result = await pending;
            const durationMs = Date.now() - startTime;
            recordLaneActivity(lane, durationMs, synchronousMs);
            queueFinished(laneSeriesName(lane), durationMs);
            const completedCurrentGeneration = completeTask(state, taskId, taskGeneration);
            if (completedCurrentGeneration) {
              diag.debug(
                `lane task done: lane=${lane} durationMs=${durationMs} active=${state.activeTaskIds.size} queued=${state.queue.length} source=${entry.source ?? "-"}`,
              );
              repump(state, pump, durationMs);
            }
            entry.resolve(result);
          } catch (err) {
            const durationMs = Date.now() - startTime;
            recordLaneActivity(lane, durationMs, synchronousMs ?? durationMs);
            queueFinished(laneSeriesName(lane), durationMs);
            const completedCurrentGeneration = completeTask(state, taskId, taskGeneration);
            const isProbeLane = lane.startsWith("auth-probe:") || lane.startsWith("session:probe-");
            if (!isProbeLane) {
              diag.error(`lane task error: lane=${lane} durationMs=${durationMs} error="${String(err)}"`);
            }
            if (completedCurrentGeneration) {
              repump(state, pump, durationMs);
            }
            entry.reject(err);
          }
        })();
      }
    } finally {
      state.draining = false;
    }
  };

  pump();
}

/**
 * Mark runtime as draining for restart so new enqueues fail fast with
 * `GatewayDrainingError` instead of being silently killed on shutdown.
 */
/** Why the runtime stopped accepting work: a restart is coming back, a stop
 * may not. Customer-facing copy differs on exactly that (#546), so the cause
 * travels with the condition instead of being guessed at the surface. */
export type GatewayDrainCause = "stop" | "restart";

export function markGatewayDraining(cause: GatewayDrainCause = "restart"): void {
  queueState.gatewayDraining = true;
  queueState.gatewayDrainCause = cause;
}

/** The recorded cause, or undefined when the runtime is not draining. */
export function getGatewayDrainCause(): GatewayDrainCause | undefined {
  return queueState.gatewayDraining ? queueState.gatewayDrainCause : undefined;
}

/**
 * Whether the runtime is draining for a stop or restart.
 *
 * The HTTP surfaces read this so a turn that ends during the window reports
 * the restart rather than whatever the abort happened to look like: an
 * in-flight run is torn down by an abort, not by a GatewayDrainingError, and
 * a caller told "timeout" learns nothing it can act on (#509).
 */
export function isGatewayDraining(): boolean {
  return queueState.gatewayDraining;
}

export function setCommandLaneConcurrency(lane: string, maxConcurrent: number) {
  const cleaned = normalizeLane(lane);
  const state = getLaneState(cleaned);
  state.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  drainLane(cleaned);
}

export function enqueueCommandInLane<T>(
  lane: string,
  task: () => Promise<T>,
  opts?: EnqueueCommandOptions,
): Promise<T> {
  if (queueState.gatewayDraining && !opts?.allowWhileDraining) {
    return Promise.reject(new GatewayDrainingError());
  }
  const cleaned = normalizeLane(lane);
  if (opts?.signal?.aborted) {
    return Promise.reject(new CommandLaneWithdrawnError(cleaned));
  }
  const warnAfterMs = opts?.warnAfterMs ?? 2_000;
  const state = getLaneState(cleaned);
  return new Promise<T>((resolve, reject) => {
    const entry: QueueEntry = {
      task: () => task(),
      resolve: (value) => resolve(value as T),
      reject,
      enqueuedAt: Date.now(),
      warnAfterMs,
      onWait: opts?.onWait,
      onQueued: opts?.onQueued,
      source: opts?.source,
      operator: opts?.operator === true,
      hold: laneHoldForTask(cleaned, opts?.claimsLane === true),
      claimsLane: opts?.claimsLane === true,
    };
    const signal = opts?.signal;
    if (signal) {
      const onAbort = () => {
        const index = state.queue.indexOf(entry);
        if (index === -1) {
          return; // already started (or cleared); in-flight work is the task's own concern
        }
        state.queue.splice(index, 1);
        queueDropped(laneSeriesName(cleaned));
        entry.detachAbort?.();
        diag.info(`lane task withdrawn: lane=${cleaned} waitedMs=${Date.now() - entry.enqueuedAt}`);
        entry.reject(new CommandLaneWithdrawnError(cleaned));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.detachAbort = () => signal.removeEventListener("abort", onAbort);
    }
    if (entry.operator) {
      const firstOther = state.queue.findIndex((queued) => !queued.operator);
      if (firstOther === -1) {
        state.queue.push(entry);
      } else {
        state.queue.splice(firstOther, 0, entry);
      }
    } else {
      state.queue.push(entry);
    }
    queueEnqueued(laneSeriesName(cleaned));
    logLaneEnqueue(cleaned, getLaneDepth(state), entry.source);
    drainLane(cleaned);
    // Fire the live queued signal only if the synchronous drain did not start
    // the task. drainLane pumps synchronously, so "still in the queue here"
    // means "genuinely waiting behind other work".
    const stillQueuedAt = state.queue.indexOf(entry);
    if (stillQueuedAt !== -1 && entry.onQueued) {
      try {
        entry.onQueued({
          queuedAhead: stillQueuedAt,
          activeCount: state.activeTaskIds.size,
          current: () => {
            const at = state.queue.indexOf(entry);
            return at === -1 ? undefined : { queuedAhead: at, activeCount: state.activeTaskIds.size };
          },
        });
      } catch (err) {
        diag.error(`lane onQueued callback failed: lane=${cleaned} error="${String(err)}"`);
      }
    }
  });
}

export function enqueueCommand<T>(task: () => Promise<T>, opts?: EnqueueCommandOptions): Promise<T> {
  return enqueueCommandInLane(CommandLane.Main, task, opts);
}

export function getQueueSize(lane: string = CommandLane.Main) {
  const resolved = normalizeLane(lane);
  const state = queueState.lanes.get(resolved);
  if (!state) {
    return 0;
  }
  return getLaneDepth(state);
}

/** Whether a turn currently holds this lane between attempts (`holdLaneForTurn`). */
export function isLaneHeld(lane: string): boolean {
  return queueState.lanes.get(normalizeLane(lane))?.heldBy !== undefined;
}

/** Whether a task marked `operator` waits in this lane, not yet started: the operator's own message (#224b). */
export function hasQueuedOperatorCommand(lane: string): boolean {
  const state = queueState.lanes.get(normalizeLane(lane));
  return state?.queue.some((entry) => entry.operator === true) ?? false;
}

export function getQueuedCommandCount(lane: string = CommandLane.Main) {
  const resolved = normalizeLane(lane);
  const state = queueState.lanes.get(resolved);
  if (!state) {
    return 0;
  }
  return state.queue.length;
}

export function getTotalQueueSize() {
  let total = 0;
  for (const s of queueState.lanes.values()) {
    total += getLaneDepth(s);
  }
  return total;
}

/** Returns queued-but-not-started tasks across every lane. */
export function getTotalQueuedTaskCount(): number {
  let total = 0;
  for (const state of queueState.lanes.values()) {
    total += state.queue.length;
  }
  return total;
}

export function clearCommandLane(lane: string = CommandLane.Main, opts?: { forRestart?: true }) {
  const cleaned = normalizeLane(lane);
  const state = queueState.lanes.get(cleaned);
  if (!state) {
    return 0;
  }
  const removed = state.queue.length;
  const pending = state.queue.splice(0);
  if (removed > 0) {
    queueDropped(laneSeriesName(cleaned), removed);
  }
  for (const entry of pending) {
    entry.detachAbort?.();
    entry.reject(new CommandLaneClearedError(cleaned, opts?.forRestart === true));
  }
  return removed;
}

/**
 * Reset all lane runtime state to idle. Used after SIGUSR1 in-process
 * restarts where interrupted tasks' finally blocks may not run, leaving
 * stale active task IDs that permanently block new work from draining.
 *
 * Bumps lane generation and clears execution counters so stale completions
 * from old in-flight tasks are ignored. Queued entries are intentionally
 * preserved — they represent pending user work that should still execute
 * after restart.
 *
 * After resetting, drains any lanes that still have queued entries so
 * preserved work is pumped immediately rather than waiting for a future
 * `enqueueCommandInLane()` call (which may never come).
 */
export function resetAllLanes(): void {
  queueState.gatewayDraining = false;
  const lanesToDrain: string[] = [];
  for (const state of queueState.lanes.values()) {
    state.generation += 1;
    state.activeTaskIds.clear();
    state.running.clear();
    state.draining = false;
    clearTimeout(state.holdTimer);
    state.holdTimer = undefined;
    state.heldBy = undefined;
    if (state.queue.length > 0) {
      lanesToDrain.push(state.lane);
    }
  }
  // Drain after the full reset pass so all lanes are in a clean state first.
  for (const lane of lanesToDrain) {
    drainLane(lane);
  }
}

/**
 * Returns the total number of actively executing tasks across all lanes
 * (excludes queued-but-not-started entries).
 */
export function getActiveTaskCount(): number {
  let total = 0;
  for (const s of queueState.lanes.values()) {
    total += s.activeTaskIds.size;
  }
  return total;
}

/**
 * Wait for all currently active tasks across all lanes to finish.
 * Polls at a short interval; resolves when no tasks are active or
 * when `timeoutMs` elapses (whichever comes first).
 *
 * New tasks enqueued after this call are ignored — only tasks that are
 * already executing are waited on.
 */
export function waitForActiveTasks(timeoutMs: number): Promise<{ drained: boolean }> {
  // Keep shutdown/drain checks responsive without busy looping.
  const POLL_INTERVAL_MS = 50;
  const deadline = Date.now() + timeoutMs;
  const activeAtStart = new Set<number>();
  for (const state of queueState.lanes.values()) {
    for (const taskId of state.activeTaskIds) {
      activeAtStart.add(taskId);
    }
  }

  return new Promise((resolve) => {
    const check = () => {
      if (activeAtStart.size === 0) {
        resolve({ drained: true });
        return;
      }

      let hasPending = false;
      for (const state of queueState.lanes.values()) {
        for (const taskId of state.activeTaskIds) {
          if (activeAtStart.has(taskId)) {
            hasPending = true;
            break;
          }
        }
        if (hasPending) {
          break;
        }
      }

      if (!hasPending) {
        resolve({ drained: true });
        return;
      }
      if (Date.now() >= deadline) {
        resolve({ drained: false });
        return;
      }
      setTimeout(check, POLL_INTERVAL_MS);
    };
    check();
  });
}

export type CommandLaneSnapshot = {
  lane: string;
  queued: number;
  active: number;
  maxConcurrent: number;
  /** Age of the longest-waiting queued task, ms. */
  oldestWaitMs: number;
  /** The active tasks, longest running first: what each is and how long it has held the lane. */
  holders: Array<{ source: string; heldMs: number }>;
  /** The queued tasks in order, at most five: what each is and how long it has waited. */
  waiters: Array<{ source: string; waitedMs: number }>;
};

/**
 * Who holds each busy lane and who waits on it, now. Read on request and once a
 * minute, never per task: it walks the lanes with work in them, and each one's
 * first few waiters only.
 */
export function snapshotCommandLanes(limit = 20, nowMs = Date.now()): CommandLaneSnapshot[] {
  const busy: CommandLaneSnapshot[] = [];
  for (const state of queueState.lanes.values()) {
    if (state.queue.length === 0 && state.activeTaskIds.size === 0) {
      continue;
    }
    const holders = [...state.running.values()]
      .map((r) => ({ source: r.source ?? "-", heldMs: nowMs - r.startedAt }))
      .toSorted((a, b) => b.heldMs - a.heldMs);
    const waiters = state.queue.slice(0, 5).map((e) => ({ source: e.source ?? "-", waitedMs: nowMs - e.enqueuedAt }));
    busy.push({
      lane: state.lane,
      queued: state.queue.length,
      active: state.activeTaskIds.size,
      maxConcurrent: resolveEffectiveMaxConcurrent(state),
      oldestWaitMs: waiters[0]?.waitedMs ?? 0,
      holders,
      waiters,
    });
  }
  // Deepest first to choose which to keep, then by name so a reader's rows stay put.
  return busy
    .toSorted((a, b) => b.queued - a.queued || b.oldestWaitMs - a.oldestWaitMs)
    .slice(0, limit)
    .toSorted((a, b) => a.lane.localeCompare(b.lane));
}
