/**
 * Who held the loop AFTER boot, named in a private file.
 *
 * The boot CPU profiler names the frames of the boot window's blocks and then
 * closes for the life of the process. On mai (30 Nov 2026, T-1480b818ebe6) the
 * gateway blocked for 4-9 s every 5-8 s in steady state, at 100% CPU, and the
 * blocked line could only name bystanders: the work ran in no registered loop
 * holder. The boot profile of the same block named its self frames (the
 * accounts store's clone and file read, curated-model lookups) but not the loop
 * that called them thousands of times.
 *
 * So after a steady-state block of `STEADY_BLOCK_TRIGGER_MS` or more, at most
 * once per `STEADY_PROFILE_MIN_INTERVAL_MS`, this profiles until the next long
 * block has ended (at most `STEADY_PROFILE_DURATION_MS`), starting it where the
 * last two blocks' cadence predicts the next, through the shared capture slot
 * (`infra/cpu-profile-capture.ts`): it never stacks with a capture already
 * running, the server ends it at its time limit, and the sampling is coarse
 * (`STEADY_SAMPLING_INTERVAL_US`). The blocks inside that window are named the
 * way the boot's are, plus their callers (`CALLER_DEPTH` frames, top
 * `STEADY_TOP_CHAINS`), and the report goes ONLY to the private `0600`
 * diagnostics directory. The shared gateway log carries a pointer to the file
 * and nothing else: no frame, no argument, no string.
 *
 * Every long block also adds one line to a private context file
 * (`STEADY_CONTEXT_FILE`): the periodic tasks in its window, its busiest holder,
 * and how long ago each periodic task last ticked, so a timer whose period
 * matches the blocks' cadence shows itself before a capture lands.
 *
 * Cost: one `Profiler.start` (210-296 ms measured on a boot) at most once an
 * hour, at most 120 s of 10 ms sampling, one stop and a summary; one small
 * private file write per long block.
 */

import path from "node:path";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  describeRecordedBlock,
  isBootCpuWindowOpen,
  summariseSampleWindow,
  type RecordedBootBlock,
} from "./boot-cpu-profiler.js";
import {
  replacePrivateDiagnosticFile,
  runningCpuProfileCapture,
  startCpuProfileCapture,
  stopCpuProfileCapture,
  writePrivateDiagnosticFile,
  type EndedCapture,
} from "./cpu-profile-capture.js";
import { periodicTaskLastStarts } from "./periodic-tasks.js";

/** A steady-state block at least this long arms a capture. */
export const STEADY_BLOCK_TRIGGER_MS = 3000;
/** At most one capture per this interval, per process. */
export const STEADY_PROFILE_MIN_INTERVAL_MS = 60 * 60_000;
/**
 * The longest a capture samples; the capture slot ends it there. A capture is held open until a long block ends
 * inside it (`STEADY_STOP_AFTER_BLOCK_MS` later it stops), so this is the cap, not the usual length. On mai the first
 * capture ran a fixed 30 s right after a block and caught none, the blocks then landing about every 2 minutes.
 */
export const STEADY_PROFILE_DURATION_MS = 120_000;
/** How long after a long block ends inside a capture the capture stops. */
export const STEADY_STOP_AFTER_BLOCK_MS = 500;
/**
 * When the last two long blocks were this far apart or more (and no further than `STEADY_CADENCE_MAX_GAP_MS`), the
 * capture's start waits so its window covers the next block the cadence predicts: it starts
 * `STEADY_AIM_LEAD_MS` before it.
 */
export const STEADY_AIM_MIN_GAP_MS = 90_000;
export const STEADY_AIM_LEAD_MS = 60_000;
export const STEADY_CADENCE_MAX_GAP_MS = 10 * 60_000;
/** The block context file, replaced in place, and how many long blocks it keeps. */
export const STEADY_CONTEXT_FILE = "steady-block-context.txt";
export const STEADY_CONTEXT_KEEP = 20;
/** How many periodic tasks a context line lists by time since their last tick. */
export const STEADY_CONTEXT_TASKS = 12;
/** V8's default is 1 ms; ten times coarser still puts ~100 samples in a one-second block. */
export const STEADY_SAMPLING_INTERVAL_US = 10_000;
/** Blocks shorter than this inside a capture are not reported. */
export const STEADY_BLOCK_RECORD_MS = 1000;
/** The most blocks one report names. */
export const STEADY_MAX_BLOCKS = 12;
/** Caller chains named per block and for the whole window. */
export const STEADY_TOP_CHAINS = 3;

