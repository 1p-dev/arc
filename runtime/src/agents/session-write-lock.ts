import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getProcessStartTime, isPidAlive } from "../shared/pid-alive.js";
import { resolveProcessScopedMap } from "../shared/process-scoped-map.js";

type LockFilePayload = {
  pid?: number;
  createdAt?: string;
  /** Process start time in clock ticks (from /proc/pid/stat field 22). */
  starttime?: number;
};

function isValidLockNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

type HeldLock = {
  count: number;
  handle: fs.FileHandle;
  lockPath: string;
  acquiredAt: number;
  maxHoldMs: number;
  releasePromise?: Promise<void>;
};

export type SessionLockInspection = {
  lockPath: string;
  pid: number | null;
  pidAlive: boolean;
  createdAt: string | null;
  ageMs: number | null;
  stale: boolean;
  staleReasons: string[];
  removed: boolean;
};

const CLEANUP_SIGNALS = ["SIGINT", "SIGTERM", "SIGQUIT", "SIGABRT"] as const;
type CleanupSignal = (typeof CLEANUP_SIGNALS)[number];
const CLEANUP_STATE_KEY = Symbol.for("player-one.sessionWriteLockCleanupState");
const HELD_LOCKS_KEY = Symbol.for("player-one.sessionWriteLockHeldLocks");
const CREATING_LOCKS_KEY = Symbol.for("player-one.sessionWriteLockCreatingLocks");
const WATCHDOG_STATE_KEY = Symbol.for("player-one.sessionWriteLockWatchdogState");

const DEFAULT_STALE_MS = 30 * 60 * 1000;
const DEFAULT_MAX_HOLD_MS = 5 * 60 * 1000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;
const DEFAULT_TIMEOUT_GRACE_MS = 2 * 60 * 1000;
const MAX_LOCK_HOLD_MS = 2_147_000_000;
/**
 * How long a waiter must itself watch a lock file stay without an owner before
 * it takes the lock (#816).
 *
 * The owner is written straight after the exclusive create: one `open(wx)`,
 * then one write of about 100 bytes to the same handle, with no fsync in
 * between. On a healthy disk that gap is well under a millisecond. The slow
 * cases are a write that waits in libuv's thread pool behind other file work,
 * dirty-page throttling on a busy disk, or a network or overlay volume on a
 * Kubernetes node that stalls for a second or two; none of them realistically
 * reaches seconds for a write this small into the page cache. Event-loop
 * stalls can, but they only delay the process that created the file, and this
 * process's own half-created locks are never reclaimed (CREATING_LOCKS). So a
 * file that has stayed without an owner for 5 s was left by a writer that died
 * between the two steps.
 *
 * It has to sit well inside the 10 s acquire timeout the session store uses,
 * or a waiter gives up before it may reclaim, which is exactly how the resumed
 * turn was lost on mai. The time is the waiter's own observation of the same
 * file, not the file's mtime, so a network volume whose server clock is skewed
 * cannot make a fresh file look old.
 */
const DEFAULT_OWNERLESS_STALE_MS = 5_000;

type CleanupState = {
  registered: boolean;
  cleanupHandlers: Map<CleanupSignal, () => void>;
};

type WatchdogState = {
  started: boolean;
  intervalMs: number;
  timer?: NodeJS.Timeout;
};

type LockInspectionDetails = Pick<
  SessionLockInspection,
  "pid" | "pidAlive" | "createdAt" | "ageMs" | "stale" | "staleReasons"
>;

const HELD_LOCKS = resolveProcessScopedMap<HeldLock>(HELD_LOCKS_KEY);
/**
 * Lock files this process has created and not yet written its owner into.
 * Keyed by lock path; the value is unused. They are ours, so process-exit
 * cleanup removes them too, and no waiter in this process reclaims them.
 */
const CREATING_LOCKS = resolveProcessScopedMap<true>(CREATING_LOCKS_KEY);

/** The canonical timeout message: callers recognise a lock timeout by it. */
const SESSION_WRITE_LOCK_TIMEOUT_PREFIX = "session file locked (timeout";

