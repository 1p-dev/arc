/**
 * Read-modify-write of the live config for callers that hold a mutator, not a
 * write snapshot: acquire the shared config write lease, read the FRESH file,
 * compose the file-backed agents into it so the mutator sees the real roster,
 * apply the mutator, and persist through the one write transaction
 * (`writeConfigFile`: CAS baseline, validation, agent-file staging, atomic
 * replace, backup ring, in-process runtime refresh).
 *
 * The config is one JSON document and `agents.list` is an array, so two
 * concurrent read-modify-write cycles silently drop each other's changes
 * (last writer wins; arrays are replaced wholesale, never merged by id). Not
 * theoretical: a model issuing 14 parallel `agent_create` calls in one message
 * lost 13 of 15 agents from the config while every call reported created:true
 * (2026-06-11). Every mutation of the live config that starts from a mutator
 * goes through `mutateConfigFile`, or holds `acquireConfigLock` around its own
 * read and write when it owns a validation and backup flow of its own.
 */

import fs from "node:fs/promises";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { composeAgentsListFromFiles } from "./agent-files.js";
import {
  collectChangedPaths,
  ConfigRuntimeRefreshError,
  readConfigFileSnapshotForWrite,
  writeConfigFile,
} from "./io.js";
import type { PlayerOneConfig } from "./types.js";
import {
  type ConfigWriteLease,
  ConfigWriteConflictError,
  DEFAULT_LOCK_TIMEOUT_MS,
  hashConfigSourceRaw,
  isConfigWriteConflictError,
  withConfigWriteLease,
} from "./write-transaction.js";

const log = createSubsystemLogger("config/mutate");

export type ConfigLockRelease = (() => Promise<void>) & { readonly lease: ConfigWriteLease };

function persistedLockFinalizationError(cause: unknown): Error & {
  code: "CONFIG_RUNTIME_REFRESH_FAILED";
  persisted: true;
} {
  return Object.assign(
    new Error("Config was written and persisted, but the outer config lock could not be finalized.", { cause }),
    {
      name: "ConfigRuntimeRefreshError",
      code: "CONFIG_RUNTIME_REFRESH_FAILED" as const,
      persisted: true as const,
    },
  );
}

/**
 * The shared config write lease as a callable release. The transaction owns
 * the one process-global FIFO and the ownership-safe cross-process protocol;
 * this wrapper carries the exact lease so a deliberately nested core writer
 * (`writeConfigFile` with `configWriteLease`) recognises the holder, while
 * independent writers still contend.
 */
export async function acquireConfigLock(
  // The transaction's own default, not a second number: the boot writers come
  // through here, and one of them still gave up at five seconds on the first
  // 0.3.220 boot after the transaction had moved to fifteen.
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  label = "config-write",
): Promise<ConfigLockRelease> {
  let signalRelease!: () => void;
  let resolveReady!: (release: ConfigLockRelease) => void;
  let rejectReady!: (error: unknown) => void;
  const released = new Promise<void>((resolve) => {
    signalRelease = resolve;
  });
  const ready = new Promise<ConfigLockRelease>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let held!: Promise<void>;
  held = withConfigWriteLease({ configPath: resolvePlayerOneConfigPath(), timeoutMs, label }, async (lease) => {
    let didRelease = false;
    const release = Object.assign(
      async () => {
        if (didRelease) {
          return;
        }
        didRelease = true;
        signalRelease();
        await held;
      },
      { lease },
    ) as ConfigLockRelease;
    resolveReady(release);
    await released;
  });
  void held.catch(rejectReady);
  return await ready;
}

/** Return this from a mutateConfigFile mutator to abort without writing. */
export const SKIP_WRITE: unique symbol = Symbol("skip-config-write");

/**
 * Merge per-agent registration files into a raw disk-read config: the
 * runtime's own compose (file wins by id, in place; file-only agents appended
 * sorted by id; a file-only agent whose explicit agentDir collides with another
 * agent's is skipped, as the runtime skips it). Every read of the raw file
 * that consumes `agents.list` passes through this: in files-only mode the
 * on-disk config has no list, so a raw read sees zero agents. Tolerates the
 * null config a hook context may hand over -- throwing here turns into a
 * silently-swallowed fallback.
 */