type SteadyLogger = { warn?: (msg: string) => void; info?: (msg: string) => void };

/**
 * Pointer metadata handed to a registered report listener after `writeReport`
 * writes a private steady-block report. Strictly the file's basename, byte
 * size, block count and capture stop timestamp -- never a directory path and
 * never a frame label. Reading the private file stays a host-side act.
 */
export type SteadyReportNotice = {
  fileName: string;
  bytes: number;
  blocks: number;
  atMs: number;
};

export type SteadyReportListener = (notice: SteadyReportNotice) => void | Promise<void>;

type SteadyState = {
  captureId: string | null;
  /** The stop scheduled after a long block landed inside the capture. */
  stopTimer: ReturnType<typeof setTimeout> | null;
  /** A capture start delayed to the cadence's predicted block. */
  pendingStart: ReturnType<typeof setTimeout> | null;
  /** When the last long block (>= the trigger) ended, after boot. */
  lastLongBlockAtMs: number | null;
  /** The context lines of the last long blocks, newest last. */
  context: string[];
  blocks: RecordedBootBlock[];
  blocksSeen: number;
  lastStartedAtMs: number | null;
  lastReportPath: string | null;
  log: SteadyLogger | null;
  reportListener: SteadyReportListener | null;
};

const state = resolveGlobalSingleton<SteadyState>(
  Symbol.for("player-one.infra.steady-block-profiler"),
  (): SteadyState => ({
    captureId: null,
    stopTimer: null,
    pendingStart: null,
    lastLongBlockAtMs: null,
    context: [],
    blocks: [],
    blocksSeen: 0,
    lastStartedAtMs: null,
    lastReportPath: null,
    log: null,
    reportListener: null,
  }),
);

/**
 * Register the gateway-side listener notified after `writeReport` writes a
 * private steady-block report (idempotent across SIGUSR1 reloads). Passing
 * `null` clears it.
 */
export function registerSteadyReportListener(listener: SteadyReportListener | null): void {
  state.reportListener = listener;
}

function chainsLine(chains: readonly { label: string; ms: number }[]): string {
  return chains
    .slice(0, STEADY_TOP_CHAINS)
    .map((chain) => `${chain.label} ${chain.ms}ms`)
    .join("; ");
}

/** The report's text: what each block ran, and who called it. Names only. Exported for tests. */
export function formatSteadyReport(ended: EndedCapture, blocks: readonly RecordedBootBlock[]): string {
  const lines = [
    `steady cpu report: capture ${ended.id.slice(0, 8)}, ${ended.reason}, ${ended.elapsedMs}ms sampled, ${blocks.length} block(s)`,
  ];
  const profile = ended.profile;
  if (!profile) {
    lines.push("the inspector returned no profile");
    return `${lines.join("\n")}\n`;
  }
  for (const block of blocks) {
    lines.push(...describeRecordedBlock(profile, ended.stoppedAtMs, block));
    const fromEndUs = Math.max(0, (ended.stoppedAtMs - block.endedAtMs) * 1000);
    const summary = summariseSampleWindow(profile, fromEndUs, fromEndUs + block.lagMs * 1000);
    if (summary.callers.length > 0) {
      lines.push(`block #${block.index} callers -- ${chainsLine(summary.callers)}`);
    }
  }
  const whole = summariseSampleWindow(profile, 0, Number.MAX_SAFE_INTEGER);
  if (whole.callers.length > 0) {
    lines.push(`whole capture callers -- ${chainsLine(whole.callers)}`);
  }
  return `${lines.join("\n")}\n`;
}

