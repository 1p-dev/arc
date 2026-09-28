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
 *   - a sorted summary table once boot settles (debounced), and again when
 *     gateway-warmup reports ready.
 *   - the full dataset as JSON at a single fixed path (overwritten every boot,
 *     never timestamped -- no archive accumulates).
 *
 * State lives on globalThis: the plugin modules that still call in are
 * evaluated several times per process (hook ctx vs runtime ctx vs each agent
 * ctx), so the profiler must be a process singleton -- the same pattern the
 * plugin's boot-era `__*` guards used (the boot sequence is runtime-owned
 * now, `src/gateway/easy-boot.ts`).
 * Each unique span name is recorded only the FIRST time it completes, so the
 * report stays a clean cold-boot picture despite register() firing ~6 times.
 *
 * No runtime-context dependency (node builtins plus the dependency-free
 * request-gate sibling) so context-less modules -- skills sync, events, search
 * documents -- can call it. All static imports (no static/dynamic mix).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { textFromUnknown } from "../shared/unknown-text.js";
import { coreBootMarks, formatCoreBootMarks } from "./core-boot-marks.js";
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
let reportPath = nodePath.join(os.tmpdir(), "easy-boot-timing.json");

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
 * Where a peak heap snapshot lands. Resolved through os.tmpdir() like the JSON
 * report above rather than written as a literal: instances lay out their
 * filesystems differently, and a path that exists on one host proves nothing
 * about another.
 */
export function heapSnapshotPath(rssMb: number): string {
  return nodePath.join(os.tmpdir(), `heap-peak-${Math.round(rssMb)}MB.heapsnapshot`);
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
   * Set on a span recorded after the boot profiler wound down (`bootTimeLate`).
   * Such a span runs beside everything else the runtime does, so its cpuMs and
   * heap deltas are the process's over the wait, not the step's own; read the
   * wall only.
   */
  late?: true;
};

type RssSample = { tOffsetMs: number; rssMb: number };

type ProfilerState = {
  /** process.uptime()*1000 at first profiler load = time spent in Easy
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
// launch flag is needed. Escape hatch: EASY_BOOT_GC=off.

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

// Opt-in (EASY_BOOT_GC=on) -- OFF by default. Measured ineffective for the #89
// boot spike: a forced gc() frees the transient boot GARBAGE (heapUsed dropped
// 2212->398MB in one call) but V8 keeps the freed pages reserved, so RSS barely
// moves (~80MB). Kept as a diagnostic (it logs heapUsed vs rss so you can see the
// garbage-vs-reservation split), not a fix. Throttled + capped + sampler-only, so
// runtime is never touched even when enabled.
function samplerGC(st: ProfilerState, rssNow: number): void {
  if (process.env.EASY_BOOT_GC !== "on") {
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
  let st = g.__easyBootProfiler as ProfilerState | undefined;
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
    g.__easyBootProfiler = st;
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

/** ms spent in Easy core before our plugin first loaded. */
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
 * loaded, and on ai.host.example.com at 0.3.258 that was 27 s before the boot's own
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
    // #89 spike attribution: when EASY_BOOT_HEAPSNAPSHOT=1, write ONE heap
    // snapshot the moment RSS crosses 1.5GB -- i.e. at the transient boot peak
    // (steady state is well under this, so it only fires during a real spike).
    if (!st.heapSnapDone && r > 1500 && process.env.EASY_BOOT_HEAPSNAPSHOT === "1") {
      st.heapSnapDone = true;
      void (async () => {
        try {
          const v8 = await import("node:v8");
          const p = heapSnapshotPath(r);
          v8.writeHeapSnapshot(p);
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
 * the JSON report. On ai.host.example.com 0.3.187 the source-availability sweep ran,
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
 * ai.host.example.com 0.3.188 while its own cost, measured against a fixture serving
 * 200KB bodies, was ~0.2s of CPU and ~6MB (F1). That step has since been
 * removed, but the reading it produced is the worked example: on a late span
 * the honest number is the wall time.
 */
export async function bootTimeLate<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return timeAsync(name, fn, true);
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
  markStepOpen(st, name, late);
  const startOffsetMs = nowMs();
  const cpu0 = process.cpuUsage();
  const mem0 = process.memoryUsage();
  let status: "ok" | "fail" = "ok";
  let error: string | undefined;
  try {
    return await fn();
  } catch (err) {
    status = "fail";
    error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    markStepClosed(st, name, late);
    const span = buildSpan(name, startOffsetMs, cpu0, mem0, status, error);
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
  markStepOpen(st, name);
  const startOffsetMs = nowMs();
  const cpu0 = process.cpuUsage();
  const mem0 = process.memoryUsage();
  let status: "ok" | "fail" = "ok";
  let error: string | undefined;
  try {
    return fn();
  } catch (err) {
    status = "fail";
    error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    markStepClosed(st, name);
    const span = buildSpan(name, startOffsetMs, cpu0, mem0, status, error);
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
  if (!st.seen.has(full.name)) {
    logDone(st, full);
  }
  commitSpan(st, full);
}

// ---------------------------------------------------------------------------
// Bounded-concurrency boot scheduler
// ---------------------------------------------------------------------------
// Runtime boot (easy-boot.ts) + register() fire ~12 heavy async tasks at once. Unbounded,
// they saturate the event loop and inflate every wall time 3-5x (the #89 live
// trace shows nearly every task starting at ~+98s and running 38-95s under
// mutual contention). Routing the heavy ones through the shared request-gate
// semaphore caps how many run concurrently, keeping the loop responsive and
// the peak RSS lower.
//
// Concurrency: EASY_BOOT_CONCURRENCY overrides; 0 disables the bound (restores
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
  const gate = getGate("boot-tasks", gateWidthFromEnv("EASY_BOOT_CONCURRENCY", 2));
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
  const overlapping = new Set<string>();
  const ordered = [...spans].toSorted((a, b) => a.startOffsetMs - b.startOffsetMs);
  // Sorted by start, so a span overlaps something iff it starts before the
  // furthest end seen so far; that earlier span overlaps it in turn.
  let furthestEnd = -1;
  let furthestName: string | undefined;
  for (const span of ordered) {
    if (span.startOffsetMs < furthestEnd) {
      overlapping.add(span.name);
      if (furthestName) {
        overlapping.add(furthestName);
      }
    }
    const end = span.startOffsetMs + span.wallMs;
    if (end > furthestEnd) {
      furthestEnd = end;
      furthestName = span.name;
    }
  }
  return overlapping;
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

  // The pre-plugin window, which no span covers: the `[core-boot]` marks,
  // recorded on every boot and printed here as one line (infra/core-boot-marks.ts).
  const marks = coreBootMarks();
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

  // Primary view: by wall time.
  lines.push("[boot] -- by wall time --");
  lines.push(header);
  for (const s of [...st.spans].toSorted((a, b) => b.wallMs - a.wallMs)) {
    lines.push(rowFor(s, overlapping));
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

function rowFor(s: BootSpan, overlapping: ReadonlySet<string>): string {
  const sign = s.rssDeltaMb >= 0 ? "+" : "";
  // `~` first, so a failing overlapped span still reads as FAIL at the end.
  const flag = `${overlapping.has(s.name) ? " ~" : ""}${s.status === "fail" ? " FAIL" : ""}`;
  return (
    `  ${pad(s.name, 34)} ${padL(`+${s.startOffsetMs}`, 8)} ${padL(`${s.wallMs}ms`, 8)} ` +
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
