/**
 * One CPU profile capture at a time, owned by the caller that started it, ended by
 * the server if nobody ends it, and written only where the operator alone can read it.
 *
 * Two callers share the slot: the operator's `debug.profile.start` / `.stop`
 * (`gateway/server-methods/debug.ts`) and the steady-state block profiler
 * (`infra/steady-block-profiler.ts`). The slot used to be an anonymous global
 * with the profile written to `/tmp` under the gateway's umask (T-e8fd9d525ea9,
 * 1 Dec 2026), which let any local user read a profile that can carry prompt
 * text in its strings, and let any stop end anyone's capture. So:
 *
 *   - **Capture id.** `start` returns an id; `stop` ends that capture only.
 *   - **Server-side limit.** Every capture carries a maximum duration (at most
 *     `CPU_PROFILE_MAX_DURATION_MS`). A timer ends it at that point whether or
 *     not anyone calls `stop`, so a lost client cannot leave it running.
 *   - **Private from the first byte.** The profile is written under
 *     `<stateDir>/diagnostics/cpu-profiles`, a `0700` directory that is never a
 *     symlink, with `open(path, "wx", 0o600)`: created private (a umask only
 *     ever removes bits), refusing a file that already exists, and removed again
 *     if the write fails part-way.
 *   - **Never stacks.** A start while any capture runs (this slot, or the boot
 *     window's own profiler) is refused.
 *
 * The inspector session is in-process (`inspector.Session#connect`): no port,
 * and never a signal (SIGUSR1 is an in-process reload on this runtime).
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import * as inspector from "node:inspector";
import path from "node:path";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import type { CpuProfile } from "./boot-cpu-profiler.js";
import { isBootCpuProfilerRunning } from "./boot-cpu-profiler.js";
import { resolveDiagnosticsDir } from "./heap-snapshot-paths.js";

/** Subdirectory under `<stateDir>/diagnostics` holding CPU profiles and block reports. */
export const CPU_PROFILES_DIRNAME = "cpu-profiles";

/** The longest any capture may run before the server ends it. */
export const CPU_PROFILE_MAX_DURATION_MS = 120_000;

/** What a caller that names no duration gets. */
export const CPU_PROFILE_DEFAULT_DURATION_MS = 30_000;

/** How many files the private directory keeps; the oldest go first. */
export const CPU_PROFILE_KEEP_FILES = 6;

export type CpuProfileOwner = "operator" | "steady-block";

type RunningCapture = {
  id: string;
  owner: CpuProfileOwner;
  session: inspector.Session;
  startedAtMs: number;
  maxDurationMs: number;
  timer: ReturnType<typeof setTimeout>;
  /** What to do with the profile when it ends: write it, or hand it to the caller's reader. */
  onEnd: (ended: EndedCapture) => void;
};

export type EndedCapture = {
  id: string;
  owner: CpuProfileOwner;
  reason: "stopped" | "time-limit";
  elapsedMs: number;
  /** The profile, or null when the inspector gave none back. */
  profile: CpuProfile | null;
  stoppedAtMs: number;
};

export type FinishedCapture = {
  id: string;
  reason: EndedCapture["reason"];
  elapsedMs: number;
  /** The private file, when one was written. */
  path?: string;
  error?: string;
};

type CaptureState = {
  running: RunningCapture | null;
  /** The last few captures the server ended on its own, so a late `stop` can say what became of its capture. */
  finished: FinishedCapture[];
  /** Tests only: the diagnostics root, in place of the state dir's. */
  dirOverride: string | null;
};

const state = resolveGlobalSingleton<CaptureState>(
  Symbol.for("player-one.infra.cpu-profile-capture"),
  (): CaptureState => ({ running: null, finished: [], dirOverride: null }),
);

// ---------------------------------------------------------------------------
// The private sink
// ---------------------------------------------------------------------------

/** `<stateDir>/diagnostics/cpu-profiles`, or the test override. */
export function resolveCpuProfilesDir(): string {
  return state.dirOverride ?? path.join(resolveDiagnosticsDir(), CPU_PROFILES_DIRNAME);
}

/** Tests only: where the private files go. `null` restores the state dir. */
export function setCpuProfilesDirForTests(dir: string | null): void {
  state.dirOverride = dir;
}