function writeReport(ended: EndedCapture): void {
  const blocks = state.blocks;
  state.blocks = [];
  state.captureId = null;
  if (state.stopTimer) {
    clearTimeout(state.stopTimer);
    state.stopTimer = null;
  }
  try {
    const stamp = new Date(ended.stoppedAtMs).toISOString().replace(/[:.]/g, "-");
    const report = formatSteadyReport(ended, blocks);
    const written = writePrivateDiagnosticFile(`steady-blocks-${stamp}.txt`, report);
    state.lastReportPath = written;
    const fileName = path.basename(written);
    const bytes = Buffer.byteLength(report);
    const blockCount = blocks.length;
    // A pointer, nothing else: the file's name, its size and how many blocks it holds. The frames stay in the file.
    state.log?.warn?.(
      `[event-loop] steady cpu report written privately: ${fileName}, ${bytes} bytes, ${blockCount} block(s), in the private diagnostics directory`,
    );
    const listener = state.reportListener;
    if (listener) {
      const notice: SteadyReportNotice = { fileName, bytes, blocks: blockCount, atMs: ended.stoppedAtMs };
      void Promise.resolve()
        .then(() => listener(notice))
        .catch((error) => {
          state.log?.warn?.(`[event-loop] steady cpu report notify failed: ${textFromUnknown(error).slice(0, 200)}`);
        });
    }
  } catch (error) {
    state.log?.warn?.(`[event-loop] steady cpu report not written: ${textFromUnknown(error).slice(0, 200)}`);
  }
}

/** What the monitor knew about a block's window: the periodic tasks open in it and its busiest holder. Names only. */
export type SteadyBlockContext = { periodic?: readonly string[]; holder?: string };

/**
 * One line per long block, kept in a private file replaced in place: the periodic tasks in the window, the busiest
 * holder, and how long ago each periodic task last ticked. A task whose period matches the blocks' cadence shows
 * itself over a few blocks, before any capture lands. Names and durations only.
 */
function recordContext(nowMs: number, lagMs: number, context: SteadyBlockContext | undefined): void {
  const since = periodicTaskLastStarts()
    .slice(0, STEADY_CONTEXT_TASKS)
    .map((task) => `${task.name} ${Math.round(task.sinceMs / 1000)}s ago`)
    .join(", ");
  const gap =
    state.lastLongBlockAtMs === null ? "" : `, ${Math.round((nowMs - state.lastLongBlockAtMs) / 1000)}s after the last`;
  const line =
    `${new Date().toISOString()} blocked ${lagMs}ms${gap}` +
    `; periodic in window: ${context?.periodic?.length ? context.periodic.join(", ") : "none"}` +
    `; busiest holder: ${context?.holder ?? "none"}` +
    `; periodic last ticked: ${since || "none"}`;
  state.context = [...state.context, line].slice(-STEADY_CONTEXT_KEEP);
  try {
    replacePrivateDiagnosticFile(STEADY_CONTEXT_FILE, `${state.context.join("\n")}\n`);
  } catch (error) {
    state.log?.warn?.(`[event-loop] steady block context not written: ${textFromUnknown(error).slice(0, 200)}`);
  }
}

/** Start a capture now. On refusal (another capture runs) the hourly gate is given back. */
function startCapture(nowMs: number): boolean {
  const started = startCpuProfileCapture({
    owner: "steady-block",
    maxDurationMs: STEADY_PROFILE_DURATION_MS,
    samplingIntervalUs: STEADY_SAMPLING_INTERVAL_US,
    onEnd: writeReport,
  });
  if (!started.ok) {
    // Never stack: try again on a later block.
    state.lastStartedAtMs = null;
    return false;
  }
  state.lastStartedAtMs = nowMs;
  state.captureId = started.id;
  state.blocks = [];
  return true;
}

/**
 * Told about every lag-monitor tick. Returns the clause the blocked line
 * carries: never a frame, at most a note that a capture runs or is scheduled,
 * or where the last report went. "" while the boot window is open (the boot
 * profiler owns it).
 */
