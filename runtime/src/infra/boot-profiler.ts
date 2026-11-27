/**
 * Boot profiler -- one place that records where startup time, CPU, and memory
 * go, so we can optimise the runtime boot sequence (issue #89: the runtime
 * grows past its memory request at boot and we need to know which subsystem
 * dominates -- workspace watcher, skills-sync, search-doc build, etc.).
 *
 * Every boot step is wrapped with `bootTime` / `bootTimeSync` (or fed via
 * `bootRecord` for code that already self-times, e.g. gateway-warmup); a step
 * that is delayed far enough to start after boot winds down uses
 * `bootTimeLate`, the one wrapper that still records past that line. Each
 * span captures:
 *   - wall time   (elapsed ms)
 *   - CPU time    (process.cpuUsage() delta -- tells compile/CPU work apart
 *                  from disk/network waits)
 *   - memory      (RSS + heapUsed delta, and the RSS after the span)
 *
 * A 250ms sampler records a process-wide RSS timeline + peak. Because a
 * synchronously blocked event loop also blocks the sampler, a gap in the
 * timeline (plus the last `[boot] start` log line) pinpoints the subsystem
 * that owns a blocking stall -- directly the "6-minute log gap" in #89.
 *
 * Output (always on):
 *   - `[boot] start name=...` before each span and `[boot] done name=... wall=
 *     ... cpu=... rssΔ=... rss=...` after.
 *   - the boot timing summary once boot settles (debounced), and again when
 *     gateway-warmup reports ready; its format is below.
 *   - the full dataset as JSON at a single fixed path (overwritten every boot,
 *     never timestamped -- no archive accumulates): the spans with their
 *     parents, the core marks and the phases.
 *
 * The summary, one log record, for a reader comparing boots across releases:
 *
 *   [boot] ===== boot timing summary (reason=ready) ===== core-before-plugin=21711ms spans=55 peakRss=... cpuTotal=... lastEnd=+38453ms pluginWindowCpu=...
 *   [boot] phases (critical path, ms, in order; they add up to ready): node=338 modules=12747 core=8620 plugins=843 listen=3193 warm-up=1033 boot-steps=12028 ready=38802
 *   [boot] boot-steps held by (top-level steps, ms inside the phase): core-agents:provision 11557, skills-sync 11505, update-gate:check 1082
 *   [core-boot] marks (ms since process start): entry +338, cli-import +343 (+5), ..., ready +38802 (+12028)
 *   [boot] NOTE 30 of 55 spans overlapped in time (marked ~). ...
 *   [boot] -- by wall time -- (a step's children are indented under it)
 *     name                               start     wall     cpu     rssΔ      rss
 *     skills-sync                       +22012  16267ms ...
 *       skills:load-index               +22017   1145ms ...
 *   [boot] -- by RSS delta (memory) --
 *   [boot] -- by CPU time --
 *
 * PHASES are the stable, comparable part. Seven, always printed, in this
 * order, each running from the end of the one before to its own closing mark
 * (`BOOT_PHASES`), so they never overlap and their sum is the readiness
 * marker's time since process start:
 *   node        process start -> `entry`: node itself and the entry chunk
 *   modules     `entry` -> `cli-entry`: the CLI and the gateway's module graph
 *               load; nothing logs in it
 *   core        `cli-entry` -> `before-plugins`: config, vault, secrets, auth,
 *               migrations
 *   plugins     `before-plugins` -> `after-plugins`: the boot sequence starts
 *               its steps, the plugins load and register
 *   listen      `after-plugins` -> `before-sidecars`: the listeners come up
 *   warm-up     -> `catalogue-loaded`: the model catalogue loads (0 when it
 *               had loaded before the listeners were up)
 *   boot-steps  -> `ready`: readiness waits for the boot's steps to close (#878)
 * A phase whose closing mark has not been recorded (a summary before ready, a
 * process that is not the gateway) prints `-`, and the next phase runs from
 * the last mark there is. The `held by` line names the top-level steps that
 * kept `boot-steps` open, by how much of it they spanned.
 *
 * SPANS are the detail, and they overlap: the boot runs its steps side by
 * side, so their walls do not add up to anything and the span set changes
 * whenever a step is added, split or renamed. A span opened while another was
 * open in the same async context is that span's child (`parent`), found at run
 * time rather than from its name, and the by-wall view indents it under its
 * parent: top-level spans by wall, children by start. `~` marks a span that
 * overlapped one that is neither its ancestor nor its descendant; on such a
 * row cpu and rssΔ are the process's, and wall is the only number that is
 * the step's own.
 *
 * State lives on globalThis: the plugin modules that still call in are
 * evaluated several times per process (hook ctx vs runtime ctx vs each agent
 * ctx), so the profiler must be a process singleton -- the same pattern the
 * plugin's boot-era `__*` guards used (the boot sequence is runtime-owned
 * now, `src/gateway/player-one-boot.ts`).
 * Each unique span name is recorded only the FIRST time it completes, so the
 * report stays a clean cold-boot picture despite register() firing ~6 times.
 *
 * No runtime-context dependency (node builtins plus the dependency-free
 * request-gate sibling) so context-less modules -- skills sync, events, search
 * documents -- can call it. All static imports (no static/dynamic mix).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { textFromUnknown } from "../shared/unknown-text.js";
import { coreBootMarks, formatCoreBootMarks, type CoreBootMarkRecord } from "./core-boot-marks.js";
import { resolveDiagnosticsDir, resolveHeapSnapshotsDir } from "./heap-snapshot-paths.js";
import { getGate, gateWidthFromEnv } from "./request-gate.js";

const MB = 1024 * 1024;
const SAMPLE_INTERVAL_MS = 250;
const SETTLE_DEBOUNCE_MS = 3000;
// Keep sampling for a grace window after gateway-warmup reports ready, so the
// t+15s startup-emit search-doc build (a #89 memory suspect) still lands in the
// report on a fast cache-hit boot where "ready" fires within ~2s.
const READY_GRACE_MS = 30_000;
// Backstop wind-down for a boot that never reaches "ready" (e.g. a stall). Set
// generously so it spans the multi-minute blocking gaps described in #89.
const HARD_STOP_MS = 420_000;
const MAX_SAMPLES = 8192;
const MAX_TABLE_PRINTS = 5;
let reportPath = nodePath.join(os.tmpdir(), "player-one-boot-timing.json");

/** Where the JSON report is written. Resolved through `os.tmpdir()` rather
 *  than written as a literal: instances lay out their filesystems differently. */