function ensurePrivateDir(dir: string): void {
  for (const level of [path.dirname(dir), dir]) {
    try {
      const stat = fs.lstatSync(level);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`refusing a diagnostics path that is not a real directory: ${level}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      fs.mkdirSync(level, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== "win32") {
      fs.chmodSync(level, 0o700);
    }
  }
}

/** The per-capture file names, which retention rotates. */
const ROTATING_PREFIXES = ["cpu-profile-", "steady-blocks-"] as const;

/** A temporary file older than this was left by a crash mid-write; prune removes it. */
const STALE_TEMPORARY_MS = 10 * 60_000;

function pruneOldest(dir: string, keep: number): void {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(".") && name.endsWith(".tmp")) {
        const at = fs.lstatSync(path.join(dir, name)).mtimeMs;
        if (now - at > STALE_TEMPORARY_MS) {
          fs.rmSync(path.join(dir, name), { force: true });
        }
      }
    }
  } catch {
    // best effort, as below
  }
  try {
    const files = fs
      .readdirSync(dir)
      // Only the per-capture files rotate; a fixed-name file (the steady profiler's block context) is replaced in
      // place and never counts against the reports it would otherwise evict.
      .filter((name) => ROTATING_PREFIXES.some((prefix) => name.startsWith(prefix)))
      .map((name) => ({ name, at: fs.lstatSync(path.join(dir, name)).mtimeMs }))
      .toSorted((a, b) => b.at - a.at);
    for (const file of files.slice(keep)) {
      fs.rmSync(path.join(dir, file.name), { force: true });
    }
  } catch {
    // Retention is best effort; the cap is re-applied on the next write.
  }
}

/**
 * Write one file into the private directory, created `0600` from its first byte.
 * Refuses a name that exists (so never through a planted symlink), and removes a
 * partial file when the write fails. Returns the path.
 */
export function writePrivateDiagnosticFile(basename: string, content: string): string {
  if (basename !== path.basename(basename) || basename.startsWith(".")) {
    throw new Error(`not a plain file name: ${basename}`);
  }
  const dir = resolveCpuProfilesDir();
  ensurePrivateDir(dir);
  const target = path.join(dir, basename);
  const fd = fs.openSync(target, "wx", 0o600);
  try {
    fs.writeSync(fd, content);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(target, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  pruneOldest(dir, CPU_PROFILE_KEEP_FILES);
  return target;
}

/**
 * Replace one fixed-name file in the private directory, private from its first
 * byte: written to a fresh `0600` temporary file (`wx`), then renamed over the
 * target. A rename replaces whatever sits at the target, a planted symlink
 * included, and never writes through it. Returns the path.
 */
export function replacePrivateDiagnosticFile(basename: string, content: string): string {
  if (basename !== path.basename(basename) || basename.startsWith(".")) {
    throw new Error(`not a plain file name: ${basename}`);
  }
  const dir = resolveCpuProfilesDir();
  ensurePrivateDir(dir);
  const target = path.join(dir, basename);
  const temporary = path.join(dir, `.${basename}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeSync(fd, content);
    fs.closeSync(fd);
    fs.renameSync(temporary, target);
    pruneOldest(dir, CPU_PROFILE_KEEP_FILES);
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return target;
}

// ---------------------------------------------------------------------------
// The slot
// ---------------------------------------------------------------------------

function post(session: inspector.Session, method: string, params?: Record<string, unknown>): void {
  session.post(method as never, params as never);
}

/** The Profiler domain answers inline on this thread; see `boot-cpu-profiler.ts` `stopProfileSync`. */
function stopProfile(session: inspector.Session): CpuProfile | null {
  let captured: CpuProfile | null = null;
  session.post("Profiler.stop", ((error: Error | null, result: { profile: CpuProfile }) => {
    if (!error) {
      captured = result?.profile ?? null;
    }
  }) as never);
  return captured;
}

/** Whether any capture is running: this slot's, or the boot window's own profiler. */
export function isCpuProfileCaptureRunning(): boolean {
  return state.running !== null || isBootCpuProfilerRunning();
}

export type StartCaptureResult =
  | { ok: true; id: string; maxDurationMs: number; endsAtMs: number }
  | { ok: false; code: "profile_already_running" | "profiler_unavailable"; message: string };

/**
 * Start a capture. Refused while any capture runs. `maxDurationMs` is clamped to
 * `(0, CPU_PROFILE_MAX_DURATION_MS]`; the server ends the capture at that point.
 */
export function startCpuProfileCapture(params: {
  owner: CpuProfileOwner;
  maxDurationMs?: number;
  samplingIntervalUs?: number;
  onEnd: (ended: EndedCapture) => void;
  now?: () => number;
}): StartCaptureResult {
  if (isCpuProfileCaptureRunning()) {
    const running = state.running;
    return {
      ok: false,
      code: "profile_already_running",
      message: running
        ? `A CPU profile is already running (started ${Date.now() - running.startedAtMs} ms ago, ends on its own within ${running.maxDurationMs} ms).`
        : "The boot window's CPU profiler is running; try again once the boot has settled.",
    };
  }
  const requested = params.maxDurationMs ?? CPU_PROFILE_DEFAULT_DURATION_MS;
  const maxDurationMs = Math.min(
    CPU_PROFILE_MAX_DURATION_MS,
    Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : CPU_PROFILE_DEFAULT_DURATION_MS,
  );
  let session: inspector.Session | null = null;
  try {
    session = new inspector.Session();
    session.connect();
    post(session, "Profiler.enable");
    if (params.samplingIntervalUs) {
      post(session, "Profiler.setSamplingInterval", { interval: params.samplingIntervalUs });
    }
    post(session, "Profiler.start");
  } catch (error) {
    try {
      session?.disconnect();
    } catch {
      // already closed
    }
    return { ok: false, code: "profiler_unavailable", message: textFromUnknown(error) };
  }
  const id = randomUUID();
  const startedAtMs = (params.now ?? Date.now)();
  const timer = setTimeout(() => endCapture(id, "time-limit"), maxDurationMs);
  timer.unref?.();
  state.running = { id, owner: params.owner, session, startedAtMs, maxDurationMs, timer, onEnd: params.onEnd };
  return { ok: true, id, maxDurationMs, endsAtMs: startedAtMs + maxDurationMs };
}

/**
 * End the running capture if it is `id`'s. Disposal always happens -- the
 * session is disconnected and the slot cleared even when the inspector or the
 * caller's `onEnd` throws -- so a failure here can never leave a capture running.
 */
function endCapture(id: string, reason: EndedCapture["reason"]): EndedCapture | null {
  const running = state.running;
  if (!running || running.id !== id) {
    return null;
  }
  state.running = null;
  clearTimeout(running.timer);
  const stoppedAtMs = Date.now();
  let profile: CpuProfile | null = null;
  try {
    profile = stopProfile(running.session);
  } catch {
    profile = null;
  }
  try {
    post(running.session, "Profiler.disable");
  } catch {
    // the session may already be gone
  }
  try {
    running.session.disconnect();
  } catch {
    // already closed
  }
  const ended: EndedCapture = {
    id,
    owner: running.owner,
    reason,
    elapsedMs: stoppedAtMs - running.startedAtMs,
    profile,
    stoppedAtMs,
  };
  try {
    running.onEnd(ended);
  } catch {
    // The reader is best effort; the capture is over either way.
  }
  return ended;
}

export type StopCaptureResult =
  | { ok: true; capture: FinishedCapture }
  | { ok: false; code: "no_such_capture"; message: string };

/**
 * Stop capture `id`, and only that one. A capture the server already ended on
 * its own answers with what became of it, so a late or repeated stop is safe.
 */
export function stopCpuProfileCapture(id: string): StopCaptureResult {
  const ended = endCapture(id, "stopped");
  if (ended) {
    const finished = state.finished.find((entry) => entry.id === id);
    return { ok: true, capture: finished ?? { id, reason: ended.reason, elapsedMs: ended.elapsedMs } };
  }
  const earlier = state.finished.find((entry) => entry.id === id);
  if (earlier) {
    return { ok: true, capture: earlier };
  }
  return {
    ok: false,
    code: "no_such_capture",
    message: "No running CPU profile with that capture id.",
  };
}

/** Record how a capture finished, for a later `stop` of the same id. Keeps the last few only. */
export function recordFinishedCapture(entry: FinishedCapture): void {
  state.finished = [entry, ...state.finished.filter((e) => e.id !== entry.id)].slice(0, 8);
}

/** The running capture's id and owner, or null. Never the session. */
export function runningCpuProfileCapture(): { id: string; owner: CpuProfileOwner; startedAtMs: number } | null {
  const running = state.running;
  return running ? { id: running.id, owner: running.owner, startedAtMs: running.startedAtMs } : null;
}

/** Tests only: end whatever runs, forget the history and the override. */
export function resetCpuProfileCaptureForTests(): void {
  const running = state.running;
  if (running) {
    endCapture(running.id, "stopped");
  }
  state.finished = [];
  state.dirOverride = null;
}