export function observeSteadyLoopLag(
  lagMs: number,
  blocked: boolean,
  log?: SteadyLogger,
  /**
   * A MONOTONIC clock (performance.now() by default) for the hourly gate and the cadence, so a wall-clock step back
   * cannot stretch the gate (review of #710). Block records and the context line use the wall clock.
   */
  nowMs = performance.now(),
  context?: SteadyBlockContext,
): string {
  if (isBootCpuWindowOpen()) {
    return "";
  }
  if (log) {
    state.log = log;
  }
  const long = blocked && lagMs >= STEADY_BLOCK_TRIGGER_MS;
  if (long) {
    recordContext(nowMs, lagMs, context);
  }
  const wallMs = Date.now();
  const gapMs = long && state.lastLongBlockAtMs !== null ? nowMs - state.lastLongBlockAtMs : null;
  if (long) {
    state.lastLongBlockAtMs = nowMs;
  }
  const running = runningCpuProfileCapture();
  if (state.captureId && running?.id === state.captureId) {
    if (blocked && lagMs >= STEADY_BLOCK_RECORD_MS && state.blocks.length < STEADY_MAX_BLOCKS) {
      state.blocksSeen += 1;
      state.blocks.push({
        index: state.blocksSeen,
        endedAtMs: wallMs,
        endedAtUptimeS: Math.round(process.uptime() * 10) / 10,
        lagMs,
        openSteps: [],
      });
    }
    if (long && !state.stopTimer) {
      // The block the capture was held open for has ended: stop shortly after, rather than sample on to the cap.
      const id = state.captureId;
      const timer = setTimeout(() => {
        state.stopTimer = null;
        stopCpuProfileCapture(id);
      }, STEADY_STOP_AFTER_BLOCK_MS);
      timer.unref?.();
      state.stopTimer = timer;
    }
    return blocked ? "; steady cpu capture running (report to the private diagnostics directory)" : "";
  }
  if (state.captureId && running?.id !== state.captureId) {
    // Ours ended (its report is written by its own end); nothing to carry.
    state.captureId = null;
  }
  if (!long) {
    return "";
  }
  if (state.pendingStart) {
    // A long block came before the predicted one: the cadence is shorter than it looked. Start now.
    clearTimeout(state.pendingStart);
    state.pendingStart = null;
    return startCapture(nowMs) ? "; steady cpu capture started (report to the private diagnostics directory)" : "";
  }
  if (gapMs === null) {
    // The first long block since boot: no cadence yet, so start nothing and spend no hour. A capture started now
    // would run its 120 s straight after a block, the shape that caught nothing on mai, and use up the hour
    // (review of #710). The next long block aims or starts.
    return "";
  }
  if (state.lastStartedAtMs !== null && nowMs - state.lastStartedAtMs < STEADY_PROFILE_MIN_INTERVAL_MS) {
    return state.lastReportPath ? `; last steady cpu report: ${state.lastReportPath}` : "";
  }
  if (gapMs >= STEADY_AIM_MIN_GAP_MS && gapMs <= STEADY_CADENCE_MAX_GAP_MS) {
    // Aim: the next block is due about `gapMs` from now; start `STEADY_AIM_LEAD_MS` before it, held open until it ends.
    const delayMs = gapMs - STEADY_AIM_LEAD_MS;
    state.lastStartedAtMs = nowMs;
    const timer = setTimeout(() => {
      state.pendingStart = null;
      startCapture(performance.now());
    }, delayMs);
    timer.unref?.();
    state.pendingStart = timer;
    return `; steady cpu capture scheduled in ${Math.round(delayMs / 1000)}s (report to the private diagnostics directory)`;
  }
  return startCapture(nowMs) ? "; steady cpu capture started (report to the private diagnostics directory)" : "";
}

/** Tests only. */
export function resetSteadyBlockProfilerForTests(): void {
  for (const timer of [state.stopTimer, state.pendingStart]) {
    if (timer) {
      clearTimeout(timer);
    }
  }
  state.stopTimer = null;
  state.pendingStart = null;
  state.lastLongBlockAtMs = null;
  state.context = [];
  state.captureId = null;
  state.blocks = [];
  state.blocksSeen = 0;
  state.lastStartedAtMs = null;
  state.lastReportPath = null;
  state.log = null;
  state.reportListener = null;
}