export class SessionWriteLockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionWriteLockTimeoutError";
  }
}

/**
 * True for a session write-lock timeout, including one a caller re-wrapped
 * into a plain error on its way up the turn path.
 */
export function isSessionWriteLockTimeoutError(error: unknown): boolean {
  if (error instanceof SessionWriteLockTimeoutError) {
    return true;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.includes(SESSION_WRITE_LOCK_TIMEOUT_PREFIX);
}

function resolveCleanupState(): CleanupState {
  const proc = process as NodeJS.Process & {
    [CLEANUP_STATE_KEY]?: CleanupState;
  };
  if (!proc[CLEANUP_STATE_KEY]) {
    proc[CLEANUP_STATE_KEY] = {
      registered: false,
      cleanupHandlers: new Map<CleanupSignal, () => void>(),
    };
  }
  return proc[CLEANUP_STATE_KEY];
}

function resolveWatchdogState(): WatchdogState {
  const proc = process as NodeJS.Process & {
    [WATCHDOG_STATE_KEY]?: WatchdogState;
  };
  if (!proc[WATCHDOG_STATE_KEY]) {
    proc[WATCHDOG_STATE_KEY] = {
      started: false,
      intervalMs: DEFAULT_WATCHDOG_INTERVAL_MS,
    };
  }
  return proc[WATCHDOG_STATE_KEY];
}

function resolvePositiveMs(
  value: number | undefined,
  fallback: number,
  opts: { allowInfinity?: boolean } = {},
): number {
  if (typeof value !== "number" || Number.isNaN(value) || value <= 0) {
    return fallback;
  }
  if (value === Number.POSITIVE_INFINITY) {
    return opts.allowInfinity ? value : fallback;
  }
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return value;
}

export function resolveSessionLockMaxHoldFromTimeout(params: {
  timeoutMs: number;
  graceMs?: number;
  minMs?: number;
}): number {
  const minMs = resolvePositiveMs(params.minMs, DEFAULT_MAX_HOLD_MS);
  const timeoutMs = resolvePositiveMs(params.timeoutMs, minMs, { allowInfinity: true });
  if (timeoutMs === Number.POSITIVE_INFINITY) {
    return MAX_LOCK_HOLD_MS;
  }
  const graceMs = resolvePositiveMs(params.graceMs, DEFAULT_TIMEOUT_GRACE_MS);
  return Math.min(MAX_LOCK_HOLD_MS, Math.max(minMs, timeoutMs + graceMs));
}

async function releaseHeldLock(
  normalizedSessionFile: string,
  held: HeldLock,
  opts: { force?: boolean } = {},
): Promise<boolean> {
  const current = HELD_LOCKS.get(normalizedSessionFile);
  if (current !== held) {
    return false;
  }

  if (opts.force) {
    held.count = 0;
  } else {
    held.count -= 1;
    if (held.count > 0) {
      return false;
    }
  }

  if (held.releasePromise) {
    await held.releasePromise.catch(() => undefined);
    return true;
  }

  HELD_LOCKS.delete(normalizedSessionFile);
  held.releasePromise = (async () => {
    try {
      await held.handle.close();
    } catch {
      // Ignore errors during cleanup - best effort.
    }
    try {
      await fs.rm(held.lockPath, { force: true });
    } catch {
      // Ignore errors during cleanup - best effort.
    }
  })();

  try {
    await held.releasePromise;
    return true;
  } finally {
    held.releasePromise = undefined;
    if (HELD_LOCKS.size === 0) {
      stopWatchdogTimer();
    }
  }
}

/**
 * Synchronously release all held locks.
 * Used during process exit when async operations aren't reliable.
 */
function releaseAllLocksSync(): void {
  // A lock created but not yet written is ours too. Leaving it would leave an
  // empty file behind every exit that lands between the two steps (#816).
  for (const lockPath of CREATING_LOCKS.keys()) {
    try {
      fsSync.rmSync(lockPath, { force: true });
    } catch {
      // Ignore errors during cleanup - best effort
    }
    CREATING_LOCKS.delete(lockPath);
  }
  for (const [sessionFile, held] of HELD_LOCKS) {
    try {
      fsSync.rmSync(held.lockPath, { force: true });
    } catch {
      // Ignore errors during cleanup - best effort
    }
    HELD_LOCKS.delete(sessionFile);
  }
  if (HELD_LOCKS.size === 0) {
    stopWatchdogTimer();
  }
}

async function runLockWatchdogCheck(nowMs = Date.now()): Promise<number> {
  let released = 0;
  for (const [sessionFile, held] of HELD_LOCKS.entries()) {
    const heldForMs = nowMs - held.acquiredAt;
    if (heldForMs <= held.maxHoldMs) {
      continue;
    }

    // eslint-disable-next-line no-console
    console.warn(
      `[session-write-lock] releasing lock held for ${heldForMs}ms (max=${held.maxHoldMs}ms): ${held.lockPath}`,
    );

    const didRelease = await releaseHeldLock(sessionFile, held, { force: true });
    if (didRelease) {
      released += 1;
    }
  }
  return released;
}

function stopWatchdogTimer(): void {
  const watchdogState = resolveWatchdogState();
  if (watchdogState.timer) {
    clearInterval(watchdogState.timer);
    watchdogState.timer = undefined;
  }
  watchdogState.started = false;
}

/**
 * The watchdog runs while there is something to watch, and not otherwise.
 *
 * `acquireSessionWriteLock` arms it as its FIRST statement, before it knows
 * whether it will end up holding anything, so every acquire that never takes a
 * lock -- a bad path, a directory it cannot create, a file another process owns
 * until the timeout -- left a 60-second interval running over an empty map for
 * the life of the process. Stopping was only ever wired to the release path, so
 * nothing that emptied the map without going through a release ever turned it
 * off.
 *
 * Live that costs a wake-up a minute for nothing. Under `vi.useFakeTimers()` it
 * costs the suite: `vi.runAllTimersAsync()` drains a repeating timer until it
 * stops, and one that never stops ends the test with "Aborting after running
 * 10000 timers, assuming an infinite loop!". That is what took three cases of
 * `player-one-tools.subagents.sessions-spawn.lifecycle.test.ts` down in the v0.3.202
 * battery: the announce path acquires a session write lock inside the fake
 * window, so the interval was armed on the fake clock, and the two cases after
 * it then failed on state the aborted one left behind.
 *
 * A tick that finds nothing held stops the timer instead of re-arming. Nothing
 * is lost: a lock can only exist after an acquire, and every acquire calls
 * `registerCleanupHandlers`, which starts the watchdog again.
 */
function ensureWatchdogStarted(intervalMs: number): void {
  const watchdogState = resolveWatchdogState();
  if (watchdogState.started) {
    return;
  }
  watchdogState.started = true;
  watchdogState.intervalMs = intervalMs;
  watchdogState.timer = setInterval(() => {
    if (HELD_LOCKS.size === 0) {
      stopWatchdogTimer();
      return;
    }
    void runLockWatchdogCheck().catch(() => {
      // Ignore watchdog errors - best effort cleanup only.
    });
  }, intervalMs);
  watchdogState.timer.unref?.();
}

function handleTerminationSignal(signal: CleanupSignal): void {
  releaseAllLocksSync();
  const cleanupState = resolveCleanupState();
  const shouldReraise = process.listenerCount(signal) === 1;
  if (shouldReraise) {
    const handler = cleanupState.cleanupHandlers.get(signal);
    if (handler) {
      process.off(signal, handler);
      cleanupState.cleanupHandlers.delete(signal);
    }
    try {
      process.kill(process.pid, signal);
    } catch {
      // Ignore errors during shutdown
    }
  }
}

function registerCleanupHandlers(): void {
  const cleanupState = resolveCleanupState();
  if (!cleanupState.registered) {
    cleanupState.registered = true;
    // Cleanup on normal exit and process.exit() calls
    process.on("exit", () => {
      releaseAllLocksSync();
    });
  }

  ensureWatchdogStarted(DEFAULT_WATCHDOG_INTERVAL_MS);

  // Handle termination signals
  for (const signal of CLEANUP_SIGNALS) {
    if (cleanupState.cleanupHandlers.has(signal)) {
      continue;
    }
    try {
      const handler = () => handleTerminationSignal(signal);
      cleanupState.cleanupHandlers.set(signal, handler);
      process.on(signal, handler);
    } catch {
      // Ignore unsupported signals on this platform.
    }
  }
}

function unregisterCleanupHandlers(): void {
  const cleanupState = resolveCleanupState();
  for (const [signal, handler] of cleanupState.cleanupHandlers) {
    process.off(signal, handler);
  }
  cleanupState.cleanupHandlers.clear();
  cleanupState.registered = false;
}

async function readLockPayload(lockPath: string): Promise<LockFilePayload | null> {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const payload: LockFilePayload = {};
    if (isValidLockNumber(parsed.pid) && parsed.pid > 0) {
      payload.pid = parsed.pid;
    }
    if (typeof parsed.createdAt === "string") {
      payload.createdAt = parsed.createdAt;
    }
    if (isValidLockNumber(parsed.starttime)) {
      payload.starttime = parsed.starttime;
    }
    return payload;
  } catch {
    return null;
  }
}