export function composeAgentsIntoConfig<T extends Record<string, any> | null>(config: T): T {
  if (config == null) {
    return config;
  }
  return composeAgentsListFromFiles(config as PlayerOneConfig) as T;
}

/**
 * Atomically read-modify-write the live config: acquire the lock, read the
 * FRESH file from disk, apply `mutator` to it, persist via `writeConfigFile`
 * (atomic write + in-process runtime snapshot refresh, so the running gateway
 * sees the change without a restart -- the config-file watcher does not fire
 * on k8s volumes). The fresh read inside the lock is what makes concurrent
 * mutations safe: never pass in a config object read before the lock was held.
 *
 * The mutator may return SKIP_WRITE to abort (nothing is written); any other
 * return value is passed through. Throws on lock timeout, unreadable config,
 * or write failure -- including ConfigRuntimeRefreshError when the file was
 * written but the live snapshot refresh failed (callers that treat that as
 * soft-success can match /runtime snapshot refresh failed/ on the message).
 *
 * `nothingToWrite`, when given, is asked first on an UNLOCKED read of the
 * same composed view: true returns SKIP_WRITE without taking the lock at all.
 * For an idempotent boot writer whose answer is almost always "already done"
 * (`tools-denied`, the skills enablement, the legacy model key cleanup): a
 * lock acquisition is a chain of file operations, at boot each of them waits
 * its turn on a loop the other boot steps are holding, and the boot's writers
 * queue behind one another for the lock (`tools-denied` spent 7 to 11 s of
 * wall on tenant-1a2b3c4e from 0.3.258 to 0.3.266 and wrote nothing). A false, or
 * any failure of the unlocked read, takes the locked path as before, and the
 * mutator decides on the fresh locked read.
 *
 * A LOST COMPARE-AND-SWAP IS RETRIED HERE, by applying the mutator again. The
 * lock keeps every cooperating writer out between the read and the write, so
 * what can still move the file is a writer that does not take it (a hand edit,
 * an older tool, a migration writing an agent file directly). The transaction
 * then refuses and has written nothing, and the mutation is re-run on a fresh
 * read: the mutator sees the other writer's change and decides again, which is
 * never a replay of the bytes that lost. Bounded (`CONFIG_MUTATION_ATTEMPTS`),
 * the first re-run at once and the rest after a short jittered pause; the last
 * refusal is thrown. So a mutator must be safe to run more than once, as every
 * one already had to be: it runs against whatever the file holds when the lock
 * is taken, and a later call is indistinguishable from a re-run.
 *
 * ONLY WHEN THE TWO CHANGES ARE INDEPENDENT. If the other writer changed a key
 * this mutation changed too (the same path, or one inside the other), that is
 * a genuine conflict and it is refused without running the mutator again: a
 * re-run would put this write's value over theirs, which is the loss the
 * compare-and-swap exists to report.
 *
 * `signal` cancels a mutation that has not started: it is checked on entry,
 * once the lock is held (before the read and the mutator) and before each
 * re-run, and an aborted signal rejects with its reason and writes nothing.
 * It never interrupts the mutator or the write once they have begun under the
 * lock, so a cancelled mutation leaves the old file or the new one, never half
 * of one. The gateway's boot writers pass the gateway's close signal here
 * (`gateway/boot-jobs.ts`): a writer that waited out a restart on the lock
 * would otherwise write into the next boot's config.
 */
