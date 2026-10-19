import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { acquireFileLock, sweepDeadLockCandidates } from "../plugin-sdk/file-lock.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveProcessScopedMap } from "../shared/process-scoped-map.js";

export type ConfigSourceFileIdentity = {
  canonicalPath: string;
  exists: boolean;
  rawHash: string;
};

/** Every persisted source that contributes to the composed config. */
export type ConfigSourceIdentity = {
  canonicalPath: string;
  exists: boolean;
  rootRawHash: string;
  includes: readonly ConfigSourceFileIdentity[];
  agentFilesMode: string;
  agentFilesPresent: boolean;
  agentFilesHash: string;
};

declare const CONFIG_WRITE_LEASE_BRAND: unique symbol;

/**
 * Opaque proof that the caller owns the write turn for exactly one config
 * path. Runtime validation, not TypeScript's structural type, is authoritative.
 */
export type ConfigWriteLease = {
  readonly configPath: string;
  readonly [CONFIG_WRITE_LEASE_BRAND]: true;
};

type InternalConfigWriteLease = ConfigWriteLease & {
  readonly label: string;
  readonly assertOwned: () => void;
  /** Settles once the lease's turn and file lock are released. */
  readonly released: Promise<void>;
  /** Work registered to run after that release; the lease's creator awaits it. */
  readonly afterRelease: Promise<void>[];
};

type ConfigWriteQueueState = {
  tail: Promise<void>;
  waiting: number;
  activeLease: InternalConfigWriteLease | null;
  /** Whoever holds the process turn now, and since when: what a refused waiter is told. */
  holder: TurnHolder | null;
  /** The last turns, oldest first, so a refused waiter can name EVERY holder it waited behind. */
  history: TurnHolder[];
};

type TurnHolder = { label: string; since: number; until: number | null };

/** Enough turns to cover one boot's writers; older ones cannot overlap a live wait. */
const TURN_HISTORY_LIMIT = 32;

type LineageBucket = {
  identities: Map<string, ConfigSourceIdentity>;
  ambiguous: boolean;
};

const CONFIG_WRITE_QUEUES = resolveProcessScopedMap<ConfigWriteQueueState>(Symbol.for("player-one.configWriteQueues"));
/** Per config path, the tail of the work that runs after a lease is released, in commit order. */
const CONFIG_AFTER_RELEASE_TAILS = resolveProcessScopedMap<Promise<void>>(
  Symbol.for("player-one.configAfterReleaseTails"),
);
/** The config path whose released work is running on this async path, if any. */
const RELEASED_WORK_CONTEXT = resolveGlobalSingleton(
  Symbol.for("player-one.configAfterReleaseContext"),
  () => new AsyncLocalStorage<string>(),
);
const log = createSubsystemLogger("config/write-lock");
const CONFIG_SOURCE_LINEAGE = resolveProcessScopedMap<LineageBucket>(Symbol.for("player-one.configSourceLineage"));
const CONFIG_SOURCE_IDENTITY = Symbol.for("player-one.configSourceIdentity");
const CONFIG_SOURCE_TOKENS_KEY = Symbol.for("player-one.configSourceIdentityTokens");
const MAX_LINEAGE_BUCKETS = 512;
// Fifteen seconds, up from five: the boot and any burst block the event loop
// for five to eight seconds at a time, and a writer that gives up inside one
// such block reports a refusal for a lock that was only ever briefly held (one
// boot writer at every 0.3.218 and 0.3.219 boot; five of six concurrent
// agents.create at 0.3.219). A config write is never on a user-facing hot
// path, and a refused write costs more than a wait.
export const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const CONFIG_LOCK_STALE_MS = 30_000;

export class ConfigWriteConflictError extends Error {
  readonly code = "CONFIG_WRITE_CONFLICT";
  readonly persisted = false;

  constructor(
    message = "Config changed after it was read; reload the config and retry.",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ConfigWriteConflictError";
  }
}

export function isConfigWriteConflictError(value: unknown): value is ConfigWriteConflictError {
  return (
    value instanceof ConfigWriteConflictError ||
    (typeof value === "object" && value !== null && "code" in value && value.code === "CONFIG_WRITE_CONFLICT")
  );
}

