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

import { readdirSync } from "node:fs";
import fs from "node:fs/promises";
import { resolveEasyConfigPath } from "../canon/paths.js";
import { agentFilesMode, readAgentEntryFile, resolveAgentsDir } from "./agent-files.js";
import { readConfigFileSnapshotForWrite, writeConfigFile } from "./io.js";
import { type ConfigWriteLease, withConfigWriteLease } from "./write-transaction.js";

export type ConfigLockRelease = (() => Promise<void>) & { readonly lease: ConfigWriteLease };

function persistedLockFinalizationError(cause: unknown): Error & {
  code: "CONFIG_RUNTIME_REFRESH_FAILED";
  persisted: true;
} {
  return Object.assign(
    new Error(
      "Config was written and persisted, but the outer config lock could not be finalized.",
      { cause },
    ),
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
  timeoutMs = 5000,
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
  held = withConfigWriteLease(
    { configPath: resolveEasyConfigPath(), timeoutMs, label },
    async (lease) => {
      let didRelease = false;
      const release = Object.assign(
        async () => {
          if (didRelease) return;
          didRelease = true;
          signalRelease();
          await held;
        },
        { lease },
      ) as ConfigLockRelease;
      resolveReady(release);
      await released;
    },
  );
  void held.catch(rejectReady);
  return await ready;
}

/** Return this from a mutateConfigFile mutator to abort without writing. */
export const SKIP_WRITE: unique symbol = Symbol("skip-config-write");

function readAgentEntryFilesRaw(): Record<string, any>[] {
  const entries: Record<string, any>[] = [];
  let dirs: import("node:fs").Dirent[];
  try {
    dirs = readdirSync(resolveAgentsDir(), { withFileTypes: true });
  } catch {
    return entries;
  }
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue;
    const agent = readAgentEntryFile(dirent.name);
    if (agent) entries.push(agent as Record<string, any>);
  }
  return entries;
}

/**
 * Merge per-agent registration files into a raw disk-read config (file wins
 * by id, in place; file-only agents appended sorted by id). Every read of the
 * raw file that consumes `agents.list` passes through this: in files-only mode
 * the on-disk config has no list, so a raw read sees zero agents. No-op when
 * the gate is off or no files exist.
 */
export function composeAgentsIntoConfig<T extends Record<string, any> | null>(config: T): T {
  // `== null` catches undefined too -- hook contexts pass configs they may
  // not hold, and throwing here turns into a silently-swallowed fallback.
  if (config == null || agentFilesMode() === "off") return config;
  const files = readAgentEntryFilesRaw();
  if (files.length === 0) return config;
  const byId = new Map(files.map((agent) => [String(agent.id), agent]));
  const list: Record<string, any>[] = Array.isArray(config.agents?.list) ? config.agents.list : [];
  const merged = list.map((entry: Record<string, any>) => {
    const fileEntry = entry?.id ? byId.get(String(entry.id)) : undefined;
    if (fileEntry) {
      byId.delete(String(entry.id));
      return fileEntry;
    }
    return entry;
  });
  merged.push(...[...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id))));
  return { ...config, agents: { ...config.agents, list: merged } } as T;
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
 */
export async function mutateConfigFile<T>(
  mutator: (config: Record<string, any>) => T | typeof SKIP_WRITE | Promise<T | typeof SKIP_WRITE>,
  opts: {
    lockTimeoutMs?: number;
    label?: string;
    agentFileDeleteIds?: readonly string[];
    agentFileReviveIds?: readonly string[];
  } = {},
): Promise<T | typeof SKIP_WRITE> {
  const release = await acquireConfigLock(opts.lockTimeoutMs ?? 5000, opts.label);
  let operationError: unknown;
  let writeCompleted = false;
  try {
    const baseline = await readConfigFileSnapshotForWrite();
    const raw = await fs.readFile(resolveEasyConfigPath(), "utf-8");
    // Composed read: in files-only mode the disk file has no agents.list, so
    // the mutator must see the file-backed agents or its existence checks and
    // list edits operate on an empty list.
    const config = composeAgentsIntoConfig(JSON.parse(raw) as Record<string, any>);
    const result = await mutator(config);
    if (result === SKIP_WRITE) return SKIP_WRITE;
    await writeConfigFile(config, {
      ...baseline.writeOptions,
      configWriteLease: release.lease,
      agentFileDeleteIds: opts.agentFileDeleteIds,
      agentFileReviveIds: opts.agentFileReviveIds,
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
        if (writeCompleted) {
          throw persistedLockFinalizationError(error);
        }
        throw error;
      }
    }
  }
}