function inspectLockPayload(payload: LockFilePayload | null, staleMs: number, nowMs: number): LockInspectionDetails {
  const pid = isValidLockNumber(payload?.pid) && payload.pid > 0 ? payload.pid : null;
  const pidAlive = pid !== null ? isPidAlive(pid) : false;
  const createdAt = typeof payload?.createdAt === "string" ? payload.createdAt : null;
  const createdAtMs = createdAt ? Date.parse(createdAt) : Number.NaN;
  const ageMs = Number.isFinite(createdAtMs) ? Math.max(0, nowMs - createdAtMs) : null;

  // Detect PID recycling: if the PID is alive but its start time differs from
  // what was recorded in the lock file, the original process died and the OS
  // reassigned the same PID to a different process.
  const storedStarttime = isValidLockNumber(payload?.starttime) ? payload.starttime : null;
  const pidRecycled =
    pidAlive && pid !== null && storedStarttime !== null
      ? (() => {
          const currentStarttime = getProcessStartTime(pid);
          return currentStarttime !== null && currentStarttime !== storedStarttime;
        })()
      : false;

  const staleReasons: string[] = [];
  if (pid === null) {
    staleReasons.push("missing-pid");
  } else if (!pidAlive) {
    staleReasons.push("dead-pid");
  } else if (pidRecycled) {
    staleReasons.push("recycled-pid");
  }
  if (ageMs === null) {
    staleReasons.push("invalid-createdAt");
  } else if (ageMs > staleMs) {
    staleReasons.push("too-old");
  }

  return {
    pid,
    pidAlive,
    createdAt,
    ageMs,
    stale: staleReasons.length > 0,
    staleReasons,
  };
}

