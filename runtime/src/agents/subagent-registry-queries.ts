import type { DeliveryContext } from "../utils/delivery-context.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function resolveControllerSessionKey(entry: SubagentRunRecord): string {
  return entry.controllerSessionKey?.trim() || entry.requesterSessionKey;
}

export function findRunIdsByChildSessionKeyFromRuns(
  runs: Map<string, SubagentRunRecord>,
  childSessionKey: string,
): string[] {
  const key = childSessionKey.trim();
  if (!key) {
    return [];
  }
  const runIds: string[] = [];
  for (const [runId, entry] of runs.entries()) {
    if (entry.childSessionKey === key) {
      runIds.push(runId);
    }
  }
  return runIds;
}

export function listRunsForRequesterFromRuns(
  runs: Map<string, SubagentRunRecord>,
  requesterSessionKey: string,
  options?: {
    requesterRunId?: string;
  },
): SubagentRunRecord[] {
  const key = requesterSessionKey.trim();
  if (!key) {
    return [];
  }

  const requesterRunId = options?.requesterRunId?.trim();
  const requesterRun = requesterRunId ? runs.get(requesterRunId) : undefined;
  const requesterRunMatchesScope = requesterRun && requesterRun.childSessionKey === key ? requesterRun : undefined;
  const lowerBound = requesterRunMatchesScope?.startedAt ?? requesterRunMatchesScope?.createdAt;
  const upperBound = requesterRunMatchesScope?.endedAt;

  return [...runs.values()].filter((entry) => {
    if (entry.requesterSessionKey !== key) {
      return false;
    }
    if (typeof lowerBound === "number" && entry.createdAt < lowerBound) {
      return false;
    }
    if (typeof upperBound === "number" && entry.createdAt > upperBound) {
      return false;
    }
    return true;
  });
}

export function listRunsForControllerFromRuns(
  runs: Map<string, SubagentRunRecord>,
  controllerSessionKey: string,
): SubagentRunRecord[] {
  const key = controllerSessionKey.trim();
  if (!key) {
    return [];
  }
  return [...runs.values()].filter((entry) => resolveControllerSessionKey(entry) === key);
}

/**
 * Single-pass bulk form of listRunsForControllerFromRuns. Session listing used
 * to call the per-key scan once per row, which multiplied a full pass over the
 * runs snapshot by the row count; grouping once keeps per-controller order
 * identical to the per-key filter (both follow map iteration order).
 */
export function indexRunsByControllerFromRuns(
  runs: ReadonlyMap<string, SubagentRunRecord>,
): Map<string, SubagentRunRecord[]> {
  const byController = new Map<string, SubagentRunRecord[]>();
  for (const entry of runs.values()) {
    const key = resolveControllerSessionKey(entry);
    if (!key) {
      continue;
    }
    const bucket = byController.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      byController.set(key, [entry]);
    }
  }
  return byController;
}

/**
 * Single-pass bulk form of the getSubagentRunByChildSessionKey selection rule:
 * per child key, the latest active run (no endedAt, max createdAt), else the
 * latest ended run (max createdAt). Keep this in lockstep with that function.
 */
export function indexLatestRunByChildSessionFromRuns(
  runs: Map<string, SubagentRunRecord>,
): Map<string, SubagentRunRecord> {
  const latestActive = new Map<string, SubagentRunRecord>();
  const latestEnded = new Map<string, SubagentRunRecord>();
  for (const entry of runs.values()) {
    const key = entry.childSessionKey;
    if (!key) {
      continue;
    }
    const target = typeof entry.endedAt !== "number" ? latestActive : latestEnded;
    const current = target.get(key);
    if (!current || entry.createdAt > current.createdAt) {
      target.set(key, entry);
    }
  }
  const result = new Map<string, SubagentRunRecord>(latestEnded);
  for (const [key, entry] of latestActive) {
    result.set(key, entry);
  }
  return result;
}

/**
 * Every run per child session key, in map order. The structural half of the
 * child lookup: which run is "latest" depends on `endedAt`, which a run sets in
 * place, so `pickLatestRunForChildSession` decides it at lookup time.
 */
export function indexRunsByChildSessionFromRuns(
  runs: ReadonlyMap<string, SubagentRunRecord>,
): Map<string, SubagentRunRecord[]> {
  const byChild = new Map<string, SubagentRunRecord[]>();
  for (const entry of runs.values()) {
    const key = entry.childSessionKey;
    if (!key) {
      continue;
    }
    const bucket = byChild.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      byChild.set(key, [entry]);
    }
  }
  return byChild;
}