export function hashConfigSourceRaw(raw: string | Buffer | null): string {
  return crypto
    .createHash("sha256")
    .update(raw ?? Buffer.alloc(0))
    .digest("hex");
}

export function canonicalizeConfigPathSync(configPath: string, fsModule: typeof fs = fs): string {
  const resolved = path.resolve(configPath);
  try {
    return fsModule.realpathSync(resolved);
  } catch {
    // Missing first-write target: canonicalise its existing parent instead.
  }
  const dir = path.dirname(resolved);
  try {
    return path.join(fsModule.realpathSync(dir), path.basename(resolved));
  } catch {
    return resolved;
  }
}

async function canonicalizeConfigPath(configPath: string): Promise<string> {
  const resolved = path.resolve(configPath);
  try {
    return await fs.promises.realpath(resolved);
  } catch {
    // Missing first-write target: canonicalise its existing parent instead.
  }
  try {
    return path.join(await fs.promises.realpath(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
}

function sourceIdentityTokens(): WeakMap<object, ConfigSourceIdentity> {
  const proc = process as NodeJS.Process & {
    [CONFIG_SOURCE_TOKENS_KEY]?: WeakMap<object, ConfigSourceIdentity>;
  };
  const existing = proc[CONFIG_SOURCE_TOKENS_KEY];
  if (existing) {
    return existing;
  }
  const created = new WeakMap<object, ConfigSourceIdentity>();
  proc[CONFIG_SOURCE_TOKENS_KEY] = created;
  return created;
}

function assertHash(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/u.test(value)) {
    throw new ConfigWriteConflictError(`Invalid ${label} in config write baseline; reload and retry.`);
  }
}

function normalizedIdentity(identity: ConfigSourceIdentity): ConfigSourceIdentity {
  if (!identity || typeof identity !== "object" || !Array.isArray(identity.includes)) {
    throw new ConfigWriteConflictError("Invalid config write baseline; reload the config and retry.");
  }
  if (typeof identity.canonicalPath !== "string" || typeof identity.exists !== "boolean") {
    throw new ConfigWriteConflictError("Invalid config write baseline; reload the config and retry.");
  }
  assertHash(identity.rootRawHash, "root hash");
  assertHash(identity.agentFilesHash, "agent-files hash");
  if (typeof identity.agentFilesMode !== "string" || !identity.agentFilesMode) {
    throw new ConfigWriteConflictError("Invalid agent-files mode in config write baseline.");
  }
  if (typeof identity.agentFilesPresent !== "boolean") {
    throw new ConfigWriteConflictError("Invalid agent-files presence in config write baseline.");
  }
  const includes = identity.includes.map((entry) => {
    if (
      !entry ||
      typeof entry.canonicalPath !== "string" ||
      typeof entry.exists !== "boolean" ||
      typeof entry.rawHash !== "string"
    ) {
      throw new ConfigWriteConflictError("Invalid include identity in config write baseline.");
    }
    assertHash(entry.rawHash, "include hash");
    return Object.freeze({
      canonicalPath: canonicalizeConfigPathSync(entry.canonicalPath),
      exists: entry.exists,
      rawHash: entry.rawHash,
    });
  });
  return Object.freeze({
    canonicalPath: canonicalizeConfigPathSync(identity.canonicalPath),
    exists: identity.exists,
    rootRawHash: identity.rootRawHash,
    includes: Object.freeze(includes.toSorted((a, b) => a.canonicalPath.localeCompare(b.canonicalPath))),
    agentFilesMode: identity.agentFilesMode,
    agentFilesPresent: identity.agentFilesPresent,
    agentFilesHash: identity.agentFilesHash,
  });
}

export function configSourceIdentityDigest(identity: ConfigSourceIdentity): string {
  const normalized = normalizedIdentity(identity);
  return hashConfigSourceRaw(JSON.stringify(normalized));
}

export function configSourceIdentitiesEqual(left: ConfigSourceIdentity, right: ConfigSourceIdentity): boolean {
  return configSourceIdentityDigest(left) === configSourceIdentityDigest(right);
}

function configRevision(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const meta = (value as { meta?: unknown }).meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return null;
  }
  const revision = (meta as { lastTouchedAt?: unknown }).lastTouchedAt;
  return typeof revision === "string" && revision.trim() ? revision.trim() : null;
}

function lineageKey(canonicalPath: string, value: unknown): string | null {
  const revision = configRevision(value);
  return revision === null ? null : `${canonicalPath}\0${revision}`;
}

function pruneLineageRegistry(): void {
  while (CONFIG_SOURCE_LINEAGE.size > MAX_LINEAGE_BUCKETS) {
    const oldest = CONFIG_SOURCE_LINEAGE.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    CONFIG_SOURCE_LINEAGE.delete(oldest);
  }
}

/**
 * Attach read provenance directly to object roots and also retain a bounded
 * revision bridge for Zod/structuredClone callers that discard symbol keys.
 */
export function registerConfigSourceLineage(identity: ConfigSourceIdentity, ...values: unknown[]): void {
  const normalized = normalizedIdentity(identity);
  const digest = configSourceIdentityDigest(normalized);
  for (const value of values) {
    const key = lineageKey(normalized.canonicalPath, value);
    // Legacy configs have no globally unique revision. Their authority must
    // remain attached to the exact object returned by the read (or be passed
    // explicitly via snapshot writeOptions); a prior read must never bless an
    // unrelated naked object through a shared ambient bucket.
    if (key !== null) {
      let bucket = CONFIG_SOURCE_LINEAGE.get(key);
      if (!bucket) {
        bucket = { identities: new Map(), ambiguous: false };
        CONFIG_SOURCE_LINEAGE.set(key, bucket);
      }
      if (!bucket.identities.has(digest)) {
        if (bucket.identities.size < 2) {
          bucket.identities.set(digest, normalized);
        } else {
          bucket.ambiguous = true;
        }
      }
    }
    if (value && typeof value === "object") {
      try {
        const token = Object.freeze({});
        sourceIdentityTokens().set(token, normalized);
        Object.defineProperty(value, CONFIG_SOURCE_IDENTITY, {
          configurable: true,
          enumerable: true,
          value: token,
          writable: false,
        });
      } catch {
        // Stamped frozen/proxied values can still use the revision bridge;
        // legacy callers must instead pass an explicit snapshot baseline.
      }
    }
  }
  pruneLineageRegistry();
}

function attachedConfigSourceIdentity(value: unknown): ConfigSourceIdentity | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const token = (value as Record<symbol, unknown>)[CONFIG_SOURCE_IDENTITY];
  if (!token || typeof token !== "object") {
    return null;
  }
  return sourceIdentityTokens().get(token) ?? null;
}