export function bootTimingReportPath(): string {
  return reportPath;
}

/**
 * Point the report at a scratch file. Tests only.
 *
 * The real path is a single fixed file that a live gateway rewrites on every
 * boot and an operator reads to see where startup went; a test must never be
 * the thing that last wrote it.
 */
export function setBootTimingReportPathForTests(path: string): void {
  reportPath = path;
}

/**
 * Where a peak heap snapshot lands: inside the operator-only protected
 * diagnostics directory (`<stateDir>/diagnostics/heapsnapshots`), never in
 * world-readable `/tmp` or any agent workspace.
 */
export function heapSnapshotPath(rssMb: number, env: NodeJS.ProcessEnv = process.env, homedir?: () => string): string {
  return nodePath.join(resolveHeapSnapshotsDir(env, homedir), `heap-peak-${Math.round(rssMb)}MB.heapsnapshot`);
}

type BootPeakHeapSnapshotCaptureFn = (filename: string) => Promise<{ ok: boolean; path?: string; message?: string }>;

let bootPeakHeapSnapshotCapture: BootPeakHeapSnapshotCaptureFn | null = null;

/**
 * Registers the full heap-snapshot capture pipeline (storage admission,
 * single-flight lock, retention pruning) for `PLAYER_ONE_BOOT_HEAPSNAPSHOT=1`
 * peak captures without pulling storage/logging modules into `boot-profiler.ts`.
 */
export function setBootPeakHeapSnapshotCapture(capture: BootPeakHeapSnapshotCaptureFn | null): void {
  bootPeakHeapSnapshotCapture = capture;
}

function ensurePrivateBootDir(dirPath: string): void {
  try {
    const stat = fs.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to write boot heap snapshot to unsafe directory: ${dirPath}`);
    }
    if (process.platform !== "win32") {
      fs.chmodSync(dirPath, 0o700);
    }
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  fs.mkdirSync(dirPath, { mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(dirPath, 0o700);
  }
}

type BootLogger = {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
};

export type BootSpan = {
  name: string;
  /** ms since process start when the span began. */
  startOffsetMs: number;
  wallMs: number;
  cpuMs: number;
  rssDeltaMb: number;
  heapDeltaMb: number;
  rssAfterMb: number;
  status: "ok" | "fail";
  error?: string;
  /**
   * The span this one was opened inside: the innermost boot step open in the
   * same async context when it started. Absent for a top-level step.
   */
  parent?: string;
  /**
   * Set on a span recorded after the boot profiler wound down (`bootTimeLate`).
   * Such a span runs beside everything else the runtime does, so its cpuMs and
   * heap deltas are the process's over the wait, not the step's own; read the
   * wall only.
   */
  late?: true;
};

type RssSample = { tOffsetMs: number; rssMb: number };

type ProfilerState = {
  /** process.uptime()*1000 at first profiler load = time spent in Player One
   *  core before our plugin first registered. */
  anchorOffsetMs: number;
  /**
   * process.cpuUsage() (user + system, microseconds) at the same moment. The
   * summary reports the process's CPU since then against the wall since then:
   * the one figure that says whether the boot's back half is waiting or
   * working. Span cpu cannot: spans overlap and each reads the whole process.
   * Optional, like `openSteps`, for a state built by an older evaluation.
   */
  anchorCpuMicros?: number;
  spans: BootSpan[];
  seen: Set<string>;
  samples: RssSample[];
  peakRssMb: number;
  logger: BootLogger;
  sampler?: ReturnType<typeof setInterval>;
  settleTimer?: ReturnType<typeof setTimeout>;
  hardTimer?: ReturnType<typeof setTimeout>;
  readyGraceTimer?: ReturnType<typeof setTimeout>;
  firstSpanAt?: number;
  tablePrints: number;
  stopped: boolean;
  heapSnapDone?: boolean;
  lastGCAt?: number;
  bootGCs?: number;
  /**
   * Boot steps that have STARTED and not finished, name -> in-flight count.
   *
   * Separate from `spans` (which records a step only when it completes, and
   * only the first time) because the question this answers is asked while the
   * steps are still running: when the lag monitor sees a block, which steps
   * were open? A count rather than a set, because `bootTime` is re-entered on
   * a reload and the same name can be in flight twice.
   *
   * Optional so a state object built by an earlier evaluation of this module
   * -- it lives on globalThis and the bundle is code-split -- is upgraded in
   * place rather than read as corrupt.
   */
  openSteps?: Map<string, number>;
  /**
   * The part of `openSteps` opened through `bootTimeLate`, name -> in-flight
   * count. A late step runs after boot on purpose, so the readiness wait
   * (`waitForBootStepsToClose`) must not wait for it; the lag monitor's
   * context line still names it through `openSteps`.
   */
  openLateSteps?: Map<string, number>;
  /**
   * The boot step each async context is inside, so a span opened within
   * another is recorded as its child. On the state, not in module scope, for
   * the same reason as the rest of it: a second evaluation of this module must
   * see the same steps. Optional, like `openSteps`.
   */
  context?: AsyncLocalStorage<string>;
};

function processCpuMicros(): number {
  const usage = process.cpuUsage();
  return usage.user + usage.system;
}

/**
 * The process's CPU and wall since the profiler's anchor (the first plugin
 * load), as `pluginWindowCpu=<cpu>ms/<wall>ms`. CPU counts every thread of
 * the process (GC helpers and the fs thread pool too), so it can exceed wall.
 */
export function formatPluginWindowCpu(st: { anchorOffsetMs: number; anchorCpuMicros?: number }): string | null {
  if (typeof st.anchorCpuMicros !== "number") {
    return null;
  }
  const cpuMs = Math.round((processCpuMicros() - st.anchorCpuMicros) / 1000);
  const wallMs = Math.round(nowMs() - st.anchorOffsetMs);
  return `pluginWindowCpu=${cpuMs}ms/${wallMs}ms`;
}

function nowMs(): number {
  // ms since process start. Monotonic-ish and survives wall-clock changes.
  return Math.round(process.uptime() * 1000);
}

function rssMb(): number {
  return Math.round((process.memoryUsage().rss / MB) * 10) / 10;
}

// ---------------------------------------------------------------------------
// Force-GC after each boot wave settles (#89 transient-spike mitigation)
// ---------------------------------------------------------------------------
// The boot RSS spike is V8 heap reservation + native compile scratch during
// allocation churn; the live JS heap stays ~400-450MB throughout. V8 hands the
// reserved pages back to the OS eventually (the spike self-resolves to ~680MB),
// but slowly -- long enough for the k8s eviction selector to catch it. Forcing a
// full GC right after each boot wave settles collapses the tail early, shrinking
// the high-RSS window. GC only frees memory, so there is no OOM risk (unlike a
// heap cap). Enabled at runtime via v8.setFlagsFromString so no --expose-gc
// launch flag is needed. Escape hatch: PLAYER_ONE_BOOT_GC=off.

let gcFn: (() => void) | null = null;
let gcResolved = false;

function getGC(): (() => void) | null {
  if (gcResolved) {
    return gcFn;
  }
  gcResolved = true;
  try {
    const existing = (globalThis as Record<string, unknown>).gc;
    if (typeof existing === "function") {
      gcFn = existing as () => void;
      return gcFn;
    }
    const v8 = require("node:v8");
    const vm = require("node:vm");
    v8.setFlagsFromString("--expose-gc");
    const g = vm.runInNewContext("gc");
    gcFn = typeof g === "function" ? g : null;
  } catch {
    gcFn = null;
  }
  return gcFn;
}

// Opt-in (PLAYER_ONE_BOOT_GC=on) -- OFF by default. Measured ineffective for the #89
// boot spike: a forced gc() frees the transient boot GARBAGE (heapUsed dropped
// 2212->398MB in one call) but V8 keeps the freed pages reserved, so RSS barely
// moves (~80MB). Kept as a diagnostic (it logs heapUsed vs rss so you can see the
// garbage-vs-reservation split), not a fix. Throttled + capped + sampler-only, so
// runtime is never touched even when enabled.
function samplerGC(st: ProfilerState, rssNow: number): void {
  if (process.env.PLAYER_ONE_BOOT_GC !== "on") {
    return;
  }
  if (rssNow < 1500) {
    return;
  }
  if ((st.bootGCs ?? 0) >= 10) {
    return;
  }
  if (nowMs() - (st.lastGCAt ?? 0) < 3000) {
    return;
  }
  st.lastGCAt = nowMs();
  st.bootGCs = (st.bootGCs ?? 0) + 1;
  const gc = getGC();
  if (!gc) {
    st.logger.warn?.(`[boot] gc UNAVAILABLE (rss=${rssNow}MB)`);
    return;
  }
  const heapBefore = Math.round(process.memoryUsage().heapUsed / MB);
  try {
    gc();
  } catch (err) {
    st.logger.warn?.(`[boot] gc threw: ${textFromUnknown(err)}`);
    return;
  }
  const after = rssMb();
  const heapAfter = Math.round(process.memoryUsage().heapUsed / MB);
  st.logger.info?.(
    `[boot] gc #${st.bootGCs}: rss ${rssNow}->${after}MB (Δ${Math.round(rssNow - after)}) ` +
      `heapUsed ${heapBefore}->${heapAfter}MB`,
  );
}