/**
 * The getSubagentRunByChildSessionKey rule over one child's runs: the latest
 * active run (no endedAt, max createdAt), else the latest ended run; the first
 * in map order wins a tie. Keep in lockstep with
 * indexLatestRunByChildSessionFromRuns.
 */
export function pickLatestRunForChildSession(
  bucket: readonly SubagentRunRecord[] | undefined,
): SubagentRunRecord | undefined {
  let latestActive: SubagentRunRecord | undefined;
  let latestEnded: SubagentRunRecord | undefined;
  for (const entry of bucket ?? []) {
    if (typeof entry.endedAt !== "number") {
      if (!latestActive || entry.createdAt > latestActive.createdAt) {
        latestActive = entry;
      }
    } else if (!latestEnded || entry.createdAt > latestEnded.createdAt) {
      latestEnded = entry;
    }
  }
  return latestActive ?? latestEnded;
}

function findLatestRunForChildSession(
  runs: Map<string, SubagentRunRecord>,
  childSessionKey: string,
): SubagentRunRecord | undefined {
  const key = childSessionKey.trim();
  if (!key) {
    return undefined;
  }
  let latest: SubagentRunRecord | undefined;
  for (const entry of runs.values()) {
    if (entry.childSessionKey !== key) {
      continue;
    }
    if (!latest || entry.createdAt > latest.createdAt) {
      latest = entry;
    }
  }
  return latest;
}

export function resolveRequesterForChildSessionFromRuns(
  runs: Map<string, SubagentRunRecord>,
  childSessionKey: string,
): {
  requesterSessionKey: string;
  requesterOrigin?: DeliveryContext;
} | null {
  const latest = findLatestRunForChildSession(runs, childSessionKey);
  if (!latest) {
    return null;
  }
  return {
    requesterSessionKey: latest.requesterSessionKey,
    requesterOrigin: latest.requesterOrigin,
  };
}

export function shouldIgnorePostCompletionAnnounceForSessionFromRuns(
  runs: Map<string, SubagentRunRecord>,
  childSessionKey: string,
): boolean {
  const latest = findLatestRunForChildSession(runs, childSessionKey);
  return Boolean(
    latest &&
    latest.spawnMode !== "session" &&
    typeof latest.endedAt === "number" &&
    typeof latest.cleanupCompletedAt === "number" &&
    latest.cleanupCompletedAt >= latest.endedAt,
  );
}

export function countActiveRunsForSessionFromRuns(
  runs: Map<string, SubagentRunRecord>,
  controllerSessionKey: string,
): number {
  const key = controllerSessionKey.trim();
  if (!key) {
    return 0;
  }

  const pendingDescendantCache = new Map<string, number>();
  const pendingDescendantCount = (sessionKey: string) => {
    if (pendingDescendantCache.has(sessionKey)) {
      return pendingDescendantCache.get(sessionKey) ?? 0;
    }
    const pending = countPendingDescendantRunsInternal(runs, sessionKey);
    pendingDescendantCache.set(sessionKey, pending);
    return pending;
  };

  let count = 0;
  for (const entry of runs.values()) {
    if (resolveControllerSessionKey(entry) !== key) {
      continue;
    }
    if (typeof entry.endedAt !== "number") {
      count += 1;
      continue;
    }
    if (pendingDescendantCount(entry.childSessionKey) > 0) {
      count += 1;
    }
  }
  return count;
}

function forEachDescendantRun(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
  visitor: (runId: string, entry: SubagentRunRecord) => void,
): boolean {
  const root = rootSessionKey.trim();
  if (!root) {
    return false;
  }
  const pending = [root];
  const visited = new Set<string>([root]);
  for (let index = 0; index < pending.length; index += 1) {
    const requester = pending[index];
    if (!requester) {
      continue;
    }
    for (const [runId, entry] of runs.entries()) {
      if (entry.requesterSessionKey !== requester) {
        continue;
      }
      visitor(runId, entry);
      const childKey = entry.childSessionKey.trim();
      if (!childKey || visited.has(childKey)) {
        continue;
      }
      visited.add(childKey);
      pending.push(childKey);
    }
  }
  return true;
}