function lockInspectionNeedsMtimeStaleFallback(details: LockInspectionDetails): boolean {
  return (
    details.stale && details.staleReasons.every((reason) => reason === "missing-pid" || reason === "invalid-createdAt")
  );
}

async function shouldReclaimContendedLockFile(
  lockPath: string,
  details: LockInspectionDetails,
  staleMs: number,
  nowMs: number,
): Promise<boolean> {
  if (!details.stale) {
    return false;
  }
  if (!lockInspectionNeedsMtimeStaleFallback(details)) {
    return true;
  }
  try {
    const stat = await fs.stat(lockPath);
    const ageMs = Math.max(0, nowMs - stat.mtimeMs);
    return ageMs > staleMs;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return code !== "ENOENT";
  }
}

function shouldTreatAsOrphanSelfLock(params: {
  payload: LockFilePayload | null;
  normalizedSessionFile: string;
}): boolean {
  const pid = isValidLockNumber(params.payload?.pid) ? params.payload.pid : null;
  if (pid !== process.pid) {
    return false;
  }
  const hasValidStarttime = isValidLockNumber(params.payload?.starttime);
  if (hasValidStarttime) {
    return false;
  }
  return !HELD_LOCKS.has(params.normalizedSessionFile);
}

export async function cleanStaleLockFiles(params: {
  sessionsDir: string;
  staleMs?: number;
  removeStale?: boolean;
  nowMs?: number;
  log?: {
    warn?: (message: string) => void;
    info?: (message: string) => void;
  };
}): Promise<{ locks: SessionLockInspection[]; cleaned: SessionLockInspection[] }> {
  const sessionsDir = path.resolve(params.sessionsDir);
  const staleMs = resolvePositiveMs(params.staleMs, DEFAULT_STALE_MS);
  const removeStale = params.removeStale !== false;
  const nowMs = params.nowMs ?? Date.now();

  let names: string[] = [];
  try {
    // turn-path: whole-read allowed because this is the stale-lock sweep, a
    // maintenance pass over the whole directory by definition. No turn calls it;
    // it runs on its own schedule. Read plain filenames (no withFileTypes) so
    // non-lock transcript entries never incur Dirent/stat overhead.
    names = await fs.readdir(sessionsDir);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") {
      return { locks: [], cleaned: [] };
    }
    throw err;
  }

  let normalizedDir = sessionsDir;
  try {
    normalizedDir = await fs.realpath(sessionsDir);
  } catch {
    // Fall back to resolved path if realpath fails.
  }

  const locks: SessionLockInspection[] = [];
  const cleaned: SessionLockInspection[] = [];
  const lockNames = names.filter((name) => name.endsWith(".jsonl.lock")).toSorted((a, b) => a.localeCompare(b));

  for (const name of lockNames) {
    const lockPath = path.join(sessionsDir, name);
    const normalizedLockPath = path.join(normalizedDir, name);
    const normalizedSessionFile = normalizedLockPath.slice(0, -".lock".length);
    // Never remove a lock this process is currently creating or holding,
    // and still record it in `locks` so watermarked sweeps know the dir is not lock-free.
    if (
      CREATING_LOCKS.has(lockPath) ||
      CREATING_LOCKS.has(normalizedLockPath) ||
      HELD_LOCKS.has(normalizedSessionFile)
    ) {
      locks.push({
        lockPath,
        pid: process.pid,
        pidAlive: true,
        createdAt: null,
        ageMs: 0,
        stale: false,
        staleReasons: [],
        removed: false,
      });
      continue;
    }
    const payload = await readLockPayload(lockPath);
    const inspected = inspectLockPayload(payload, staleMs, nowMs);
    const lockInfo: SessionLockInspection = {
      lockPath,
      ...inspected,
      removed: false,
    };

    if (lockInfo.stale && removeStale) {
      await fs.rm(lockPath, { force: true });
      lockInfo.removed = true;
      cleaned.push(lockInfo);
      params.log?.warn?.(`removed stale session lock: ${lockPath} (${lockInfo.staleReasons.join(", ") || "unknown"})`);
    }

    locks.push(lockInfo);
  }

  return { locks, cleaned };
}