function getState(): ProfilerState {
  const g = globalThis as Record<string, unknown>;
  let st = g.__playerOneBootProfiler as ProfilerState | undefined;
  if (!st) {
    st = {
      anchorOffsetMs: nowMs(),
      anchorCpuMicros: processCpuMicros(),
      spans: [],
      seen: new Set<string>(),
      samples: [],
      peakRssMb: rssMb(),
      logger: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
      tablePrints: 0,
      stopped: false,
    };
    g.__playerOneBootProfiler = st;
  }
  return st;
}

/** Point the profiler at the plugin logger (else it falls back to console). */
export function setBootLogger(logger: BootLogger): void {
  const st = getState();
  if (logger && (logger.info || logger.warn)) {
    st.logger = logger;
  }
}

/** ms spent in Player One core before our plugin first loaded. */
export function bootStartOffsetMs(): number {
  return getState().anchorOffsetMs;
}

function countUp(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
}

function countDown(counts: Map<string, number> | undefined, name: string): void {
  if (!counts) {
    return;
  }
  const remaining = (counts.get(name) ?? 0) - 1;
  if (remaining > 0) {
    counts.set(name, remaining);
  } else {
    counts.delete(name);
  }
}

function markStepOpen(st: ProfilerState, name: string, late = false): void {
  countUp((st.openSteps ??= new Map<string, number>()), name);
  if (late) {
    countUp((st.openLateSteps ??= new Map<string, number>()), name);
  }
}

function markStepClosed(st: ProfilerState, name: string, late = false): void {
  countDown(st.openSteps, name);
  if (late) {
    countDown(st.openLateSteps, name);
  }
}

function stepContext(st: ProfilerState): AsyncLocalStorage<string> {
  return (st.context ??= new AsyncLocalStorage<string>());
}

/**
 * The parent of a step starting now: the step this async context is inside,
 * while that step is still open. A step that a finished one scheduled (a timer
 * it set, a promise it left running) starts in its context too, but after it
 * closed; that is follow-on work, not part of it, and stays top-level.
 */
function currentParent(st: ProfilerState, name: string): string | undefined {
  const inside = stepContext(st).getStore();
  if (inside === undefined || inside === name) {
    return undefined;
  }
  return (st.openSteps?.get(inside) ?? 0) > 0 ? inside : undefined;
}

/**
 * The boot steps in flight right now, in the order they started.
 *
 * Read by `infra/boot-cpu-profiler.ts` when the lag monitor sees a block, so
 * the line says which steps were open while the loop was held. It is context,
 * not attribution: five spans were open across the tenant's 9 s block and at
 * most one of them was holding the thread. The frame names on the same line
 * are the attribution; this says what was in flight around them.
 */
export function openBootStepNames(): string[] {
  return [...(getState().openSteps ?? new Map<string, number>()).keys()];
}

/**
 * The open steps that belong to the boot itself: `openBootStepNames` less any
 * name that is open only as a `bootTimeLate` step.
 */
export function openBootWorkNames(): string[] {
  const st = getState();
  const late = st.openLateSteps;
  return [...(st.openSteps ?? new Map<string, number>())]
    .filter(([name, count]) => count > (late?.get(name) ?? 0))
    .map(([name]) => name);
}

/**
 * The steps open through `bootTimeLate` right now, in the order they started.
 *
 * The other half of `openBootWorkNames`, for the readers that run after boot:
 * the lag monitor's blocked line once the boot CPU window has closed, and the
 * clean-shutdown sentinel, which records what was still running when a stop
 * arrived (#64). A late step is the boot's post-ready work, and post-ready
 * work starving `/healthz` is how a slow boot becomes a liveness restart loop.
 */
