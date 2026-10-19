import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getProcessStartTime, isPidAlive } from "../shared/pid-alive.js";
import { resolveProcessScopedMap } from "../shared/process-scoped-map.js";

export type FileLockOptions = {
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize?: boolean;
  };
  stale: number;
  /** Retained for compatibility; only an exact token authorizes re-entry. */
  reentrant?: boolean;
  reentrantToken?: object;
  /** Receives a heartbeat/ownership failure instead of crashing the process. */
  onCompromised?: (error: Error) => void;
};

type LockOwnerMetadata = {
  version: 2;
  generation: string;
  hostname: string;
  pid: number;
  processStartTime: number | null;
  createdAt: number;
};

type LockRecord = {
  raw: string;
  owner: LockOwnerMetadata;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
};

type LockRecordRead = { kind: "missing" } | { kind: "invalid" } | { kind: "valid"; record: LockRecord };

type CrossProcessLock = {
  assertOwned: () => void;
  release: () => Promise<void>;
};

type HeldLock = {
  count: number;
  lockPath: string;
  assertCrossProcessOwned: () => void;
  releaseCrossProcess: () => Promise<void>;
  reentrantToken?: object;
  compromisedError: Error | null;
};

const HELD_LOCKS_KEY = Symbol.for("player-one.fileLockHeldLocks.v3");
const HELD_LOCKS = resolveProcessScopedMap<HeldLock>(HELD_LOCKS_KEY);
const LOCK_OWNER_VERSION = 2 as const;

async function resolveNormalizedFilePath(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  try {
    // Collapse a symlink at the file itself, not just symlinks in its parent.
    return await fs.realpath(resolved);
  } catch {
    // Missing first-write target: canonicalize its existing parent instead.
  }
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  try {
    return path.join(await fs.realpath(dir), path.basename(resolved));
  } catch {
    return resolved;
  }
}

/** Legacy `<config>.lock` files are deliberately ignored. */
export function resolveFileLockPath(normalizedFile: string): string {
  return `${normalizedFile}.write-lock`;
}

function resolveReclaimBarrierPath(lockPath: string): string {
  return `${lockPath}.reclaim`;
}

export type FileLockHandle = {
  lockPath: string;
  assertOwned: () => void;
  release: () => Promise<void>;
};

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}

function lockedError(normalizedFile: string, cause?: unknown): Error {
  return Object.assign(new Error(`file lock is busy for ${normalizedFile}`, { cause }), {
    code: "ELOCKED",
  });
}

function compromisedError(normalizedFile: string, cause?: unknown): Error {
  return Object.assign(new Error(`file lock ownership was lost for ${normalizedFile}`, { cause }), {
    code: "ECOMPROMISED",
  });
}