export async function mutateConfigFile<T>(
  mutator: (config: Record<string, any>) => T | typeof SKIP_WRITE | Promise<T | typeof SKIP_WRITE>,
  opts: MutateConfigFileOptions = {},
): Promise<T | typeof SKIP_WRITE> {
  opts.signal?.throwIfAborted();
  if (opts.nothingToWrite && (await nothingToWriteUnlocked(opts.nothingToWrite))) {
    return SKIP_WRITE;
  }
  let lostAttempt: MutationAttempt | null = null;
  for (let lost = 0; ; ) {
    opts.signal?.throwIfAborted();
    const attempt: MutationAttempt = {};
    try {
      return await mutateConfigFileOnce(mutator, opts, lostAttempt, attempt);
    } catch (error) {
      if (!isLostCompareAndSwap(error) || SAME_KEY_REFUSALS.has(error as object)) {
        throw error;
      }
      lostAttempt = attempt;
      lost += 1;
      if (lost >= CONFIG_MUTATION_ATTEMPTS) {
        throw error;
      }
      const pauseMs = conflictPauseMs(lost);
      log.warn(
        `${opts.label ?? "config-write"} lost the config compare-and-swap (${error instanceof Error ? error.message : String(error)}); ` +
          `nothing was written, re-reading and applying the change again (attempt ${lost + 1} of ${CONFIG_MUTATION_ATTEMPTS}` +
          `${pauseMs > 0 ? `, after ${pauseMs} ms` : ""})`,
      );
      if (pauseMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, pauseMs));
      }
    }
  }
}

type MutateConfigFileOptions = {
  lockTimeoutMs?: number;
  label?: string;
  /**
   * Read when the write is made, after the mutator has run, so a mutator that
   * decides an id on the fresh config can fill the array in place
   * (`dev-fake`, the A2A import registration). A re-run must reset it.
   */
  agentFileDeleteIds?: readonly string[];
  agentFileReviveIds?: readonly string[];
  nothingToWrite?: (config: Record<string, any>) => boolean;
  /** Cancels the mutation before it starts writing; see `mutateConfigFile`. */
  signal?: AbortSignal;
};

/**
 * How many times a mutation is applied before a lost compare-and-swap is
 * reported. Four: under the lock a loss needs a writer from outside it, and
 * one that wins three fresh reads in a row is contention the caller should
 * hear about rather than wait out.
 */
export const CONFIG_MUTATION_ATTEMPTS = 4;

/** Nothing before the first re-read; after that a short pause, jittered so two losers do not collide again. */
function conflictPauseMs(lost: number): number {
  if (lost <= 1) {
    return 0;
  }
  return 25 * lost + Math.floor(Math.random() * 50 * lost);
}

/**
 * A refusal that changed nothing. `persisted` is the transaction's own mark of
 * a write that did land (a refresh or lock finalisation failed after it); that
 * one must never be applied again.
 */
function isLostCompareAndSwap(error: unknown): boolean {
  return isConfigWriteConflictError(error) && (error as { persisted?: unknown }).persisted !== true;
}

/** What one attempt read and what its mutator made of it, kept for the next attempt to compare against. */
type MutationAttempt = { read?: Record<string, unknown>; wrote?: Record<string, unknown> };

/** Refusals that are the answer, not a race to run again. */
const SAME_KEY_REFUSALS = new WeakSet<object>();

/** True when `path` is `ancestor` or lies inside it. */
function isAtOrInside(path: string, ancestor: string): boolean {
  return path === ancestor || ancestor === "" || path.startsWith(`${ancestor}.`) || path.startsWith(`${ancestor}[`);
}

/**
 * A path the lost attempt changed that the config has since changed under it,
 * or null when the two sets of changes touch different keys.
 */
function changedUnderLostAttempt(lost: MutationAttempt, fresh: Record<string, unknown>): string | null {
  if (!lost.read || !lost.wrote) {
    return null;
  }
  const ours = new Set<string>();
  collectChangedPaths(lost.read, lost.wrote, "", ours);
  const theirs = new Set<string>();
  collectChangedPaths(lost.read, fresh, "", theirs);
  for (const mine of ours) {
    for (const other of theirs) {
      if (isAtOrInside(mine, other) || isAtOrInside(other, mine)) {
        return mine;
      }
    }
  }
  return null;
}