/**
 * Resolve the baseline represented by a write candidate. `explicit` always
 * wins; otherwise an attached identity wins over the revision bridge. Null
 * means the candidate is untracked (only safe for a first create).
 */
export function resolveConfigWriteBaseline(params: {
  canonicalPath: string;
  candidate: unknown;
  explicit?: ConfigSourceIdentity;
}): ConfigSourceIdentity | null {
  const canonicalPath = canonicalizeConfigPathSync(params.canonicalPath);
  if (params.explicit) {
    const explicit = normalizedIdentity(params.explicit);
    if (explicit.canonicalPath !== canonicalPath) {
      throw new ConfigWriteConflictError(
        "Config write baseline belongs to a different file; reload the config and retry.",
      );
    }
    return explicit;
  }

  const attached = attachedConfigSourceIdentity(params.candidate);
  if (attached) {
    const normalized = normalizedIdentity(attached);
    if (normalized.canonicalPath !== canonicalPath) {
      throw new ConfigWriteConflictError(
        "Config write candidate came from a different file; reload the config and retry.",
      );
    }
    return normalized;
  }

  const key = lineageKey(canonicalPath, params.candidate);
  if (key === null) {
    return null;
  }
  const bucket = CONFIG_SOURCE_LINEAGE.get(key);
  if (!bucket || bucket.identities.size === 0) {
    return null;
  }
  if (bucket.ambiguous || bucket.identities.size !== 1) {
    throw new ConfigWriteConflictError(
      "Config write baseline is ambiguous after another edit; reload the config and retry.",
    );
  }
  return bucket.identities.values().next().value ?? null;
}

