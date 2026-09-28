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
import { resolveEasyConfigPath } from "../canon/paths.js";
import { composeAgentsListFromFiles } from "./agent-files.js";
import { ConfigRuntimeRefreshError, readConfigFileSnapshotForWrite, writeConfigFile } from "./io.js";
import type { EasyConfig } from "./types.js";
import {
  type ConfigWriteLease,
  ConfigWriteConflictError,
  DEFAULT_LOCK_TIMEOUT_MS,
  hashConfigSourceRaw,
  withConfigWriteLease,
} from "./write-transaction.js";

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
  held = withConfigWriteLease({ configPath: resolveEasyConfigPath(), timeoutMs, label }, async (lease) => {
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
  return composeAgentsListFromFiles(config as EasyConfig) as T;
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
 * wall on ai.host.example.com from 0.3.258 to 0.3.266 and wrote nothing). A false, or
 * any failure of the unlocked read, takes the locked path as before, and the
 * mutator decides on the fresh locked read.
 */
export async function mutateConfigFile<T>(
  mutator: (config: Record<string, any>) => T | typeof SKIP_WRITE | Promise<T | typeof SKIP_WRITE>,
  opts: {
    lockTimeoutMs?: number;
    label?: string;
    agentFileDeleteIds?: readonly string[];
    agentFileReviveIds?: readonly string[];
    nothingToWrite?: (config: Record<string, any>) => boolean;
  } = {},
): Promise<T | typeof SKIP_WRITE> {
  if (opts.nothingToWrite && (await nothingToWriteUnlocked(opts.nothingToWrite))) {
    return SKIP_WRITE;
  }
  // The transaction's one number. A second default of five seconds here
  // outlived 8e6f5ee96's fix to `acquireConfigLock`, so every boot writer that
  // named no wait of its own still gave up at five (#879: dev-fake).
  const release = await acquireConfigLock(opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS, opts.label);
  let operationError: unknown;
  let writeCompleted = false;
  try {
    const raw = await fs.readFile(resolveEasyConfigPath(), "utf-8");
    // Composed read: in files-only mode the disk file has no agents.list, so
    // the mutator must see the file-backed agents or its existence checks and
    // list edits operate on an empty list.
    const config = composeAgentsIntoConfig(JSON.parse(raw) as Record<string, any>);
    const result = await mutator(config);
    if (result === SKIP_WRITE) {
      return SKIP_WRITE;
    }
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
    const raw = await fs.readFile(resolveEasyConfigPath(), "utf-8");
    return check(composeAgentsIntoConfig(JSON.parse(raw) as Record<string, any>)) === true;
  } catch {
    return false;
  }
}