export function countActiveDescendantRunsFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
): number {
  let count = 0;
  if (
    !forEachDescendantRun(runs, rootSessionKey, (_runId, entry) => {
      if (typeof entry.endedAt !== "number") {
        count += 1;
      }
    })
  ) {
    return 0;
  }
  return count;
}

function countPendingDescendantRunsInternal(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
  excludeRunId?: string,
): number {
  const excludedRunId = excludeRunId?.trim();
  let count = 0;
  if (
    !forEachDescendantRun(runs, rootSessionKey, (runId, entry) => {
      const runEnded = typeof entry.endedAt === "number";
      const cleanupCompleted = typeof entry.cleanupCompletedAt === "number";
      if ((!runEnded || !cleanupCompleted) && runId !== excludedRunId) {
        count += 1;
      }
    })
  ) {
    return 0;
  }
  return count;
}

export function countPendingDescendantRunsFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
): number {
  return countPendingDescendantRunsInternal(runs, rootSessionKey);
}

export function countPendingDescendantRunsExcludingRunFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
  excludeRunId: string,
): number {
  return countPendingDescendantRunsInternal(runs, rootSessionKey, excludeRunId);
}

export function listDescendantRunsForRequesterFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
): SubagentRunRecord[] {
  const descendants: SubagentRunRecord[] = [];
  if (
    !forEachDescendantRun(runs, rootSessionKey, (_runId, entry) => {
      descendants.push(entry);
    })
  ) {
    return [];
  }
  return descendants;
}

// A small tolerance absorbs registration/clock races: a genuine descendant is
// registered (createdAt/startedAt = Date.now()) just after the run captured its
// own runStartedAt, but could land marginally before it. 2s is far below any
// stale-orphan age, so the window can never re-admit a prior-run zombie.
const RUN_SCOPE_TOLERANCE_MS = 2_000;

/**
 * True when this descendant run was started at/after the current run began.
 * `startedAt` is optional on the record, so fall back to `createdAt` (the same
 * idiom the cron interim-ack guard uses in cron/isolated-agent/run.ts). Used to
 * exclude orphaned records left by PRIOR runs so a stale `endedAt:null` zombie
 * cannot wedge a new run's active-descendant wait/count.
 */
function descendantStartedSince(entry: SubagentRunRecord, runStartedAt: number): boolean {
  const start = typeof entry.startedAt === "number" ? entry.startedAt : entry.createdAt;
  return typeof start === "number" && start >= runStartedAt - RUN_SCOPE_TOLERANCE_MS;
}

export function countActiveDescendantRunsSinceFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
  runStartedAt: number,
): number {
  let count = 0;
  if (
    !forEachDescendantRun(runs, rootSessionKey, (_runId, entry) => {
      if (typeof entry.endedAt !== "number" && descendantStartedSince(entry, runStartedAt)) {
        count += 1;
      }
    })
  ) {
    return 0;
  }
  return count;
}

export function listActiveDescendantRunsSinceFromRuns(
  runs: Map<string, SubagentRunRecord>,
  rootSessionKey: string,
  runStartedAt: number,
): SubagentRunRecord[] {
  const descendants: SubagentRunRecord[] = [];
  if (
    !forEachDescendantRun(runs, rootSessionKey, (_runId, entry) => {
      if (typeof entry.endedAt !== "number" && descendantStartedSince(entry, runStartedAt)) {
        descendants.push(entry);
      }
    })
  ) {
    return [];
  }
  return descendants;
}

/**
 * True when a run record was never marked ended AND is so old it must belong to
 * a dead process: it started before this runtime process booted and has outlived
 * any plausible run. Used by the registry self-heal reaper to mark cross-restart
 * orphans ended, so a stale `endedAt:null` record stops counting as an "active
 * descendant" and wedging finalisers that wait on them.
 *
 * A run started by the current process (start >= processStartMs) is never stale
 * here, so a genuinely live in-process wait can never be reaped. The lifetime cap
 * is the load-bearing safety: it sits far above any legitimate run, so even a
 * cross-process record can only be reaped once it is implausibly old.
 */
export function isStaleNeverEndedRun(
  entry: SubagentRunRecord,
  params: { now: number; processStartMs: number; maxLifetimeMs: number },
): boolean {
  if (typeof entry.endedAt === "number") {
    return false;
  }
  const start = typeof entry.startedAt === "number" ? entry.startedAt : entry.createdAt;
  if (typeof start !== "number" || !Number.isFinite(start)) {
    return false;
  }
  return start < params.processStartMs && params.now - start > params.maxLifetimeMs;
}
