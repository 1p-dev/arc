import { SUBAGENT_ENDED_REASON_COMPLETE, type SubagentLifecycleEndedReason } from "./subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

/**
 * Retention window for settled `cleanup: "keep"` run records in the registry.
 * Matches `MAX_RECENT_MINUTES` (24h) in `subagent-control.ts` and
 * `MAX_RUN_LIFETIME_MS` (24h) in `subagent-registry.ts`: long enough for
 * recent-run listings, follow-up reactivation, and late descendant settlement,
 * while preventing `runs.json` from retaining ended keep-mode runs for ever.
 */
export const ENDED_KEEP_RUN_RETENTION_MS = 24 * 60 * 60_000;

export type DeferredCleanupDecision =
  | {
      kind: "defer-descendants";
      delayMs: number;
    }
  | {
      kind: "give-up";
      reason: "retry-limit" | "expiry";
      retryCount?: number;
    }
  | {
      kind: "retry";
      retryCount: number;
      resumeDelayMs?: number;
    };

export function resolveCleanupCompletionReason(entry: SubagentRunRecord): SubagentLifecycleEndedReason {
  return entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE;
}

function resolveEndedAgoMs(entry: SubagentRunRecord, now: number): number {
  return typeof entry.endedAt === "number" ? now - entry.endedAt : 0;
}

export function resolveDeferredCleanupDecision(params: {
  entry: SubagentRunRecord;
  now: number;
  activeDescendantRuns: number;
  announceExpiryMs: number;
  announceCompletionHardExpiryMs: number;
  maxAnnounceRetryCount: number;
  deferDescendantDelayMs: number;
  resolveAnnounceRetryDelayMs: (retryCount: number) => number;
}): DeferredCleanupDecision {
  const endedAgo = resolveEndedAgoMs(params.entry, params.now);
  const isCompletionMessageFlow = params.entry.expectsCompletionMessage === true;
  const completionHardExpiryExceeded = isCompletionMessageFlow && endedAgo > params.announceCompletionHardExpiryMs;
  if (isCompletionMessageFlow && params.activeDescendantRuns > 0) {
    if (completionHardExpiryExceeded) {
      return { kind: "give-up", reason: "expiry" };
    }
    return { kind: "defer-descendants", delayMs: params.deferDescendantDelayMs };
  }

  const retryCount = (params.entry.announceRetryCount ?? 0) + 1;
  const expiryExceeded = isCompletionMessageFlow ? completionHardExpiryExceeded : endedAgo > params.announceExpiryMs;
  if (retryCount >= params.maxAnnounceRetryCount || expiryExceeded) {
    return {
      kind: "give-up",
      reason: retryCount >= params.maxAnnounceRetryCount ? "retry-limit" : "expiry",
      retryCount,
    };
  }

  return {
    kind: "retry",
    retryCount,
    resumeDelayMs:
      params.entry.expectsCompletionMessage === true ? params.resolveAnnounceRetryDelayMs(retryCount) : undefined,
  };
}

function isRunPending(entry: SubagentRunRecord): boolean {
  return typeof entry.endedAt !== "number" || typeof entry.cleanupCompletedAt !== "number";
}

/**
 * True when an ended `keep`-mode run record has finished post-end cleanup and
 * outlived the retention window. Does not inspect cross-run relationships;
 * callers pruning the registry must use `collectPrunableEndedKeepRunIds`.
 */
export function isEndedKeepRunPastRetention(
  entry: SubagentRunRecord,
  now: number,
  retentionMs: number = ENDED_KEEP_RUN_RETENTION_MS,
): boolean {
  if (entry.cleanup !== "keep" || entry.archiveAtMs) {
    return false;
  }
  if (typeof entry.endedAt !== "number" || typeof entry.cleanupCompletedAt !== "number") {
    return false;
  }
  if (entry.suppressAnnounceReason === "steer-restart") {
    return false;
  }
  const settledAt = Math.max(entry.endedAt, entry.cleanupCompletedAt);
  return now - settledAt >= retentionMs;
}

/**
 * Returns run ids of settled `keep`-mode records eligible for registry-only
 * pruning (never deleting child sessions or transcripts).
 *
 * Preserves any ended `keep` record that is still referenced by a pending run:
 * - direct children of a pending requester run (needed for child completion
 *   findings when the parent announces), and
 * - ancestors of any pending descendant run (needed for descendant traversal
 *   and post-completion announce routing).
 */
export function collectPrunableEndedKeepRunIds(params: {
  runs: ReadonlyMap<string, SubagentRunRecord>;
  now: number;
  retentionMs?: number;
}): string[] {
  const retentionMs = params.retentionMs ?? ENDED_KEEP_RUN_RETENTION_MS;
  const parentKeysByChild = new Map<string, Set<string>>();
  const pendingParentSessionKeys = new Set<string>();
  const ancestorsOfPendingSessionKeys = new Set<string>();
  const ancestorQueue: string[] = [];

  for (const entry of params.runs.values()) {
    const childKey = entry.childSessionKey.trim();
    const requesterKey = entry.requesterSessionKey.trim();
    if (childKey && requesterKey) {
      let parents = parentKeysByChild.get(childKey);
      if (!parents) {
        parents = new Set<string>();
        parentKeysByChild.set(childKey, parents);
      }
      parents.add(requesterKey);
    }
    if (isRunPending(entry)) {
      if (childKey) {
        pendingParentSessionKeys.add(childKey);
      }
      if (requesterKey && !ancestorsOfPendingSessionKeys.has(requesterKey)) {
        ancestorsOfPendingSessionKeys.add(requesterKey);
        ancestorQueue.push(requesterKey);
      }
    }
  }

  for (let i = 0; i < ancestorQueue.length; i += 1) {
    const current = ancestorQueue[i];
    if (!current) {
      continue;
    }
    const parents = parentKeysByChild.get(current);
    if (!parents) {
      continue;
    }
    for (const parent of parents) {
      if (!ancestorsOfPendingSessionKeys.has(parent)) {
        ancestorsOfPendingSessionKeys.add(parent);
        ancestorQueue.push(parent);
      }
    }
  }

  const prunable: string[] = [];
  for (const [runId, entry] of params.runs.entries()) {
    if (!isEndedKeepRunPastRetention(entry, params.now, retentionMs)) {
      continue;
    }
    const requesterKey = entry.requesterSessionKey.trim();
    const childKey = entry.childSessionKey.trim();
    if (requesterKey && pendingParentSessionKeys.has(requesterKey)) {
      continue;
    }
    if (childKey && ancestorsOfPendingSessionKeys.has(childKey)) {
      continue;
    }
    prunable.push(runId);
  }
  return prunable;
}