const DEFAULT_LOCK_CLEANUP_CONCURRENCY = 16;

async function readDirSignature(dirPath: string): Promise<string | null> {
  try {
    const st = await fs.stat(dirPath);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Bounded parallel stale-lock sweep across all agent session directories on boot.
 *
 * Uses a per-directory stat watermark (`cleanDirSignatures`) so unchanged
 * directories that were already proven lock-free skip `readdir` completely
 * (creating or unlinking a `.jsonl.lock` always moves the parent directory's
 * mtime/ctime, so any crashed lock invalidates the watermark). Stays awaited
 * on startup so no turn can race against stale lock removal.
 */
export async function cleanStaleLockFilesAcrossDirs(params: {
  sessionsDirs: readonly string[];
  staleMs?: number;
  concurrency?: number;
  nowMs?: number;
  readCleanMap?: () => Record<string, string>;
  writeCleanMap?: (map: Record<string, string>) => void;
  log?: {
    warn?: (message: string) => void;
    info?: (message: string) => void;
  };
}): Promise<{ scannedDirs: number; skippedDirs: number; cleanedCount: number }> {
  const previousMap = params.readCleanMap?.() ?? {};
  const nextMap: Record<string, string> = {};
  const concurrency = Math.max(1, Math.floor(params.concurrency ?? DEFAULT_LOCK_CLEANUP_CONCURRENCY));
  let scannedDirs = 0;
  let skippedDirs = 0;
  let cleanedCount = 0;
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(concurrency, params.sessionsDirs.length) }, async () => {
    while (nextIndex < params.sessionsDirs.length) {
      const dir = path.resolve(params.sessionsDirs[nextIndex++]);
      const beforeSig = await readDirSignature(dir);
      if (beforeSig === null) {
        continue;
      }
      if (previousMap[dir] === beforeSig) {
        skippedDirs += 1;
        nextMap[dir] = beforeSig;
        continue;
      }
      scannedDirs += 1;
      const result = await cleanStaleLockFiles({
        sessionsDir: dir,
        staleMs: params.staleMs,
        removeStale: true,
        nowMs: params.nowMs,
        log: params.log,
      });
      cleanedCount += result.cleaned.length;
      const hasRemainingLiveLocks = result.locks.some((lock) => !lock.removed);
      if (!hasRemainingLiveLocks) {
        const afterSig = result.cleaned.length > 0 ? await readDirSignature(dir) : beforeSig;
        if (afterSig !== null) {
          nextMap[dir] = afterSig;
        }
      }
    }
  });

  await Promise.all(workers);

  if (params.writeCleanMap) {
    const prevKeys = Object.keys(previousMap);
    const nextKeys = Object.keys(nextMap);
    const changed = prevKeys.length !== nextKeys.length || nextKeys.some((key) => previousMap[key] !== nextMap[key]);
    if (changed) {
      try {
        params.writeCleanMap(nextMap);
      } catch {
        // Best-effort watermark write.
      }
    }
  }

  return { scannedDirs, skippedDirs, cleanedCount };
}