export function assertConfigSourceUnchanged(params: {
  expected: ConfigSourceIdentity;
  actual: ConfigSourceIdentity;
  phase?: string;
}): void {
  if (configSourceIdentitiesEqual(params.expected, params.actual)) {
    return;
  }
  const phase = params.phase ? ` during ${params.phase}` : "";
  throw new ConfigWriteConflictError(`Config changed${phase}; reload the config and retry.`);
}

/** Monotonic even when Date.now() is frozen or the prior revision is ahead. */
export function nextConfigRevision(previous: unknown, nowMs = Date.now()): string {
  const parsed = typeof previous === "string" ? Date.parse(previous) : Number.NaN;
  const nextMs = Number.isFinite(parsed) ? Math.max(nowMs, parsed + 1) : nowMs;
  return new Date(nextMs).toISOString();
}

function queueState(canonicalPath: string): ConfigWriteQueueState {
  let state = CONFIG_WRITE_QUEUES.get(canonicalPath);
  if (!state) {
    state = { tail: Promise.resolve(), waiting: 0, activeLease: null, holder: null, history: [] };
    CONFIG_WRITE_QUEUES.set(canonicalPath, state);
  }
  return state;
}

function scheduleQueueCleanup(canonicalPath: string, state: ConfigWriteQueueState): void {
  const observedTail = state.tail;
  void observedTail.then(() => {
    if (
      CONFIG_WRITE_QUEUES.get(canonicalPath) === state &&
      state.tail === observedTail &&
      state.waiting === 0 &&
      state.activeLease === null &&
      state.holder === null
    ) {
      CONFIG_WRITE_QUEUES.delete(canonicalPath);
    }
  });
}

/**
 * The refusal a waiter gets, naming the holder: which writer has the turn and
 * for how long, and every writer that held it while this one waited, with how
 * much of the wait each took. Without the list the last holder was the whole
 * story, and on the 0.3.259 boot a fifteen-second wait named one holder of
 * seven seconds and left eight unexplained. What no holder covers is said too:
 * time the queue spent handing over, or the event loop spent blocked (#879).
 */
function busyError(state: ConfigWriteQueueState, waitStartedAt: number, label: string | undefined): Error {
  const now = Date.now();
  const waitedMs = Math.max(0, now - waitStartedAt);
  const holder = state.holder;
  const heldBy = holder ? `held by ${holder.label} for ${Math.max(0, now - holder.since)} ms` : "holder unknown";
  const during = state.history
    .map((turn) => ({
      label: turn.label,
      ms: Math.max(0, Math.min(turn.until ?? now, now) - Math.max(turn.since, waitStartedAt)),
    }))
    .filter((turn) => turn.ms > 0);
  const covered = during.reduce((sum, turn) => sum + turn.ms, 0);
  const holders = during.length > 0 ? during.map((turn) => `${turn.label} ${turn.ms} ms`).join(", ") : "none recorded";
  const detail = `${heldBy}; holders during the wait: ${holders}; not held by any writer: ${Math.max(0, waitedMs - covered)} ms`;
  log.warn(`${label ?? "config-write"} gave up after ${waitedMs} ms waiting for the config write lock, ${detail}`);
  return new Error(`config write lock is busy; try again (${detail})`);
}

async function acquireProcessTurn(
  canonicalPath: string,
  state: ConfigWriteQueueState,
  timeoutMs: number,
  label?: string,
): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = state.tail.catch(() => undefined);
  state.tail = previous.then(() => held);
  state.waiting += 1;
  const waitStartedAt = Date.now();

  return await new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      state.waiting -= 1;
      release();
      scheduleQueueCleanup(canonicalPath, state);
      reject(busyError(state, waitStartedAt, label));
    }, timeoutMs);
    void previous.then(() => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      state.waiting -= 1;
      resolve(release);
    });
  });
}

