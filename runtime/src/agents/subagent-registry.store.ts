import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { loadJsonFile, saveJsonFile } from "../infra/json-file.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type PersistedSubagentRegistryVersion = 1 | 2;

type PersistedSubagentRegistryV1 = {
  version: 1;
  runs: Record<string, LegacySubagentRunRecord>;
};

type PersistedSubagentRegistryV2 = {
  version: 2;
  runs: Record<string, PersistedSubagentRunRecord>;
};

type PersistedSubagentRegistry = PersistedSubagentRegistryV1 | PersistedSubagentRegistryV2;

const REGISTRY_VERSION = 2 as const;

type PersistedSubagentRunRecord = SubagentRunRecord;

type LegacySubagentRunRecord = PersistedSubagentRunRecord & {
  announceCompletedAt?: unknown;
  announceHandled?: unknown;
  requesterChannel?: unknown;
  requesterAccountId?: unknown;
};

function resolveSubagentStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PLAYER_ONE_STATE_DIR?.trim();
  if (explicit) {
    return resolveStateDir(env);
  }
  if (env.VITEST || env.NODE_ENV === "test") {
    return path.join(os.tmpdir(), "player-one-test-state", String(process.pid));
  }
  return resolveStateDir(env);
}

export function resolveSubagentRegistryPath(): string {
  return path.join(resolveSubagentStateDir(process.env), "subagents", "runs.json");
}

// G1 patch (turn-timing follow-up): getSubagentRunsSnapshotForRead re-reads
// this file on every runtime session-row build (several times per turn), and a
// CPU profile showed the repeated parse of a multi-MB runs.json dominating the
// post-first-token stretch of each turn. Cache the parsed map in a single
// module-level entry validated against the file's mtime + size on every call,
// so any write (this process or another) invalidates on the next read with no
// flush to coordinate. Callers get a fresh Map wrapper per call (entry objects
// shared, same as the in-memory registry) so the cached Map itself cannot be
// structurally mutated.
let diskCache: {
  path: string;
  mtimeMs: number;
  size: number;
  runs: Map<string, SubagentRunRecord>;
} | null = null;

const NO_DISK_RUNS: ReadonlyMap<string, SubagentRunRecord> = new Map();

/** A fresh copy of the persisted runs (callers may change the map). */
export function loadSubagentRegistryFromDisk(): Map<string, SubagentRunRecord> {
  return new Map(loadSubagentRegistryFromDiskShared());
}

/**
 * The persisted runs as the cache holds them, without a copy: the same map
 * object until the file changes, so a caller can key its own derived cache on
 * the identity. Read-only; `loadSubagentRegistryFromDisk` is the copy to change.
 */
export function loadSubagentRegistryFromDiskShared(): ReadonlyMap<string, SubagentRunRecord> {
  const pathname = resolveSubagentRegistryPath();
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(pathname, { throwIfNoEntry: false });
  } catch {
    stat = undefined;
  }
  if (!stat) {
    diskCache = null;
    return NO_DISK_RUNS;
  }
  if (diskCache && diskCache.path === pathname && diskCache.mtimeMs === stat.mtimeMs && diskCache.size === stat.size) {
    return diskCache.runs;
  }
  const raw = loadJsonFile(pathname);
  if (!raw || typeof raw !== "object") {
    return NO_DISK_RUNS;
  }
  const record = raw as Partial<PersistedSubagentRegistry>;
  if (record.version !== 1 && record.version !== 2) {
    return NO_DISK_RUNS;
  }
  const runsRaw = record.runs;
  if (!runsRaw || typeof runsRaw !== "object") {
    return NO_DISK_RUNS;
  }
  const isLegacy = record.version === 1;
  const out = normalizePersistedRuns(Object.entries(runsRaw), isLegacy);
  if (isLegacy && out.size > 0) {
    try {
      saveSubagentRegistryToDisk(out);
    } catch {
      // ignore migration write failures
    }
  }
  // The migration save above bumps the file's mtime past `stat` and caches its
  // own map, so a migrated load is served from that cache on the next call.
  if (!isLegacy || out.size === 0) {
    diskCache = { path: pathname, mtimeMs: stat.mtimeMs, size: stat.size, runs: out };
  }
  return out;
}

/** Each persisted run as a parse of the file gives it: legacy fields migrated, defaults filled. */
function normalizePersistedRuns(
  entries: Iterable<[string, unknown]>,
  isLegacy: boolean,
): Map<string, SubagentRunRecord> {
  const out = new Map<string, SubagentRunRecord>();
  for (const [runId, entry] of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const typed = entry as LegacySubagentRunRecord;
    if (!typed.runId || typeof typed.runId !== "string") {
      continue;
    }
    const legacyCompletedAt =
      isLegacy && typeof typed.announceCompletedAt === "number" ? typed.announceCompletedAt : undefined;
    const cleanupCompletedAt =
      typeof typed.cleanupCompletedAt === "number" ? typed.cleanupCompletedAt : legacyCompletedAt;
    const cleanupHandled =
      typeof typed.cleanupHandled === "boolean"
        ? typed.cleanupHandled
        : isLegacy
          ? Boolean(typed.announceHandled ?? cleanupCompletedAt)
          : undefined;
    const requesterOrigin = normalizeDeliveryContext(
      typed.requesterOrigin ?? {
        channel: typeof typed.requesterChannel === "string" ? typed.requesterChannel : undefined,
        accountId: typeof typed.requesterAccountId === "string" ? typed.requesterAccountId : undefined,
      },
    );
    const {
      announceCompletedAt: _announceCompletedAt,
      announceHandled: _announceHandled,
      requesterChannel: _channel,
      requesterAccountId: _accountId,
      ...rest
    } = typed;
    out.set(runId, {
      ...rest,
      requesterOrigin,
      cleanupCompletedAt,
      cleanupHandled,
      spawnMode: typed.spawnMode === "session" ? "session" : "run",
    });
  }
  return out;
}

export function saveSubagentRegistryToDisk(runs: Map<string, SubagentRunRecord>) {
  const pathname = resolveSubagentRegistryPath();
  const serialized: Record<string, PersistedSubagentRunRecord> = {};
  for (const [runId, entry] of runs.entries()) {
    serialized[runId] = entry;
  }
  const out: PersistedSubagentRegistry = {
    version: REGISTRY_VERSION,
    runs: serialized,
  };
  saveJsonFile(pathname, out);
  // Keep what was just written as the cache, so the next read does not parse
  // the whole file back (runs.json was 3.6 MB on mai). Each entry goes through
  // the parse's own normalisation as a shallow copy, so the cache answers as a
  // parse would. Nested values are shared with the saved records, but every
  // run in this cache is also in the saving process's own map, which a merged
  // read prefers. A failed stat leaves no cache, and the next read parses.
  diskCache = null;
  try {
    const stat = fs.statSync(pathname, { throwIfNoEntry: false });
    if (stat) {
      diskCache = {
        path: pathname,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        runs: normalizePersistedRuns(Object.entries(serialized), false),
      };
    }
  } catch {
    diskCache = null;
  }
}