async function lockFileIdentity(lockPath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(lockPath);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

export async function acquireSessionWriteLock(params: {
  sessionFile: string;
  timeoutMs?: number;
  staleMs?: number;
  maxHoldMs?: number;
  allowReentrant?: boolean;
  /** Tests only: shortens DEFAULT_OWNERLESS_STALE_MS. */
  ownerlessStaleMs?: number;
}): Promise<{
  release: () => Promise<void>;
}> {
  registerCleanupHandlers();
  const timeoutMs = resolvePositiveMs(params.timeoutMs, 10_000, { allowInfinity: true });
  const staleMs = resolvePositiveMs(params.staleMs, DEFAULT_STALE_MS);
  const maxHoldMs = resolvePositiveMs(params.maxHoldMs, DEFAULT_MAX_HOLD_MS);
  const ownerlessStaleMs = resolvePositiveMs(params.ownerlessStaleMs, DEFAULT_OWNERLESS_STALE_MS);
  const sessionFile = path.resolve(params.sessionFile);
  const sessionDir = path.dirname(sessionFile);
  await fs.mkdir(sessionDir, { recursive: true });
  let normalizedDir = sessionDir;
  try {
    normalizedDir = await fs.realpath(sessionDir);
  } catch {
    // Fall back to the resolved path if realpath fails (permissions, transient FS).
  }
  const normalizedSessionFile = path.join(normalizedDir, path.basename(sessionFile));
  const lockPath = `${normalizedSessionFile}.lock`;

  const allowReentrant = params.allowReentrant ?? true;
  const held = HELD_LOCKS.get(normalizedSessionFile);
  if (allowReentrant && held) {
    held.count += 1;
    return {
      release: async () => {
        await releaseHeldLock(normalizedSessionFile, held);
      },
    };
  }

  const startedAt = Date.now();
  let attempt = 0;
  // The ownerless file this waiter is watching, and since when (#816).
  let ownerlessWatch: { identity: string; since: number } | undefined;
  while (Date.now() - startedAt < timeoutMs) {
    attempt += 1;
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(lockPath, "wx");
      CREATING_LOCKS.set(lockPath, true);
      const createdAt = new Date().toISOString();
      const starttime = getProcessStartTime(process.pid);
      const lockPayload: LockFilePayload = { pid: process.pid, createdAt };
      if (starttime !== null) {
        lockPayload.starttime = starttime;
      }
      await handle.writeFile(JSON.stringify(lockPayload, null, 2), "utf8");
      const createdHeld: HeldLock = {
        count: 1,
        handle,
        lockPath,
        acquiredAt: Date.now(),
        maxHoldMs,
      };
      HELD_LOCKS.set(normalizedSessionFile, createdHeld);
      CREATING_LOCKS.delete(lockPath);
      return {
        release: async () => {
          await releaseHeldLock(normalizedSessionFile, createdHeld);
        },
      };
    } catch (err) {
      if (handle) {
        CREATING_LOCKS.delete(lockPath);
        try {
          await handle.close();
        } catch {
          // Ignore cleanup errors on failed lock initialization.
        }
        try {
          await fs.rm(lockPath, { force: true });
        } catch {
          // Ignore cleanup errors on failed lock initialization.
        }
      }
      const code = (err as { code?: unknown }).code;
      if (code !== "EEXIST") {
        throw err;
      }
      const payload = await readLockPayload(lockPath);
      const nowMs = Date.now();
      const inspected = inspectLockPayload(payload, staleMs, nowMs);
      const orphanSelfLock = shouldTreatAsOrphanSelfLock({
        payload,
        normalizedSessionFile,
      });
      const reclaimDetails = orphanSelfLock
        ? {
            ...inspected,
            stale: true,
            staleReasons: inspected.staleReasons.includes("orphan-self-pid")
              ? inspected.staleReasons
              : [...inspected.staleReasons, "orphan-self-pid"],
          }
        : inspected;
      if (await shouldReclaimContendedLockFile(lockPath, reclaimDetails, staleMs, nowMs)) {
        await fs.rm(lockPath, { force: true });
        continue;
      }
      // A file with no owner in it was created by a writer that has not
      // written its pid yet, or never will: it died between the create and
      // the write (#816: a shutdown did, and the resumed turn at the next boot
      // timed out behind the empty file). Watch the same file stay ownerless
      // for DEFAULT_OWNERLESS_STALE_MS, then take it. Never one this process
      // is creating: its owner is on its way.
      if (inspected.pid === null && !CREATING_LOCKS.has(lockPath)) {
        const identity = await lockFileIdentity(lockPath);
        if (identity === null) {
          ownerlessWatch = undefined;
        } else if (ownerlessWatch?.identity !== identity) {
          ownerlessWatch = { identity, since: nowMs };
        } else if (nowMs - ownerlessWatch.since >= ownerlessStaleMs) {
          const recheck = await readLockPayload(lockPath);
          if (!isValidLockNumber(recheck?.pid) || recheck.pid <= 0) {
            await fs.rm(lockPath, { force: true });
            ownerlessWatch = undefined;
            continue;
          }
        }
      } else {
        ownerlessWatch = undefined;
      }

      const delay = Math.min(1000, 50 * attempt);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  const payload = await readLockPayload(lockPath);
  const owner = typeof payload?.pid === "number" ? `pid=${payload.pid}` : "unknown";
  throw new SessionWriteLockTimeoutError(`${SESSION_WRITE_LOCK_TIMEOUT_PREFIX} ${timeoutMs}ms): ${owner} ${lockPath}`);
}

export const __testing = {
  cleanupSignals: [...CLEANUP_SIGNALS],
  creatingLocks: CREATING_LOCKS,
  defaultOwnerlessStaleMs: DEFAULT_OWNERLESS_STALE_MS,
  handleTerminationSignal,
  releaseAllLocksSync,
  runLockWatchdogCheck,
};

export function resetSessionWriteLockStateForTest(): void {
  releaseAllLocksSync();
  stopWatchdogTimer();
  unregisterCleanupHandlers();
}