/**
 * Tests only: how many writers are queued for this config path's turn. A
 * waiter is counted, and its timeout timer armed, synchronously inside the
 * call that asks for the turn, so a test on fake timers can assert it at once.
 */
export function configWriteWaitersForTest(configPath: string): number {
  return CONFIG_WRITE_QUEUES.get(canonicalizeConfigPathSync(configPath))?.waiting ?? 0;
}

function assertActiveLease(canonicalPath: string, lease: ConfigWriteLease): asserts lease is InternalConfigWriteLease {
  const state = CONFIG_WRITE_QUEUES.get(canonicalPath);
  if (!state || state.activeLease !== lease || lease.configPath !== canonicalPath) {
    throw new Error("invalid or expired config write lease");
  }
  (lease as InternalConfigWriteLease).assertOwned();
}

export function assertConfigWriteLeaseForPath(lease: ConfigWriteLease, configPath: string): void {
  assertActiveLease(canonicalizeConfigPathSync(configPath), lease);
}

export type WithConfigWriteLeaseOptions = {
  configPath: string;
  timeoutMs?: number;
  label?: string;
  /** Exact active lease for a deliberate nested writer. */
  lease?: ConfigWriteLease;
};

/**
 * Run `work` once the lease is released, in commit order with every other
 * lease's released work on the same config path, and before the lease's
 * creator returns: the creator awaits it and throws its failure.
 *
 * For what a config write needs done but must not hold the lock for. The
 * runtime snapshot refresh after a write resolves secrets and applies channel
 * changes behind the hot-reload queue, and at boot that can take seconds; held
 * inside the lease, every other boot writer waited behind it and one was
 * refused (#879). Commit order is kept by the chain, so a later write's refresh
 * never runs before an earlier one's. A nested writer registers on the outer
 * lease, so the work waits for the outermost release.
 */
export function deferUntilConfigWriteLeaseReleased(lease: ConfigWriteLease, work: () => Promise<void>): Promise<void> {
  assertActiveLease(lease.configPath, lease);
  const internal = lease;
  const configPath = lease.configPath;
  // A write made FROM released work (a refresh whose hot reload writes the
  // config) is part of that work: it must not queue behind it, or each would
  // wait for the other for good. It runs after its own release, inside the
  // outer work, and leaves the chain's tail where it was.
  const nested = RELEASED_WORK_CONTEXT.getStore() === configPath;
  const previous = nested ? Promise.resolve() : (CONFIG_AFTER_RELEASE_TAILS.get(configPath) ?? Promise.resolve());
  const run = Promise.all([previous, internal.released]).then(() => RELEASED_WORK_CONTEXT.run(configPath, work));
  if (!nested) {
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    CONFIG_AFTER_RELEASE_TAILS.set(configPath, tail);
    void tail.then(() => {
      if (CONFIG_AFTER_RELEASE_TAILS.get(configPath) === tail) {
        CONFIG_AFTER_RELEASE_TAILS.delete(configPath);
      }
    });
  }
  internal.afterRelease.push(run);
  // The creator's await is the handler; this keeps an early rejection from
  // being reported as unhandled before it gets there.
  run.catch(() => undefined);
  return run;
}

/**
 * Serialize config work through one process-global FIFO and the shared,
 * heartbeat-refreshed owner-file lock. Only the exact active opaque lease may
 * nest; independent same-process callers queue like other processes. Work a
 * holder defers (`deferUntilConfigWriteLeaseReleased`) runs after the release
 * and before this returns.
 */
