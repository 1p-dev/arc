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
 * once per `STEADY_PROFILE_MIN_INTERVAL_MS`, this profiles the next
 * `STEADY_PROFILE_DURATION_MS` through the shared capture slot
 * (`infra/cpu-profile-capture.ts`): it never stacks with a capture already
 * running, the server ends it at its time limit, and the sampling is coarse
 * (`STEADY_SAMPLING_INTERVAL_US`). The blocks inside that window are named the
 * way the boot's are, plus their callers (`CALLER_DEPTH` frames, top
 * `STEADY_TOP_CHAINS`), and the report goes ONLY to the private `0600`
 * diagnostics directory. The shared gateway log carries a pointer to the file
 * and nothing else: no frame, no argument, no string.
 *
 * Cost: one `Profiler.start` (210-296 ms measured on a boot) at most once an
 * hour, 30 s of 10 ms sampling, one stop and a summary.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  describeRecordedBlock,
  isBootCpuWindowOpen,
  summariseSampleWindow,
  type RecordedBootBlock,
} from "./boot-cpu-profiler.js";
import {
  runningCpuProfileCapture,
  startCpuProfileCapture,
  writePrivateDiagnosticFile,
  type EndedCapture,
} from "./cpu-profile-capture.js";

/** A steady-state block at least this long arms a capture. */
export const STEADY_BLOCK_TRIGGER_MS = 3000;
/** At most one capture per this interval, per process. */
export const STEADY_PROFILE_MIN_INTERVAL_MS = 60 * 60_000;
/** How long a capture samples; the capture slot ends it there. */
export const STEADY_PROFILE_DURATION_MS = 30_000;
/** V8's default is 1 ms; ten times coarser still puts ~100 samples in a one-second block. */
export const STEADY_SAMPLING_INTERVAL_US = 10_000;
/** Blocks shorter than this inside a capture are not reported. */
export const STEADY_BLOCK_RECORD_MS = 1000;
/** The most blocks one report names. */
export const STEADY_MAX_BLOCKS = 12;
/** Caller chains named per block and for the whole window. */
export const STEADY_TOP_CHAINS = 3;

type SteadyLogger = { warn?: (msg: string) => void; info?: (msg: string) => void };

type SteadyState = {
  captureId: string | null;
  blocks: RecordedBootBlock[];
  blocksSeen: number;
  lastStartedAtMs: number | null;
  lastReportPath: string | null;
  log: SteadyLogger | null;
};

const state = resolveGlobalSingleton<SteadyState>(
  Symbol.for("player-one.infra.steady-block-profiler"),
  (): SteadyState => ({
    captureId: null,
    blocks: [],
    blocksSeen: 0,
    lastStartedAtMs: null,
    lastReportPath: null,
    log: null,
  }),
);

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
  try {
    const stamp = new Date(ended.stoppedAtMs).toISOString().replace(/[:.]/g, "-");
    const written = writePrivateDiagnosticFile(`steady-blocks-${stamp}.txt`, formatSteadyReport(ended, blocks));
    state.lastReportPath = written;
    // A pointer, nothing else: the frames stay in the private file.
    state.log?.warn?.(`[event-loop] steady cpu report written privately: ${written} (${blocks.length} block(s))`);
  } catch (error) {
    state.log?.warn?.(`[event-loop] steady cpu report not written: ${textFromUnknown(error).slice(0, 200)}`);
  }
}

/**
 * Told about every lag-monitor tick. Returns the clause the blocked line
 * carries: never a frame, at most a note that a capture runs or where the last
 * report went. "" while the boot window is open (the boot profiler owns it).
 */
export function observeSteadyLoopLag(lagMs: number, blocked: boolean, log?: SteadyLogger, nowMs = Date.now()): string {
  if (isBootCpuWindowOpen()) {
    return "";
  }
  if (log) {
    state.log = log;
  }
  const running = runningCpuProfileCapture();
  if (state.captureId && running?.id === state.captureId) {
    if (blocked && lagMs >= STEADY_BLOCK_RECORD_MS && state.blocks.length < STEADY_MAX_BLOCKS) {
      state.blocksSeen += 1;
      state.blocks.push({
        index: state.blocksSeen,
        endedAtMs: nowMs,
        endedAtUptimeS: Math.round(process.uptime() * 10) / 10,
        lagMs,
        openSteps: [],
      });
    }
    return blocked ? "; steady cpu capture running (report to the private diagnostics directory)" : "";
  }
  if (state.captureId && running?.id !== state.captureId) {
    // Ours ended (its report is written by its own end); nothing to carry.
    state.captureId = null;
  }
  if (!blocked || lagMs < STEADY_BLOCK_TRIGGER_MS) {
    return "";
  }
  if (state.lastStartedAtMs !== null && nowMs - state.lastStartedAtMs < STEADY_PROFILE_MIN_INTERVAL_MS) {
    return state.lastReportPath ? `; last steady cpu report: ${state.lastReportPath}` : "";
  }
  const started = startCpuProfileCapture({
    owner: "steady-block",
    maxDurationMs: STEADY_PROFILE_DURATION_MS,
    samplingIntervalUs: STEADY_SAMPLING_INTERVAL_US,
    onEnd: writeReport,
  });
  if (!started.ok) {
    // Another capture runs (the operator's, or the boot's): never stack. Try again on a later block.
    return "";
  }
  state.lastStartedAtMs = nowMs;
  state.captureId = started.id;
  state.blocks = [];
  return `; steady cpu capture started for ${STEADY_PROFILE_DURATION_MS / 1000}s (report to the private diagnostics directory)`;
}

/** Tests only. */
export function resetSteadyBlockProfilerForTests(): void {
  state.captureId = null;
  state.blocks = [];
  state.blocksSeen = 0;
  state.lastStartedAtMs = null;
  state.lastReportPath = null;
  state.log = null;
}