function retryDelayMs(options: FileLockOptions["retries"], retryIndex: number): number {
  const base = options.minTimeout * options.factor ** retryIndex;
  const bounded = Math.min(options.maxTimeout, Math.max(options.minTimeout, base));
  return options.randomize ? bounded * (1 + Math.random()) : bounded;
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function createOwnerMetadata(): LockOwnerMetadata {
  return {
    version: LOCK_OWNER_VERSION,
    generation: crypto.randomUUID(),
    hostname: os.hostname(),
    pid: process.pid,
    processStartTime: getProcessStartTime(process.pid),
    createdAt: Date.now(),
  };
}

function parseOwnerMetadata(raw: string): LockOwnerMetadata | null {
  try {
    const value = JSON.parse(raw) as Partial<LockOwnerMetadata>;
    if (
      value.version !== LOCK_OWNER_VERSION ||
      typeof value.generation !== "string" ||
      !value.generation ||
      typeof value.hostname !== "string" ||
      !value.hostname ||
      !Number.isInteger(value.pid) ||
      Number(value.pid) <= 0 ||
      (value.processStartTime !== null && !Number.isInteger(value.processStartTime)) ||
      typeof value.createdAt !== "number" ||
      !Number.isFinite(value.createdAt)
    ) {
      return null;
    }
    return value as LockOwnerMetadata;
  } catch {
    return null;
  }
}

async function readLockRecord(filePath: string): Promise<LockRecordRead> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "missing" } : { kind: "invalid" };
  }
  try {
    const stat = await handle.stat();
    const raw = await handle.readFile("utf-8");
    const owner = parseOwnerMetadata(raw);
    if (!stat.isFile() || !owner) {
      return { kind: "invalid" };
    }
    return {
      kind: "valid",
      record: {
        raw,
        owner,
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      },
    };
  } catch {
    return { kind: "invalid" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function readLockRecordSync(filePath: string): LockRecordRead {
  let fd: number;
  try {
    fd = fsSync.openSync(filePath, "r");
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "missing" } : { kind: "invalid" };
  }
  try {
    const stat = fsSync.fstatSync(fd);
    const raw = fsSync.readFileSync(fd, "utf-8");
    const owner = parseOwnerMetadata(raw);
    if (!stat.isFile() || !owner) {
      return { kind: "invalid" };
    }
    return {
      kind: "valid",
      record: {
        raw,
        owner,
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      },
    };
  } catch {
    return { kind: "invalid" };
  } finally {
    fsSync.closeSync(fd);
  }
}

function sameLockRecord(left: LockRecord, right: LockRecord): boolean {
  return left.raw === right.raw && left.dev === right.dev && left.ino === right.ino;
}

/**
 * How long a remote owner may stay silent before it counts as dead, as a
 * multiple of the stale window. The owner refreshes its record every
 * stale/2, so this is eight missed heartbeats.
 */
const REMOTE_OWNER_SILENCE_MULTIPLE = 4;

function isOwnerProvablyDead(record: LockRecord, staleMs: number): boolean {
  const owner = record.owner;
  if (owner.hostname !== os.hostname()) {
    // Another host cannot be probed for its PID. On Kubernetes every pod has
    // its own hostname and the replacement pod shares the volume, so a lock a
    // dead pod left behind would otherwise stay busy until someone deleted it
    // by hand (tenant-1a2b3c4e, 2026-09-10: nine hours of refused config writes).
    // Silence is the proof instead: a live owner heartbeats every stale/2,
    // and one that wakes after its record was replaced fails closed through
    // assertOwned, so a reclaim can only fail that writer's turn, never
    // corrupt the file.
    return record.mtimeMs < Date.now() - staleMs * REMOTE_OWNER_SILENCE_MULTIPLE;
  }
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    // EPERM proves the process exists. Only ESRCH proves a local PID is gone.
    return errorCode(error) === "ESRCH";
  }
  if (!isPidAlive(owner.pid)) {
    return true; // kill(pid, 0) succeeded, so this covers a zombie.
  }
  if (owner.processStartTime === null) {
    return false; // PID reuse cannot be disambiguated; fail closed.
  }
  const currentStartTime = getProcessStartTime(owner.pid);
  return currentStartTime !== null && currentStartTime !== owner.processStartTime;
}

function isRecordStale(record: LockRecord, staleMs: number): boolean {
  return record.mtimeMs < Date.now() - staleMs;
}