export async function withConfigWriteLease<T>(
  options: WithConfigWriteLeaseOptions,
  fn: (lease: ConfigWriteLease) => Promise<T>,
): Promise<T> {
  // SYNCHRONOUS, and before any await: the queue position is taken in the
  // call itself. With the asynchronous realpath two callers whose lookups
  // finished in the other order swapped places, and the FIFO promise held only
  // when the thread pool happened to answer in call order (run 36322271726).
  const canonicalPath = canonicalizeConfigPathSync(options.configPath);
  if (options.lease) {
    assertActiveLease(canonicalPath, options.lease);
    const result = await fn(options.lease);
    assertActiveLease(canonicalPath, options.lease);
    return result;
  }

  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const startedAt = Date.now();
  const state = queueState(canonicalPath);
  const label = options.label ?? "config-write";
  const releaseTurn = await acquireProcessTurn(canonicalPath, state, timeoutMs, label);
  const turn: TurnHolder = { label, since: Date.now(), until: null };
  state.holder = turn;
  state.history.push(turn);
  if (state.history.length > TURN_HISTORY_LIMIT) {
    state.history.splice(0, state.history.length - TURN_HISTORY_LIMIT);
  }
  let fileLock: Awaited<ReturnType<typeof acquireFileLock>> | null = null;
  let operationError: unknown;
  let markReleased!: () => void;
  const released = new Promise<void>((resolve) => {
    markReleased = resolve;
  });
  const afterRelease: Promise<void>[] = [];
  const lease = Object.freeze({
    configPath: canonicalPath,
    label,
    released,
    afterRelease,
    assertOwned: () => {
      if (!fileLock) {
        throw new Error("config write lease has no cross-process lock");
      }
      fileLock.assertOwned();
    },
  }) as InternalConfigWriteLease;
  try {
    const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
    const retryDelayMs = Math.min(50, remainingMs);
    fileLock = await acquireFileLock(canonicalPath, {
      reentrant: false,
      reentrantToken: lease,
      retries: {
        retries: Math.max(0, Math.ceil(remainingMs / retryDelayMs) - 1),
        factor: 1,
        minTimeout: retryDelayMs,
        maxTimeout: retryDelayMs,
      },
      stale: CONFIG_LOCK_STALE_MS,
    });
    state.activeLease = lease;
    try {
      const result = await fn(lease);
      fileLock.assertOwned();
      return result;
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      state.activeLease = null;
    }
  } finally {
    let releaseError: unknown;
    try {
      await fileLock?.release();
    } catch (error) {
      releaseError = error;
    }
    turn.until = Date.now();
    state.holder = null;
    releaseTurn();
    scheduleQueueCleanup(canonicalPath, state);
    markReleased();
    // Outside the lock now: the next writer already has its turn.
    const deferred = await Promise.allSettled(afterRelease);
    if (operationError === undefined && releaseError !== undefined) {
      // oxlint-disable-next-line no-unsafe-finally -- guarded on the try having succeeded, so no original error is replaced.
      throw releaseError;
    }
    const deferredFailure = deferred.find((outcome) => outcome.status === "rejected");
    if (operationError === undefined && deferredFailure) {
      // oxlint-disable-next-line no-unsafe-finally -- same guard: the try succeeded, so this is the only error there is.
      throw deferredFailure.reason;
    }
  }
}

/** An owner as a person can find it: the host (a pod's name on Kubernetes) and the process. */
function describeLockOwner(owner: { hostname: string; pid: number }): string {
  return `${owner.hostname}, pid ${owner.pid}`;
}

/**
 * The boot's sweep of dead owner-candidate files beside the config's write
 * lock (`sweepDeadLockCandidates`), with the config lock's own stale window.
 * Removed ones and kept ones are both logged, so a candidate nothing could
 * prove dead is still named. Never throws: a sweep that cannot read is only a
 * missed cleanup.
 */
export async function sweepDeadConfigLockCandidates(configPath: string, signal?: AbortSignal): Promise<void> {
  try {
    const sweep = await sweepDeadLockCandidates(await canonicalizeConfigPath(configPath), {
      staleMs: CONFIG_LOCK_STALE_MS,
      signal,
    });
    for (const removed of sweep.removed) {
      log.info(
        `removed a dead owner's config lock candidate: ${path.basename(removed.path)} (owner ${describeLockOwner(removed.owner)})`,
      );
    }
    for (const kept of sweep.kept) {
      log.warn(
        `kept a config lock candidate (${kept.reason}): ${path.basename(kept.path)} (owner ${kept.owner ? describeLockOwner(kept.owner) : "unknown"})`,
      );
    }
  } catch (error) {
    // Stopped by the gateway's close (`gateway/boot-jobs.ts`), not failed.
    if (signal?.aborted) {
      throw error;
    }
    log.warn(`config lock candidate sweep failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