async function mutateConfigFileOnce<T>(
  mutator: (config: Record<string, any>) => T | typeof SKIP_WRITE | Promise<T | typeof SKIP_WRITE>,
  opts: MutateConfigFileOptions,
  lostAttempt: MutationAttempt | null,
  attempt: MutationAttempt,
): Promise<T | typeof SKIP_WRITE> {
  // The transaction's one number. A second default of five seconds here
  // outlived 8e6f5ee96's fix to `acquireConfigLock`, so every boot writer that
  // named no wait of its own still gave up at five (#879: dev-fake).
  const release = await acquireConfigLock(opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS, opts.label);
  let operationError: unknown;
  let writeCompleted = false;
  try {
    // The lock can take seconds to come round at boot, and the caller may have
    // been cancelled while it waited: the last point at which nothing has begun.
    opts.signal?.throwIfAborted();
    // A config that does not exist yet is the empty one, and this write creates
    // it, as `writeConfigFile` does for a first write (the CLI on a fresh home).
    // Only a MISSING file: an empty or unreadable one still fails here, because
    // writing a mutation of nothing over it would replace what recovery can
    // restore from the backups.
    let raw: string;
    let missing = false;
    try {
      raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        throw error;
      }
      raw = "";
      missing = true;
    }
    // Composed read: in files-only mode the disk file has no agents.list, so
    // the mutator must see the file-backed agents or its existence checks and
    // list edits operate on an empty list.
    const config = composeAgentsIntoConfig((missing ? {} : JSON.parse(raw)) as Record<string, any>);
    if (lostAttempt) {
      const clash = changedUnderLostAttempt(lostAttempt, config);
      if (clash !== null) {
        const refusal = new ConfigWriteConflictError(
          `another writer changed ${clash || "the config"} while this write was changing it; nothing was written.`,
        );
        SAME_KEY_REFUSALS.add(refusal);
        throw refusal;
      }
    }
    // Kept only to compare with if this attempt loses. A copy, because the
    // mutator changes `config` in place.
    attempt.read = structuredClone(config);
    const result = await mutator(config);
    if (result === SKIP_WRITE) {
      return SKIP_WRITE;
    }
    attempt.wrote = config;
    // The write baseline only when there is a write. It is the full validated
    // snapshot (includes, env references, plugin schemas), and it used to be
    // read before the mutator on every call, so every writer that found
    // nothing to do paid for a validation it never used, under the lock.
    // Taken after the mutator, it must still describe the bytes the mutator
    // read: the lock keeps other writers out, and an edit made outside it in
    // between is refused here as the write would refuse one after the baseline.
    const baseline = await readConfigFileSnapshotForWrite();
    if (baseline.snapshot.hash !== hashConfigSourceRaw(raw)) {
      throw new ConfigWriteConflictError(
        "Config changed while the mutation was prepared; reload the config and retry.",
      );
    }
    await writeConfigFile(config, {
      ...baseline.writeOptions,
      configWriteLease: release.lease,
      agentFileDeleteIds: opts.agentFileDeleteIds,
      agentFileReviveIds: opts.agentFileReviveIds,
      // The label already names this write on the lock; carry it to the
      // `Config overwrite:` line so an unexpected boot write says who made it
      // instead of leaving the reader to guess from the neighbouring log lines.
      writerLabel: opts.label,
    });
    writeCompleted = true;
    return result;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try {
      await release();
    } catch (error) {
      // Do not let a late outer-unlock failure turn a durable nested write
      // into a raw ECOMPROMISED error that invites the caller to write again.
      if (operationError === undefined) {
        // The runtime refresh runs after the lock is released and surfaces
        // here, from the release (`deferUntilConfigWriteLeaseReleased`). It is
        // the same persisted-but-not-live failure the write used to throw, and
        // callers read it by its message.
        if (error instanceof ConfigRuntimeRefreshError) {
          // oxlint-disable-next-line no-unsafe-finally -- guarded on `operationError === undefined`, so no original error is replaced.
          throw error;
        }
        if (writeCompleted) {
          // oxlint-disable-next-line no-unsafe-finally -- guarded on `operationError === undefined`, so no original error is replaced.
          throw persistedLockFinalizationError(error);
        }
        // oxlint-disable-next-line no-unsafe-finally -- same guard: the try succeeded, so this is the only error there is.
        throw error;
      }
    }
  }
}

/** The unlocked half of `nothingToWrite`: any failure means "ask under the lock". */
async function nothingToWriteUnlocked(check: (config: Record<string, any>) => boolean): Promise<boolean> {
  try {
    const raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
    return check(composeAgentsIntoConfig(JSON.parse(raw) as Record<string, any>)) === true;
  } catch {
    return false;
  }
}