export function openLateBootStepNames(): string[] {
  return [...(getState().openLateSteps ?? new Map<string, number>()).keys()];
}

/** How long readiness waits for the boot steps before it is written anyway. */
export const BOOT_STEPS_WAIT_CAP_MS = 60_000;

export type BootStepsWait = {
  /** The boot steps open when the wait began, in the order they started. */
  openAtStart: string[];
  /** The boot steps still open when the wait ended; empty unless it hit the cap. */
  stillOpen: string[];
  waitedMs: number;
  capped: boolean;
};

export type BootStepsWaitOptions = {
  capMs?: number;
  pollMs?: number;
  /** Consecutive polls that must find nothing open: one step often starts as the one before it ends. */
  quietPolls?: number;
};

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    // The wait holds back a readiness write, never the process's exit.
    (t as unknown as { unref?: () => void }).unref?.();
  });
}

/**
 * Wait, up to a cap, until no boot step is open (#878).
 *
 * The gateway wrote its readiness marker as soon as the model catalogue
 * loaded, and on tenant-1a2b3c4e at 0.3.258 that was 27 s before the boot's own
 * steps finished: skills sync and prune, prompt-mode enforcement, profile
 * hydration, the routing check and agent provisioning kept the loop blocked
 * for 200 to 1700 ms at a time. Kubernetes routed traffic on the marker, and
 * both WebSocket connects in that window timed out at 10 s, the owner's
 * browser among them. Readiness now means the boot's work is done, so the
 * probe keeps traffic away until it is.
 *
 * Returns at once when nothing is open. Steps opened through `bootTimeLate`
 * do not count: they run after boot on purpose. The cap is the safety
 * property: a step that never closes delays readiness by the cap, never for
 * the life of the process, and the result names it.
 */
export async function waitForBootStepsToClose(opts: BootStepsWaitOptions = {}): Promise<BootStepsWait> {
  const capMs = opts.capMs ?? BOOT_STEPS_WAIT_CAP_MS;
  const pollMs = opts.pollMs ?? 250;
  const quietPolls = opts.quietPolls ?? 2;
  const startedAt = Date.now();
  const openAtStart = openBootWorkNames();
  if (openAtStart.length === 0) {
    return { openAtStart, stillOpen: [], waitedMs: 0, capped: false };
  }
  let quiet = 0;
  for (;;) {
    await sleepUnref(pollMs);
    const open = openBootWorkNames();
    quiet = open.length === 0 ? quiet + 1 : 0;
    const waitedMs = Date.now() - startedAt;
    if (quiet >= quietPolls) {
      return { openAtStart, stillOpen: [], waitedMs, capped: false };
    }
    if (waitedMs >= capMs) {
      return { openAtStart, stillOpen: open, waitedMs, capped: open.length > 0 };
    }
  }
}