function isBarrierStale(record: LockRecord, staleMs: number): boolean {
  // Link/unlink changes ctime; heartbeat changes mtime and ctime.
  return Math.max(record.mtimeMs, record.ctimeMs) < Date.now() - staleMs;
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

function ownerCandidatePath(lockPath: string, owner: LockOwnerMetadata): string {
  const generationDigest = crypto.createHash("sha256").update(owner.generation).digest("hex");
  return `${lockPath}.candidate-${generationDigest}`;
}

async function cleanupOwnerCandidate(lockPath: string, owner: LockOwnerMetadata): Promise<void> {
  // Candidate names are never ownership authority. The exact name is derived
  // from the already-validated owner generation, avoiding a parent-directory
  // scan on every generic file-lock acquisition.
  await unlinkIfPresent(ownerCandidatePath(lockPath, owner));
}

/**
 * Resolve a crashed fixed reclaim barrier. The barrier is a hard link to a
 * complete owner record, so every crash state remains attributable.
 */
async function resolveReclaimBarrier(lockPath: string, staleMs: number): Promise<boolean> {
  const barrierPath = resolveReclaimBarrierPath(lockPath);
  const barrierRead = await readLockRecord(barrierPath);
  if (barrierRead.kind === "missing") {
    return true;
  }
  if (barrierRead.kind !== "valid" || !isBarrierStale(barrierRead.record, staleMs)) {
    return false;
  }

  const mainRead = await readLockRecord(lockPath);
  if (mainRead.kind === "valid") {
    if (!sameLockRecord(mainRead.record, barrierRead.record)) {
      return false; // impossible mixed generation: preserve both and fail closed
    }
    if (!isOwnerProvablyDead(barrierRead.record, staleMs)) {
      return false;
    }
    try {
      // Unlinking main is the single-cleaner claim. Barrier blocks successors.
      await fs.unlink(lockPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return false;
      }
      throw error;
    }
    await unlinkIfPresent(barrierPath);
    await cleanupOwnerCandidate(lockPath, barrierRead.record.owner);
    return true;
  }
  if (mainRead.kind === "invalid") {
    return false;
  }

  // A live/remote/unknown releaser may merely be suspended between unlinking
  // main and unlinking the barrier. Barrier alone already excludes every
  // successor; touching it would race that releaser and could resurrect an
  // unheartbeated main record. Only a provably dead owner is recoverable.
  if (!isOwnerProvablyDead(barrierRead.record, staleMs)) {
    return false;
  }

  // Dead barrier-only crash: atomically restore main as the single-cleaner
  // claim. Only the helper whose link succeeds may delete both names.
  try {
    await fs.link(barrierPath, lockPath);
  } catch (error) {
    if (errorCode(error) === "EEXIST" || errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
  const [restoredMain, restoredBarrier] = await Promise.all([readLockRecord(lockPath), readLockRecord(barrierPath)]);
  if (
    restoredMain.kind !== "valid" ||
    restoredBarrier.kind !== "valid" ||
    !sameLockRecord(restoredMain.record, restoredBarrier.record) ||
    !sameLockRecord(restoredBarrier.record, barrierRead.record)
  ) {
    if (
      restoredMain.kind === "valid" &&
      restoredBarrier.kind === "valid" &&
      sameLockRecord(restoredMain.record, restoredBarrier.record)
    ) {
      await unlinkIfPresent(lockPath);
    }
    return false;
  }
  if (!isOwnerProvablyDead(restoredMain.record, staleMs)) {
    // Ownership changed between observation and claim. Remove only the main
    // link this turn created and preserve the barrier.
    await unlinkIfPresent(lockPath);
    return false;
  }
  await fs.unlink(lockPath);
  await unlinkIfPresent(barrierPath);
  await cleanupOwnerCandidate(lockPath, restoredMain.record.owner);
  return true;
}

/**
 * Claim stale takeover with link(main, barrier). EEXIST serializes reclaimers,
 * and main remains occupied until exact generation validation completes.
 */
async function tryReclaimStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  if (!(await resolveReclaimBarrier(lockPath, staleMs))) {
    return false;
  }
  const observed = await readLockRecord(lockPath);
  if (
    observed.kind !== "valid" ||
    !isRecordStale(observed.record, staleMs) ||
    !isOwnerProvablyDead(observed.record, staleMs)
  ) {
    return observed.kind === "missing";
  }

  const barrierPath = resolveReclaimBarrierPath(lockPath);
  try {
    await fs.link(lockPath, barrierPath);
  } catch (error) {
    if (errorCode(error) === "EEXIST" || errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }

  const [currentMain, claimed] = await Promise.all([readLockRecord(lockPath), readLockRecord(barrierPath)]);
  if (
    currentMain.kind !== "valid" ||
    claimed.kind !== "valid" ||
    !sameLockRecord(currentMain.record, claimed.record) ||
    !sameLockRecord(claimed.record, observed.record) ||
    !isOwnerProvablyDead(claimed.record, staleMs)
  ) {
    // This turn created only the barrier link; never delete unverified main.
    await unlinkIfPresent(barrierPath);
    return false;
  }

  try {
    await fs.unlink(lockPath);
  } catch (error) {
    // Leave the complete barrier record for attributable recovery.
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
  await unlinkIfPresent(barrierPath);
  await cleanupOwnerCandidate(lockPath, claimed.record.owner);
  return true;
}

async function createOwnerCandidate(lockPath: string): Promise<{
  path: string;
  record: LockRecord;
}> {
  const owner = createOwnerMetadata();
  const candidatePath = ownerCandidatePath(lockPath, owner);
  const raw = JSON.stringify(owner);
  const handle = await fs.open(candidatePath, "wx", 0o600);
  try {
    await handle.writeFile(raw, "utf-8");
    await handle.sync();
    const stat = await handle.stat();
    return {
      path: candidatePath,
      record: {
        raw,
        owner,
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      },
    };
  } finally {
    await handle.close();
  }
}

function removeOwnedMain(lockPath: string, expected: LockRecord): void {
  const current = readLockRecordSync(lockPath);
  if (current.kind !== "valid" || !sameLockRecord(current.record, expected)) {
    throw compromisedError(lockPath);
  }
  fsSync.unlinkSync(lockPath);
}

async function acquireCrossProcessLock(
  normalizedFile: string,
  lockPath: string,
  options: FileLockOptions,
  onCompromised: (error: Error) => void,
): Promise<CrossProcessLock> {
  const barrierPath = resolveReclaimBarrierPath(lockPath);
  const candidate = await createOwnerCandidate(lockPath);
  const maxRetries = Math.max(0, options.retries.retries);
  let acquiredRecord: LockRecord | null = null;

  try {
    for (let attempt = 0; ; attempt += 1) {
      let acquiredThisTurn = false;
      if (await resolveReclaimBarrier(lockPath, options.stale)) {
        try {
          await fs.link(candidate.path, lockPath);
          acquiredThisTurn = true;
        } catch (error) {
          if (errorCode(error) !== "EEXIST") {
            throw error;
          }
        }
      }

      if (acquiredThisTurn) {
        const [mainRead, barrierRead] = await Promise.all([readLockRecord(lockPath), readLockRecord(barrierPath)]);
        if (mainRead.kind !== "valid" || !sameLockRecord(mainRead.record, candidate.record)) {
          throw compromisedError(normalizedFile);
        }
        if (barrierRead.kind === "missing") {
          acquiredRecord = mainRead.record;
          break;
        }
        // A takeover was in flight when our main link landed. Surrender only
        // our exact generation; barrier excludes every successor.
        removeOwnedMain(lockPath, candidate.record);
      } else {
        await tryReclaimStaleLock(lockPath, options.stale);
      }

      if (attempt >= maxRetries) {
        throw lockedError(normalizedFile);
      }
      await delay(retryDelayMs(options.retries, attempt));
    }
  } finally {
    await unlinkIfPresent(candidate.path).catch(() => undefined);
  }

  if (!acquiredRecord) {
    throw lockedError(normalizedFile);
  }

  let compromised: Error | null = null;
  let released = false;
  let heartbeat: NodeJS.Timeout | undefined;
  const recordCompromise = (error: unknown): Error => {
    if (compromised) {
      return compromised;
    }
    compromised =
      error instanceof Error && errorCode(error) === "ECOMPROMISED" ? error : compromisedError(normalizedFile, error);
    try {
      onCompromised(compromised);
    } catch {
      // Diagnostic callbacks cannot turn a timer into an uncaught exception.
    }
    return compromised;
  };
  const assertOwned = () => {
    if (compromised) {
      throw compromised;
    }
    if (fsSync.existsSync(barrierPath)) {
      throw recordCompromise(compromisedError(normalizedFile));
    }
    const current = readLockRecordSync(lockPath);
    if (current.kind !== "valid" || !sameLockRecord(current.record, acquiredRecord)) {
      throw recordCompromise(compromisedError(normalizedFile));
    }
  };
  const heartbeatIntervalMs = Math.max(100, Math.min(10_000, Math.floor(options.stale / 2)));
  const scheduleHeartbeat = () => {
    heartbeat = setTimeout(() => {
      if (released || compromised) {
        return;
      }
      try {
        assertOwned();
        const now = new Date();
        fsSync.utimesSync(lockPath, now, now);
      } catch (error) {
        recordCompromise(error);
        return;
      }
      scheduleHeartbeat();
    }, heartbeatIntervalMs);
    heartbeat.unref?.();
  };
  scheduleHeartbeat();

  return {
    assertOwned,
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      if (heartbeat) {
        clearTimeout(heartbeat);
      }
      assertOwned();
      try {
        await fs.link(lockPath, barrierPath);
      } catch (error) {
        throw recordCompromise(compromisedError(normalizedFile, error));
      }
      const [mainRead, barrierRead] = await Promise.all([readLockRecord(lockPath), readLockRecord(barrierPath)]);
      if (
        mainRead.kind !== "valid" ||
        barrierRead.kind !== "valid" ||
        !sameLockRecord(mainRead.record, acquiredRecord) ||
        !sameLockRecord(barrierRead.record, acquiredRecord)
      ) {
        if (
          barrierRead.kind === "valid" &&
          ((mainRead.kind === "valid" && sameLockRecord(barrierRead.record, mainRead.record)) ||
            sameLockRecord(barrierRead.record, acquiredRecord))
        ) {
          // This release call created the barrier link. If main was displaced
          // before link(), the barrier legitimately names that successor; drop
          // only our extra link and never the successor's main record.
          await unlinkIfPresent(barrierPath);
        }
        throw recordCompromise(compromisedError(normalizedFile));
      }
      try {
        await fs.unlink(lockPath);
      } catch (error) {
        throw recordCompromise(compromisedError(normalizedFile, error));
      }
      try {
        await fs.unlink(barrierPath);
      } catch (error) {
        throw recordCompromise(compromisedError(normalizedFile, error));
      }
      if (compromised) {
        throw compromised;
      }
    },
  };
}

async function releaseHeldLock(normalizedFile: string, expected: HeldLock): Promise<void> {
  const current = HELD_LOCKS.get(normalizedFile);
  if (current !== expected) {
    return;
  }
  current.count -= 1;
  if (current.count > 0) {
    return;
  }
  HELD_LOCKS.delete(normalizedFile);
  try {
    await current.releaseCrossProcess();
  } catch (error) {
    throw current.compromisedError ?? error;
  }
  if (current.compromisedError) {
    throw current.compromisedError;
  }
}

function createFileLockHandle(normalizedFile: string, held: HeldLock): FileLockHandle {
  let released = false;
  return {
    lockPath: held.lockPath,
    assertOwned: () => {
      if (held.compromisedError) {
        throw held.compromisedError;
      }
      if (HELD_LOCKS.get(normalizedFile) !== held) {
        throw compromisedError(normalizedFile);
      }
      try {
        held.assertCrossProcessOwned();
      } catch (error) {
        held.compromisedError = error instanceof Error ? error : compromisedError(normalizedFile, error);
        throw held.compromisedError;
      }
    },
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      await releaseHeldLock(normalizedFile, held);
    },
  };
}

export async function resetFileLockStateForTest(): Promise<void> {
  const heldLocks = [...HELD_LOCKS.values()];
  HELD_LOCKS.clear();
  await Promise.all(
    heldLocks.map(async (held) => {
      await held.releaseCrossProcess().catch(() => undefined);
    }),
  );
}

/** Acquire an ownership-safe, heartbeat-refreshed cross-process lock. */
export async function acquireFileLock(filePath: string, options: FileLockOptions): Promise<FileLockHandle> {
  const normalizedFile = await resolveNormalizedFilePath(filePath);
  const lockPath = resolveFileLockPath(normalizedFile);
  const held = HELD_LOCKS.get(normalizedFile);
  const mayReenter = held?.reentrantToken !== undefined && options.reentrantToken === held.reentrantToken;
  if (held && mayReenter) {
    held.count += 1;
    return createFileLockHandle(normalizedFile, held);
  }

  let acquired: HeldLock | undefined;
  const crossProcessLock = await acquireCrossProcessLock(normalizedFile, lockPath, options, (error) => {
    if (acquired) {
      acquired.compromisedError = error;
    }
    try {
      options.onCompromised?.(error);
    } catch {
      // Ownership loss remains observable through assertOwned/release.
    }
  });
  acquired = {
    count: 1,
    lockPath,
    assertCrossProcessOwned: crossProcessLock.assertOwned,
    releaseCrossProcess: crossProcessLock.release,
    reentrantToken: options.reentrantToken,
    compromisedError: null,
  };
  HELD_LOCKS.set(normalizedFile, acquired);
  return createFileLockHandle(normalizedFile, acquired);
}

/** Run an async callback while holding a file lock, always releasing it afterward. */
export async function withFileLock<T>(filePath: string, options: FileLockOptions, fn: () => Promise<T>): Promise<T> {
  const lock = await acquireFileLock(filePath, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

/** Who wrote a candidate, as its owner record names it: every lock line says whose. */
export type LockCandidateOwner = { hostname: string; pid: number };

export type LockCandidateSweep = {
  /** Candidates removed: their owner is provably dead and they hold nothing. */
  removed: Array<{ path: string; owner: LockCandidateOwner }>;
  /** Candidates left alone, each with why, and whose when the record says. */
  kept: Array<{ path: string; reason: string; owner?: LockCandidateOwner }>;
};

/**
 * Take away the owner-candidate files a dead acquirer left beside a lock.
 *
 * An acquirer writes `<lock>.candidate-<digest>` and hard-links it to the lock
 * to take it; release and reclaim remove it. A process killed between the two
 * (an evicted pod, a SIGKILL) leaves it for good: tenant-1a2b3c4e still carried one
 * from the 2026-09-10 dead-pod incident sixteen days later (#879). A candidate
 * is removed only when it is PROVABLY dead, by the same proof reclaim uses:
 * it is not the lock or the reclaim barrier (not the same inode as either), its
 * owner is provably dead (a gone PID on this host, eight missed heartbeats on
 * another), and it is older than the stale window. Anything else is kept and
 * named: an unreadable one, one a live owner may still link, the live lock's
 * own. Removing a dead owner's candidate cannot affect a live owner, whose
 * candidate carries its own generation's name; and an owner wrongly thought
 * dead that later tries to link its candidate finds it gone and fails closed.
 */
export async function sweepDeadLockCandidates(
  filePath: string,
  // `signal` stops the sweep between candidates, never between a candidate's
  // proof and its removal; the rest wait for the next sweep.
  options: { staleMs: number; signal?: AbortSignal },
): Promise<LockCandidateSweep> {
  const lockPath = resolveFileLockPath(await resolveNormalizedFilePath(filePath));
  const dir = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.candidate-`;
  const sweep: LockCandidateSweep = { removed: [], kept: [] };
  let names: string[];
  try {
    names = (await fs.readdir(dir)).filter((name) => name.startsWith(prefix));
  } catch {
    return sweep;
  }
  if (names.length === 0) {
    return sweep;
  }
  const [mainRead, barrierRead] = await Promise.all([
    readLockRecord(lockPath),
    readLockRecord(resolveReclaimBarrierPath(lockPath)),
  ]);
  for (const name of names) {
    options.signal?.throwIfAborted();
    const candidatePath = path.join(dir, name);
    const read = await readLockRecord(candidatePath);
    if (read.kind === "missing") {
      continue;
    }
    if (read.kind !== "valid") {
      sweep.kept.push({ path: candidatePath, reason: "unreadable owner record" });
      continue;
    }
    const record = read.record;
    const owner: LockCandidateOwner = { hostname: record.owner.hostname, pid: record.owner.pid };
    if (
      (mainRead.kind === "valid" && sameLockRecord(mainRead.record, record)) ||
      (barrierRead.kind === "valid" && sameLockRecord(barrierRead.record, record))
    ) {
      sweep.kept.push({ path: candidatePath, reason: "it is the lock's own owner record", owner });
      continue;
    }
    // By mtime, which a live owner's heartbeat moves (the candidate is the
    // lock's inode while held); ctime moves with any metadata change.
    if (record.mtimeMs >= Date.now() - options.staleMs) {
      sweep.kept.push({ path: candidatePath, reason: "younger than the stale window", owner });
      continue;
    }
    if (!isOwnerProvablyDead(record, options.staleMs)) {
      sweep.kept.push({ path: candidatePath, reason: "its owner is not provably dead", owner });
      continue;
    }
    await unlinkIfPresent(candidatePath);
    sweep.removed.push({ path: candidatePath, owner });
  }
  return sweep;
}
