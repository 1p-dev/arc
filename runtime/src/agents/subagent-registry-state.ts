import {
  indexRunsByChildSessionFromRuns,
  indexRunsByControllerFromRuns,
  pickLatestRunForChildSession,
} from "./subagent-registry-queries.js";
import {
  loadSubagentRegistryFromDisk,
  loadSubagentRegistryFromDiskShared,
  saveSubagentRegistryToDisk,
} from "./subagent-registry.store.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function persistSubagentRunsToDisk(runs: Map<string, SubagentRunRecord>) {
  try {
    saveSubagentRegistryToDisk(runs);
  } catch {
    // ignore persistence failures
  }
}

export function restoreSubagentRunsFromDisk(params: { runs: Map<string, SubagentRunRecord>; mergeOnly?: boolean }) {
  const restored = loadSubagentRegistryFromDisk();
  if (restored.size === 0) {
    return 0;
  }
  let added = 0;
  for (const [runId, entry] of restored.entries()) {
    if (!runId || !entry) {
      continue;
    }
    if (params.mergeOnly && params.runs.has(runId)) {
      continue;
    }
    params.runs.set(runId, entry);
    added += 1;
  }
  return added;
}

export function getSubagentRunsSnapshotForRead(
  inMemoryRuns: Map<string, SubagentRunRecord>,
): Map<string, SubagentRunRecord> {
  const merged = new Map<string, SubagentRunRecord>();
  if (shouldReadPersistedRuns()) {
    try {
      // Persisted state lets other worker processes observe active runs.
      for (const [runId, entry] of loadSubagentRegistryFromDisk().entries()) {
        merged.set(runId, entry);
      }
    } catch {
      // Ignore disk read failures and fall back to local memory.
    }
  }
  for (const [runId, entry] of inMemoryRuns.entries()) {
    merged.set(runId, entry);
  }
  return merged;
}

function shouldReadPersistedRuns(): boolean {
  return !(process.env.VITEST || process.env.NODE_ENV === "test");
}

const NO_PERSISTED_RUNS: ReadonlyMap<string, SubagentRunRecord> = new Map();

/**
 * The registry's in-memory runs, with a revision that moves on every change to
 * which runs it holds. Field edits made in place on a record (a run ending) do
 * not move it, so whatever is derived from the revision must read such fields
 * live; the one in-place edit of a linking field (a move's new manager) calls
 * `markChanged` itself.
 */
export class SubagentRunMap extends Map<string, SubagentRunRecord> {
  #revision = 0;
  #stateRevision = 0;

  get revision(): number {
    return this.#revision;
  }

  /** Monotonic revision that also moves on in-place run state changes (start/end/outcome). */
  get stateRevision(): number {
    return this.#stateRevision;
  }

  markChanged(): void {
    this.#revision += 1;
    this.#stateRevision += 1;
  }

  /** Record an in-place run field change without rebuilding the relationship index. */
  markStateChanged(): void {
    this.#stateRevision += 1;
  }

  override set(key: string, value: SubagentRunRecord): this {
    this.#revision += 1;
    this.#stateRevision += 1;
    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const deleted = super.delete(key);
    if (deleted) {
      this.#revision += 1;
      this.#stateRevision += 1;
    }
    return deleted;
  }

  override clear(): void {
    if (this.size > 0) {
      this.#revision += 1;
      this.#stateRevision += 1;
    }
    super.clear();
  }
}

/** Who a run reports to and which run a child session is on, without copying the runs. */
export type SubagentRunRelationshipIndex = {
  /** Runs per controller session key, in map order. Shared: never change these arrays. */
  runsByController: ReadonlyMap<string, readonly SubagentRunRecord[]>;
  /** The getSubagentRunByChildSessionKey rule, decided at lookup from the child's own runs. */
  runByChildSessionKey: SubagentRunLookup;
};

export type SubagentRunLookup = {
  get(childSessionKey: string): SubagentRunRecord | undefined;
};

let relationshipIndexCache: {
  runs: SubagentRunMap;
  revision: number;
  persisted: ReadonlyMap<string, SubagentRunRecord>;
  index: SubagentRunRelationshipIndex;
} | null = null;

/**
 * The relationship index over the merged runs (persisted, then in-memory over
 * them, as `getSubagentRunsSnapshotForRead` merges), built once and kept until
 * the in-memory map's revision moves or the persisted file changes. Before
 * this, every `session_group.get` copied every run and rebuilt both indexes:
 * the cost of a group walk followed the instance's whole run history, not the
 * group. The persisted half is the store's own cache, whose identity changes
 * exactly when the file does.
 */
export function getSubagentRunRelationshipIndexForRead(inMemoryRuns: SubagentRunMap): SubagentRunRelationshipIndex {
  let persisted = NO_PERSISTED_RUNS;
  if (shouldReadPersistedRuns()) {
    try {
      persisted = loadSubagentRegistryFromDiskShared();
    } catch {
      // Ignore disk read failures and fall back to local memory.
    }
  }
  const cached = relationshipIndexCache;
  if (
    cached &&
    cached.runs === inMemoryRuns &&
    cached.revision === inMemoryRuns.revision &&
    cached.persisted === persisted
  ) {
    return cached.index;
  }
  const merged = new Map(persisted);
  for (const [runId, entry] of inMemoryRuns) {
    merged.set(runId, entry);
  }
  const runsByChild = indexRunsByChildSessionFromRuns(merged);
  const index: SubagentRunRelationshipIndex = {
    runsByController: indexRunsByControllerFromRuns(merged),
    runByChildSessionKey: {
      get: (childSessionKey) => pickLatestRunForChildSession(runsByChild.get(childSessionKey)),
    },
  };
  relationshipIndexCache = { runs: inMemoryRuns, revision: inMemoryRuns.revision, persisted, index };
  return index;
}

let stateRevisionTracker: {
  runs: SubagentRunMap;
  stateRevision: number;
  persisted: ReadonlyMap<string, SubagentRunRecord>;
  version: number;
} | null = null;

/**
 * Cheap monotonic version over both in-memory subagent-run state mutations and
 * the persisted `runs.json` cache identity, so callers caching derived views
 * (such as `session_group.get`) invalidate immediately on any run lifecycle
 * transition without re-scanning the registry.
 */
export function getSubagentRunStateRevisionForRead(inMemoryRuns: SubagentRunMap): number {
  let persisted = NO_PERSISTED_RUNS;
  if (shouldReadPersistedRuns()) {
    try {
      persisted = loadSubagentRegistryFromDiskShared();
    } catch {
      // Ignore disk read failures and fall back to local memory.
    }
  }
  const tracked = stateRevisionTracker;
  if (
    tracked &&
    tracked.runs === inMemoryRuns &&
    tracked.stateRevision === inMemoryRuns.stateRevision &&
    tracked.persisted === persisted
  ) {
    return tracked.version;
  }
  const nextVersion = (tracked?.version ?? 0) + 1;
  stateRevisionTracker = {
    runs: inMemoryRuns,
    stateRevision: inMemoryRuns.stateRevision,
    persisted,
    version: nextVersion,
  };
  return nextVersion;
}