function ensureSampler(st: ProfilerState): void {
  if (st.sampler || st.stopped) {
    return;
  }
  st.firstSpanAt ??= nowMs();
  const sampler = setInterval(() => {
    const r = rssMb();
    if (r > st.peakRssMb) {
      st.peakRssMb = r;
    }
    if (st.samples.length < MAX_SAMPLES) {
      st.samples.push({ tOffsetMs: nowMs(), rssMb: r });
    }
    samplerGC(st, r);
    // #89 spike attribution: when PLAYER_ONE_BOOT_HEAPSNAPSHOT=1, write ONE heap
    // snapshot the moment RSS crosses 1.5GB -- i.e. at the transient boot peak
    // (steady state is well under this, so it only fires during a real spike).
    if (!st.heapSnapDone && r > 1500 && process.env.PLAYER_ONE_BOOT_HEAPSNAPSHOT === "1") {
      st.heapSnapDone = true;
      void (async () => {
        try {
          const p = heapSnapshotPath(r);
          if (bootPeakHeapSnapshotCapture) {
            const result = await bootPeakHeapSnapshotCapture(nodePath.basename(p));
            if (result.ok && result.path) {
              st.logger.info?.(`[heap] PEAK snapshot at rss=${r}MB written: ${result.path}`);
            } else {
              st.logger.warn?.(`[heap] peak snapshot skipped/failed: ${result.message ?? "unknown reason"}`);
            }
            return;
          }
          const diagnosticsDir = resolveDiagnosticsDir();
          const snapshotsDir = resolveHeapSnapshotsDir();
          fs.mkdirSync(nodePath.dirname(diagnosticsDir), { recursive: true });
          ensurePrivateBootDir(diagnosticsDir);
          ensurePrivateBootDir(snapshotsDir);
          const v8 = await import("node:v8");
          const tmpPath = `${p}.${process.pid}.tmp`;
          try {
            v8.writeHeapSnapshot(tmpPath);
            if (process.platform !== "win32") {
              fs.chmodSync(tmpPath, 0o600);
            }
            fs.renameSync(tmpPath, p);
          } catch (writeErr) {
            try {
              fs.rmSync(tmpPath, { force: true });
            } catch {
              // Best-effort cleanup.
            }
            throw writeErr;
          }
          st.logger.info?.(`[heap] PEAK snapshot at rss=${r}MB written: ${p}`);
        } catch (err) {
          st.logger.warn?.(`[heap] peak snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    }
  }, SAMPLE_INTERVAL_MS);
  sampler.unref?.();
  st.sampler = sampler;

  const hard = setTimeout(() => emitReport("hard-stop"), HARD_STOP_MS);
  hard.unref?.();
  st.hardTimer = hard;
}

function commitSpan(st: ProfilerState, span: BootSpan): void {
  if (span.rssAfterMb > st.peakRssMb) {
    st.peakRssMb = span.rssAfterMb;
  }
  // First-occurrence only: keep the cold-boot picture clean despite repeated
  // register() passes and runtime re-invocations of wrapped helpers.
  if (st.seen.has(span.name)) {
    return;
  }
  st.seen.add(span.name);
  st.spans.push(span);
  if (st.stopped) {
    // Wind-down already wrote the report, so a span that finished after it --
    // a late step, or one that straddled the line -- is on the record only if
    // the file is rewritten now. No table print and no sampler: boot is over
    // and the RSS timeline is finished.
    writeJsonReport(st, "late-span");
    return;
  }
  scheduleEmit(st);
}

function logDone(st: ProfilerState, span: BootSpan): void {
  const sign = span.rssDeltaMb >= 0 ? "+" : "";
  // Log heapΔ alongside rssΔ: a span that grows RSS but NOT heapUsed is doing
  // native / transient-reservation work (the +100MB-RSS class), not retaining
  // live JS. heapDeltaMb was captured but never surfaced -- without it the boot
  // trace cannot tell which span grew the transient that V8/glibc then reserves.
  const heapSign = span.heapDeltaMb >= 0 ? "+" : "";
  st.logger.info?.(
    `[boot] done name=${span.name} wall=${span.wallMs}ms cpu=${span.cpuMs}ms ` +
      `rssΔ=${sign}${span.rssDeltaMb}MB heapΔ=${heapSign}${span.heapDeltaMb}MB rss=${span.rssAfterMb}MB` +
      (span.status === "fail" ? ` status=fail` : "") +
      (span.late ? " late=true (cpu and heap are the process's over the wait; read the wall)" : ""),
  );
}

/** Time an async boot step. Records once per unique name; re-throws errors. */
export async function bootTime<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return timeAsync(name, fn, false);
}

/**
 * Time an async boot step that may not BEGIN until after boot has wound down.
 *
 * `bootTime` is a pass-through once the profiler stops (30s after
 * gateway-warmup reports ready, or the hard stop), because the same helpers
 * sit on runtime hot paths afterwards and must add nothing. A deliberately
 * delayed boot step -- the fold-heal block waits 10s and then for the fold
 * container, routinely 20-30s behind -- lands on the far side of that line,
 * and then it has no `[boot] start` line, no `[boot] done` line and no span in
 * the JSON report. On tenant-1a2b3c4e 0.3.187 the source-availability sweep ran,
 * marked six rows in the database and left no trace in either place, so a
 * sweep that had silently stopped running read exactly like a healthy one.
 *
 * This wrapper records such a step anyway. It does not restart the sampler,
 * the settle debounce or the summary table: boot is over. Use it only for a
 * step that runs once per process on a delay -- a hot-path helper stays on
 * `bootTime`.
 *
 * READ ITS `cpu` AND `heapΔ` AS THE PROCESS'S, NOT THE STEP'S. Every span's
 * cpu and memory figures are `process.cpuUsage()` and `heapUsed` deltas over
 * its wall window, which attributes a step's own work only while boot runs
 * its steps one at a time. A late step runs detached, alongside everything
 * else the runtime is doing, so a long window of network waiting harvests all
 * of it: `fold-heal:index-report` read as 46.9s of CPU and +285MB of heap on
 * tenant-1a2b3c4e 0.3.188 while its own cost, measured against a fixture serving
 * 200KB bodies, was ~0.2s of CPU and ~6MB (F1). That step has since been
 * removed, but the reading it produced is the worked example: on a late span
 * the honest number is the wall time.
 */
export async function bootTimeLate<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return timeAsync(name, fn, true);
}

/**
 * Open a `bootTimeLate` step now and close it when the returned function is
 * called. Calling it again is a no-op.
 *
 * For late work whose start and end are events rather than one awaited call. A
 * chokidar watch starts walking its tree when `watch()` returns and is done at
 * its `ready` event, and in between it holds the main thread in long slices:
 * on 2026-10-14 a customer tenant's workspace walk blocked the loop for 7 to
 * 14 s at a time after readiness, `/healthz` timed out and the liveness probe
 * killed the gateway, with no log line naming the walk (#64). Open, the step is
 * named on the lag monitor's blocked lines and in the boot CPU profiler's block
 * records, and the clean-shutdown sentinel records it if a stop arrives first.
 *
 * The step is open as soon as this returns: `timeAsync` marks it before its
 * first await. It closes a few microtasks after the call, when that await
 * resumes, not synchronously.
 * The promise it waits on is made here, outside the step's async context, so
 * the work it brackets does not run inside that context and is not recorded as
 * the step's children.
 */
export function bootOpenLateStep(name: string): () => void {
  let close = (): void => {};
  const closed = new Promise<void>((resolve) => {
    close = () => resolve();
  });
  // Nobody awaits this promise, and `closed` never rejects, so a rejection
  // here is the profiler's own bookkeeping failing (`process.memoryUsage()`
  // throws when /proc/self/stat cannot be opened). Unhandled, it would reach
  // the process's rejection handler, which exits: a diagnostic must not take
  // down the watch it is naming.
  timeAsync(name, () => closed, true).catch((err: unknown) => {
    try {
      getState().logger.warn?.(`[boot] late step ${name} was not recorded: ${textFromUnknown(err)}`);
    } catch {
      // The logger is what failed; there is nowhere left to say so.
    }
  });
  return close;
}

async function timeAsync<T>(name: string, fn: () => Promise<T>, late: boolean): Promise<T> {
  const st = getState();
  // After boot winds down the wrappers are pass-throughs -- the same helpers
  // sit on runtime hot paths (e.g. workspace reindex) and must add nothing.
  if (st.stopped) {
    if (!late) {
      return fn();
    }
  } else {
    ensureSampler(st);
  }
  const firstTime = !st.seen.has(name);
  if (firstTime) {
    st.logger.info?.(`[boot] start name=${name} rss=${rssMb()}MB`);
  }
  const parent = currentParent(st, name);
  // Read before the step is marked open: these can throw, and a throw between
  // the mark and the `try` would leave the step open for the rest of the
  // process, named on every later blocked line and stop sentinel.
  const startOffsetMs = nowMs();
  const cpu0 = process.cpuUsage();
  const mem0 = process.memoryUsage();
  markStepOpen(st, name, late);
  let status: "ok" | "fail" = "ok";
  let error: string | undefined;
  try {
    return await stepContext(st).run(name, fn);
  } catch (err) {
    status = "fail";
    error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    markStepClosed(st, name, late);
    const span = buildSpan(name, startOffsetMs, cpu0, mem0, status, error);
    if (parent) {
      span.parent = parent;
    }
    if (late) {
      span.late = true;
    }
    if (firstTime) {
      logDone(st, span);
    }
    commitSpan(st, span);
  }
}

/** Time a synchronous boot step. Records once per unique name; re-throws errors. */
export function bootTimeSync<T>(name: string, fn: () => T): T {
  const st = getState();
  if (st.stopped) {
    return fn();
  }
  ensureSampler(st);
  const firstTime = !st.seen.has(name);
  if (firstTime) {
    st.logger.info?.(`[boot] start name=${name} rss=${rssMb()}MB`);
  }
  const parent = currentParent(st, name);
  markStepOpen(st, name);
  const startOffsetMs = nowMs();
  const cpu0 = process.cpuUsage();
  const mem0 = process.memoryUsage();
  let status: "ok" | "fail" = "ok";
  let error: string | undefined;
  try {
    return stepContext(st).run(name, fn);
  } catch (err) {
    status = "fail";
    error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    markStepClosed(st, name);
    const span = buildSpan(name, startOffsetMs, cpu0, mem0, status, error);
    if (parent) {
      span.parent = parent;
    }
    if (firstTime) {
      logDone(st, span);
    }
    commitSpan(st, span);
  }
}

function buildSpan(
  name: string,
  startOffsetMs: number,
  cpu0: NodeJS.CpuUsage,
  mem0: NodeJS.MemoryUsage,
  status: "ok" | "fail",
  error: string | undefined,
): BootSpan {
  const cpu = process.cpuUsage(cpu0);
  const mem1 = process.memoryUsage();
  return {
    name,
    startOffsetMs,
    wallMs: nowMs() - startOffsetMs,
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    rssDeltaMb: Math.round(((mem1.rss - mem0.rss) / MB) * 10) / 10,
    heapDeltaMb: Math.round(((mem1.heapUsed - mem0.heapUsed) / MB) * 10) / 10,
    rssAfterMb: Math.round((mem1.rss / MB) * 10) / 10,
    status,
    error,
  };
}

/** Feed a pre-measured span (for code that already self-times, e.g. warmup). */
export function bootRecord(span: Partial<BootSpan> & { name: string; wallMs: number }): void {
  const st = getState();
  if (st.stopped) {
    return;
  }
  ensureSampler(st);
  const full: BootSpan = {
    name: span.name,
    startOffsetMs: span.startOffsetMs ?? nowMs() - span.wallMs,
    wallMs: span.wallMs,
    cpuMs: span.cpuMs ?? 0,
    rssDeltaMb: span.rssDeltaMb ?? 0,
    heapDeltaMb: span.heapDeltaMb ?? 0,
    rssAfterMb: span.rssAfterMb ?? rssMb(),
    status: span.status ?? "ok",
    error: span.error,
  };
  const parent = span.parent ?? currentParent(st, span.name);
  if (parent) {
    full.parent = parent;
  }
  if (!st.seen.has(full.name)) {
    logDone(st, full);
  }
  commitSpan(st, full);
}

// ---------------------------------------------------------------------------
// Bounded-concurrency boot scheduler
// ---------------------------------------------------------------------------
// Runtime boot (player-one-boot.ts) + register() fire ~12 heavy async tasks at once. Unbounded,
// they saturate the event loop and inflate every wall time 3-5x (the #89 live
// trace shows nearly every task starting at ~+98s and running 38-95s under
// mutual contention). Routing the heavy ones through the shared request-gate
// semaphore caps how many run concurrently, keeping the loop responsive and
// the peak RSS lower.
//
// Concurrency: PLAYER_ONE_BOOT_CONCURRENCY overrides; 0 disables the bound (restores
// the old fire-everything-at-once behaviour). Default 2: a mai sweep showed
// boot peak RSS plateaus at concurrency 2 (cutting ~560MB of boot-task
// stacking vs cpus-1, with no further gain at 1). The boot tasks are mostly
// IO/compile-bound, so 2 in flight balances de-contention against wall time.

/**
 * Run a heavy boot task through the shared concurrency limiter, timed like
 * bootTime. The recorded wall is execution time after acquiring a slot (queue
 * wait is excluded, but the later startOffsetMs reflects when it actually ran).
 * After boot winds down this is a pass-through, same as the timing wrappers.
 */
export async function bootRun<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const st = getState();
  if (st.stopped) {
    return fn();
  }
  const gate = getGate("boot-tasks", gateWidthFromEnv("PLAYER_ONE_BOOT_CONCURRENCY", 2));
  return gate.run({}, () => bootTime(name, fn));
}

function scheduleEmit(st: ProfilerState): void {
  if (st.stopped) {
    return;
  }
  if (st.settleTimer) {
    clearTimeout(st.settleTimer);
  }
  const t = setTimeout(() => emitReport("settle"), SETTLE_DEBOUNCE_MS);
  t.unref?.();
  st.settleTimer = t;
}

/** Force an immediate emit (e.g. gateway-warmup ready transition). */
export function bootEmitNow(reason: string): void {
  emitReport(reason);
}

function emitReport(reason: string): void {
  const st = getState();
  if (st.spans.length === 0) {
    return;
  }

  writeJsonReport(st, reason);

  // Cap full-table prints so a long boot with trickling background spans
  // doesn't spam journald; the JSON is always rewritten with the latest data.
  if (st.tablePrints >= MAX_TABLE_PRINTS) {
    st.logger.info?.(`[boot] report updated (${st.spans.length} spans, reason=${reason}) -> ${reportPath}`);
  } else {
    st.tablePrints++;
    logSummary(st, reason);
  }

  // Don't wind down immediately on "ready": keep the sampler alive for a grace
  // window so late background spans (the t+15s search-doc build) still land.
  if (reason === "ready" && !st.readyGraceTimer && !st.stopped) {
    const t = setTimeout(() => stopProfiler(st, "ready-grace"), READY_GRACE_MS);
    t.unref?.();
    st.readyGraceTimer = t;
  }
  if (reason === "hard-stop") {
    stopProfiler(st, "hard-stop");
  }
}

/** Final wind-down: write the last report and stop the sampler/timers so the
 *  profiler doesn't tick for the life of a long-lived runtime process. */
function stopProfiler(st: ProfilerState, why: string): void {
  if (st.stopped) {
    return;
  }
  st.stopped = true;
  writeJsonReport(st, why);
  if (st.sampler) {
    clearInterval(st.sampler);
  }
  if (st.hardTimer) {
    clearTimeout(st.hardTimer);
  }
  if (st.settleTimer) {
    clearTimeout(st.settleTimer);
  }
  if (st.readyGraceTimer) {
    clearTimeout(st.readyGraceTimer);
  }
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}
function padL(s: string, n: number): string {
  return s.length >= n ? s : " ".repeat(n - s.length) + s;
}

/**
 * The spans whose wall windows overlap another span's.
 *
 * `cpuMs` and `rssDeltaMb` are `process.cpuUsage()` and RSS deltas taken over a
 * span's own wall window, which attributes a step's cost to that step only
 * while boot runs its steps ONE AT A TIME. `bootTimeLate` already carries that
 * caveat in its docstring; what the 0.3.201 shakedown showed is that ordinary
 * `bootTime` spans overlap too. Its boot ran 33 spans from offsets +20081 to
 * +35848 with `lastEnd=+48838` and `cpuTotal=85434ms` -- more CPU than the
 * window has, because overlapping process-wide deltas are being summed -- and
 * the summary table invited the reading that `model-routing-check` spent
 * 31,950 ms of CPU and 318 MB of RSS, when what it actually does on a converged
 * instance is walk the config, find no edits and skip the write, most of its
 * 27,799 ms wall spent queued on the shared config lock behind the other boot
 * writers.
 *
 * So the table says which rows overlapped, and that on those rows the wall is
 * the only number that belongs to the step.
 */
function overlappingSpanNames(spans: readonly BootSpan[]): Set<string> {
  // A child runs inside its parent by definition, and a parent's deltas are
  // meant to include its children's: that pair is nesting, not the overlap
  // this flags. Any other pair that shares wall time is.
  const parentOf = new Map(spans.map((span) => [span.name, span.parent]));
  const isAncestor = (candidate: string, span: BootSpan): boolean => {
    const seen = new Set<string>();
    for (let up = span.parent; up !== undefined && !seen.has(up); up = parentOf.get(up)) {
      if (up === candidate) {
        return true;
      }
      seen.add(up);
    }
    return false;
  };
  const overlapping = new Set<string>();
  const ordered = [...spans].toSorted((a, b) => a.startOffsetMs - b.startOffsetMs);
  for (const [i, earlier] of ordered.entries()) {
    const end = earlier.startOffsetMs + earlier.wallMs;
    // Sorted by start: once one starts at or after this one's end, all the rest do.
    for (const later of ordered.slice(i + 1)) {
      if (later.startOffsetMs >= end) {
        break;
      }
      if (isAncestor(earlier.name, later) || isAncestor(later.name, earlier)) {
        continue;
      }
      overlapping.add(earlier.name);
      overlapping.add(later.name);
    }
  }
  return overlapping;
}

/**
 * The boot's fixed phases: each runs from the end of the one before to its
 * closing mark. See the module comment for what each one holds. Changing this
 * list changes what every boot's summary compares against, so a phase is added
 * or renamed only with a reason written here.
 */
export const BOOT_PHASES = [
  { name: "node", end: "entry" },
  { name: "modules", end: "cli-entry" },
  { name: "core", end: "before-plugins" },
  { name: "plugins", end: "after-plugins" },
  { name: "listen", end: "before-sidecars" },
  { name: "warm-up", end: "catalogue-loaded" },
  { name: "boot-steps", end: "ready" },
] as const;

export type BootPhase = {
  name: (typeof BOOT_PHASES)[number]["name"];
  /** The phase's wall time; null when its closing mark was not recorded. */
  ms: number | null;
  /** ms since process start at which it began: the end of the phase before. */
  startMs: number;
  /** ms since process start at which it ended; null as `ms`. */
  endMs: number | null;
};

/**
 * Cut the boot into its phases from the core marks (first occurrence of each).
 * A mark recorded earlier than the phase before it ended (the catalogue loaded
 * before the listeners were up) makes that phase 0 ms, never negative, so the
 * phases stay in order and add up to the last mark there is.
 */
export function bootPhases(marks: readonly CoreBootMarkRecord[]): BootPhase[] {
  const first = new Map<string, number>();
  for (const mark of marks) {
    if (!first.has(mark.phase)) {
      first.set(mark.phase, mark.ms);
    }
  }
  let boundary = 0;
  return BOOT_PHASES.map(({ name, end }) => {
    const at = first.get(end);
    const startMs = boundary;
    if (at === undefined) {
      return { name, ms: null, startMs, endMs: null };
    }
    boundary = Math.max(boundary, at);
    return { name, ms: boundary - startMs, startMs, endMs: boundary };
  });
}

/** The phases line: `name=ms` in order, `-` for a phase not reached, and `ready`. */
export function formatBootPhases(phases: readonly BootPhase[]): string {
  const ready = phases.find((phase) => phase.name === "boot-steps")?.endMs ?? null;
  const parts = phases.map((phase) => `${phase.name}=${phase.ms ?? "-"}`);
  return `[boot] phases (critical path, ms, in order; they add up to ready): ${parts.join(" ")} ready=${ready ?? "-"}`;
}

/**
 * The top-level steps that kept `boot-steps` open, by how much of the phase
 * each spanned, largest first. Readiness waits for every step to close, so
 * these are what the phase's time is made of. Children are left out: their
 * time is their parent's. Null when the phase has not ended or held nothing.
 */
export function formatBootStepsHeldBy(phases: readonly BootPhase[], spans: readonly BootSpan[]): string | null {
  const phase = phases.find((p) => p.name === "boot-steps");
  if (!phase || phase.endMs === null || !phase.ms) {
    return null;
  }
  const { startMs, endMs } = phase;
  const names = new Set(spans.map((span) => span.name));
  const held = spans
    .filter((span) => !span.late && !(span.parent && names.has(span.parent)))
    .map((span) => ({
      name: span.name,
      insideMs: Math.min(span.startOffsetMs + span.wallMs, endMs) - Math.max(span.startOffsetMs, startMs),
    }))
    .filter((entry) => entry.insideMs > 0)
    .toSorted((a, b) => b.insideMs - a.insideMs)
    .slice(0, 3);
  if (held.length === 0) {
    return null;
  }
  return (
    "[boot] boot-steps held by (top-level steps, ms inside the phase): " +
    held.map((entry) => `${entry.name} ${entry.insideMs}`).join(", ")
  );
}

function logSummary(st: ProfilerState, reason: string): void {
  const totalCpu = st.spans.reduce((a, s) => a + s.cpuMs, 0);
  const lastEnd = Math.max(...st.spans.map((s) => s.startOffsetMs + s.wallMs));

  // heapUsed/external at the summary point (this fires again "when gateway-warmup
  // reports ready") is the discriminator for a peakRss regression: if peakRss
  // stepped up but heapUsed/external did NOT, the extra RSS is reserved pages
  // (V8 freed-but-retained heap and/or glibc-arena native), not live data. The
  // +100MB 0.3.10->0.3.11 step had no matching retained heap (adversarially
  // verified), so this is the line that proves where it actually lives.
  const memNow = process.memoryUsage();
  const heapNowMb = Math.round((memNow.heapUsed / MB) * 10) / 10;
  const extNowMb = Math.round((memNow.external / MB) * 10) / 10;
  const pluginWindowCpu = formatPluginWindowCpu(st);
  const lines: string[] = [];
  lines.push(
    `[boot] ===== boot timing summary (reason=${reason}) ===== ` +
      `core-before-plugin=${st.anchorOffsetMs}ms spans=${st.spans.length} ` +
      `peakRss=${st.peakRssMb}MB nowRss=${rssMb()}MB heapUsed=${heapNowMb}MB external=${extNowMb}MB ` +
      `cpuTotal=${totalCpu}ms lastEnd=+${lastEnd}ms` +
      (pluginWindowCpu ? ` ${pluginWindowCpu}` : ""),
  );

  // The critical path: the fixed phases, cut from the core marks, which are
  // recorded on every boot (infra/core-boot-marks.ts). Then every mark on one
  // line, the pre-plugin window included, which no span covers.
  const marks = coreBootMarks();
  const phases = bootPhases(marks);
  lines.push(formatBootPhases(phases));
  const heldBy = formatBootStepsHeldBy(phases, st.spans);
  if (heldBy) {
    lines.push(heldBy);
  }
  if (marks.length > 0) {
    lines.push(formatCoreBootMarks(marks));
  }

  const overlapping = overlappingSpanNames(st.spans);
  if (overlapping.size > 0) {
    lines.push(
      `[boot] NOTE ${overlapping.size} of ${st.spans.length} spans overlapped in time (marked ~). ` +
        "cpu and rssΔ are PROCESS-WIDE deltas over each span's wall window, so on an overlapping row they " +
        "include work that was not that step's, and cpuTotal above double-counts. Wall is the only per-span number.",
    );
  }

  const header = `  ${pad("name", 34)} ${padL("start", 8)} ${padL("wall", 8)} ${padL("cpu", 7)} ${padL("rssΔ", 8)} ${padL("rss", 8)}`;

  // Primary view: by wall time, as a tree.
  lines.push("[boot] -- by wall time -- (a step's children are indented under it)");
  lines.push(header);
  for (const { span, depth } of spanTree(st.spans)) {
    lines.push(rowFor(span, overlapping, depth));
  }

  // #89 view: by RSS delta.
  lines.push("[boot] -- by RSS delta (memory) --");
  for (const s of [...st.spans].toSorted((a, b) => b.rssDeltaMb - a.rssDeltaMb)) {
    lines.push(rowFor(s, overlapping));
  }

  // CPU view.
  lines.push("[boot] -- by CPU time --");
  for (const s of [...st.spans].toSorted((a, b) => b.cpuMs - a.cpuMs)) {
    lines.push(rowFor(s, overlapping));
  }

  // ONE log call for the whole summary, not one per row. The summary is a
  // header, a note and three sorted copies of every span -- about 150 rows by
  // the time the boot settles, printed at ready and again on each settle -- and
  // every call pays the logger's full per-line cost (the file transport's
  // append, the console write, the formatting) in one synchronous loop. On a
  // 1-CPU runner capped at a fifth of a core, the ready summary alone was a
  // 1.0-1.1 s event-loop block just after the gateway started answering, named
  // by the boot CPU profiler as `info` in a burst (#824). Same text, one record.
  st.logger.info?.(lines.join("\n"));
}

/**
 * The spans as a tree for the by-wall view: top-level spans by wall, largest
 * first, each followed by its children by start, depth-first. A span whose
 * parent was never recorded (still open, or opened before the profiler)
 * stands at the top level.
 */
function spanTree(spans: readonly BootSpan[]): Array<{ span: BootSpan; depth: number }> {
  const names = new Set(spans.map((span) => span.name));
  const children = new Map<string, BootSpan[]>();
  const roots: BootSpan[] = [];
  for (const span of spans) {
    if (span.parent && span.parent !== span.name && names.has(span.parent)) {
      const siblings = children.get(span.parent) ?? [];
      siblings.push(span);
      children.set(span.parent, siblings);
    } else {
      roots.push(span);
    }
  }
  const out: Array<{ span: BootSpan; depth: number }> = [];
  const visited = new Set<string>();
  const visit = (span: BootSpan, depth: number): void => {
    if (visited.has(span.name)) {
      return;
    }
    visited.add(span.name);
    out.push({ span, depth });
    for (const child of (children.get(span.name) ?? []).toSorted((a, b) => a.startOffsetMs - b.startOffsetMs)) {
      visit(child, depth + 1);
    }
  };
  for (const root of roots.toSorted((a, b) => b.wallMs - a.wallMs)) {
    visit(root, 0);
  }
  // Anything a parent cycle kept out of the walk still gets its row.
  for (const span of spans) {
    if (!visited.has(span.name)) {
      visit(span, 0);
    }
  }
  return out;
}

function rowFor(s: BootSpan, overlapping: ReadonlySet<string>, depth = 0): string {
  const sign = s.rssDeltaMb >= 0 ? "+" : "";
  // `~` first, so a failing overlapped span still reads as FAIL at the end.
  const flag = `${overlapping.has(s.name) ? " ~" : ""}${s.status === "fail" ? " FAIL" : ""}`;
  return (
    `  ${pad(`${"  ".repeat(depth)}${s.name}`, 34)} ${padL(`+${s.startOffsetMs}`, 8)} ${padL(`${s.wallMs}ms`, 8)} ` +
    `${padL(`${s.cpuMs}ms`, 7)} ${padL(`${sign}${s.rssDeltaMb}MB`, 8)} ${padL(`${s.rssAfterMb}MB`, 8)}${flag}`
  );
}

function writeJsonReport(st: ProfilerState, reason: string): void {
  const report = {
    generatedAtUptimeMs: nowMs(),
    reason,
    coreBeforePluginMs: st.anchorOffsetMs,
    peakRssMb: st.peakRssMb,
    nowRssMb: rssMb(),
    cpuTotalMs: st.spans.reduce((a, s) => a + s.cpuMs, 0),
    spanCount: st.spans.length,
    coreMarks: coreBootMarks(),
    phases: bootPhases(coreBootMarks()),
    spans: st.spans,
    rssTimeline: st.samples,
  };
  try {
    // Single fixed path, truncated + overwritten every boot. No archive.
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  } catch (err) {
    st.logger.warn?.(`[boot] failed to write ${reportPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
