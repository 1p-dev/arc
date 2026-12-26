import { createHash } from "node:crypto";
import { isHarnessSessionRow } from "../acp/runtime/session-meta.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  buildStaleWaitNoticeText,
  groupStaleWaitAlerts,
  STALE_WAIT_AGE_MS,
  STALE_WAIT_MAX_AGE_MS,
  STALE_WAIT_SCAN_LIMIT,
  STALE_WAIT_SWEEP_INTERVAL_MS,
  type StaleWaitSessionState,
} from "../agents/stale-wait-check.js";
import { getJournalDb, runJournalDbWrite } from "../journal/database.js";
import {
  filterStillLatestOpenWaitEntryIds,
  markStaleWaitsFlagged,
  readAgedSessionOrTaskWaits,
  type AgedNamedWait,
} from "../journal/open-waits.js";
import { inWriteTransaction } from "../journal/write-entry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { registerMaintenanceJob } from "./maintenance-scheduler.js";
import { OPEN_WAIT_TYPE } from "./open-wait-check.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

/**
 * Periodic gateway sweep for aged `session` and `task` journal waits with no
 * time set (`agents/stale-wait-check.ts`). Queries only `idx_journal_entries_status`
 * over `[now - 7d, now - 4h]` (LIMIT 200) and performs O(1) session lookups only
 * for matched waits, never walking all sessions.
 */

export const STALE_WAIT_EVENTS = {
  flagged: "stale-wait-flagged",
  failed: "stale-wait-sweep-failed",
} as const;

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/stale-wait"), "stale-wait");
  return taggedLog;
}

export type StaleWaitSessionMeta = StaleWaitSessionState;

export type StaleWaitNoticeOrigin = {
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
};

export type StaleWaitSweepDeps = {
  now: () => number;
  readAgedWaits: (nowMs: number) => AgedNamedWait[];
  readSession: (sessionKey: string) => StaleWaitSessionMeta | undefined;
  deliver: (params: DeliverSessionInputParams) => Promise<void>;
  markFlagged: (entries: ReadonlyArray<{ entryId: number; sessionKey: string }>, at: number) => Promise<void>;
  /** Computes the immutable-ceiling notice origin for `sessionKey` narrowed by `sourceSessionKeys`. */
  resolveOrigin?: (params: {
    sessionKey: string;
    sourceSessionKeys?: readonly string[];
  }) => Promise<StaleWaitNoticeOrigin>;
  /** Re-checks which candidate `entryIds` are still their task's latest open wait right before delivery. */
  filterStillOpen?: (entryIds: readonly number[]) => readonly number[];
};

export type StaleWaitSweepSummary = {
  candidates: number;
  deliveredTurns: number;
  flaggedEntries: number;
};

function defaultReadSession(sessionKey: string): StaleWaitSessionMeta | undefined {
  try {
    const loaded = loadSessionEntry(sessionKey);
    if (!loaded.entry) {
      return undefined;
    }
    const trashed = Boolean(
      loaded.entry.sessionId && isChatGenerationTrashed(loaded.canonicalKey, loaded.entry.sessionId),
    );
    return {
      canonicalKey: loaded.canonicalKey,
      row: loaded.entry,
      trashed,
    };
  } catch {
    return undefined;
  }
}

export function gatewayStaleWaitDeps(): StaleWaitSweepDeps {
  return {
    now: Date.now,
    readAgedWaits: (nowMs) =>
      readAgedSessionOrTaskWaits(getJournalDb(), {
        nowMs,
        minAgeMs: STALE_WAIT_AGE_MS,
        maxAgeMs: STALE_WAIT_MAX_AGE_MS,
        limit: STALE_WAIT_SCAN_LIMIT,
      }),
    readSession: defaultReadSession,
    deliver: async (params) => {
      const { deliverSystemSessionInput } = await import("../agents/session-input/system-delivery.runtime.js");
      await deliverSystemSessionInput(params);
    },
    markFlagged: (entries, at) =>
      runJournalDbWrite(() => inWriteTransaction(getJournalDb(), (db) => markStaleWaitsFlagged(db, { entries, at }))),
    resolveOrigin: async ({ sessionKey, sourceSessionKeys }) => {
      const { runtimeNoticeOriginForSession } = await import("../agents/turn-origin.js");
      return runtimeNoticeOriginForSession({ sessionKey, sourceSessionKeys });
    },
    filterStillOpen: (entryIds) => filterStillLatestOpenWaitEntryIds(getJournalDb(), entryIds),
  };
}

function batchIdempotencyKey(recipientKey: string, waits: readonly AgedNamedWait[]): string {
  const ids = waits.map((wait) => wait.entryId).toSorted((a, b) => a - b);
  const digest = createHash("sha256")
    .update(JSON.stringify([recipientKey, ids]))
    .digest("base64url")
    .slice(0, 22);
  return `stale-wait:${digest}`;
}

/**
 * Runs one sweep pass: finds aged unflagged `session`/`task` waits, groups them
 * per live recipient (`lead` and `operator`), delivers one `open-wait` turn per
 * recipient, and marks only entries whose recipients all succeeded. Never throws.
 */
export async function sweepStaleJournalWaits(
  deps: StaleWaitSweepDeps = gatewayStaleWaitDeps(),
): Promise<StaleWaitSweepSummary> {
  const empty: StaleWaitSweepSummary = { candidates: 0, deliveredTurns: 0, flaggedEntries: 0 };
  try {
    const nowMs = deps.now();
    const candidates = deps.readAgedWaits(nowMs);
    if (candidates.length === 0) {
      return empty;
    }
    const sessionCache = new Map<string, StaleWaitSessionMeta | undefined>();
    const readSession = (key: string): StaleWaitSessionMeta | undefined => {
      const lower = key.trim().toLowerCase();
      if (!sessionCache.has(lower)) {
        sessionCache.set(lower, deps.readSession(key));
      }
      return sessionCache.get(lower);
    };

    const { batches, recipientsByEntry } = groupStaleWaitAlerts({ waits: candidates, readSession });
    if (batches.length === 0) {
      return { candidates: candidates.length, deliveredTurns: 0, flaggedEntries: 0 };
    }

    const deliveredByEntry = new Map<number, Set<string>>();
    const supersededEntryIds = new Set<number>();
    let deliveredTurns = 0;
    for (const batch of batches) {
      try {
        let originStamp: (StaleWaitNoticeOrigin & { originRecorded: true }) | undefined;
        if (deps.resolveOrigin) {
          try {
            const resolved = await deps.resolveOrigin({
              sessionKey: batch.recipientKey,
              sourceSessionKeys: batch.waits.map((wait) => wait.sessionKey),
            });
            originStamp = { ...resolved, originRecorded: true };
          } catch {
            // Origin lookup failed: fail closed as outside rather than falling back to the chat's last turn.
            originStamp = { originRecorded: true };
          }
        }
        let liveWaits = batch.waits;
        if (deps.filterStillOpen) {
          const stillOpen = new Set(deps.filterStillOpen(batch.waits.map((wait) => wait.entryId)));
          liveWaits = [];
          for (const wait of batch.waits) {
            if (stillOpen.has(wait.entryId)) {
              liveWaits.push(wait);
            } else {
              supersededEntryIds.add(wait.entryId);
            }
          }
          if (liveWaits.length === 0) {
            continue;
          }
        }
        const quotesHarnessWait = liveWaits.some((wait) => {
          const writer = readSession(wait.sessionKey);
          return (
            isHarnessSessionRow(wait.sessionKey, writer?.row) ||
            (writer !== undefined && isHarnessSessionRow(writer.canonicalKey, writer.row))
          );
        });
        await deps.deliver({
          sessionKey: batch.recipientKey,
          idempotencyKey: batchIdempotencyKey(batch.recipientKey, liveWaits),
          input: {
            kind: "system",
            type: OPEN_WAIT_TYPE,
            ...(originStamp?.origin ? { origin: originStamp.origin } : {}),
            ...(originStamp?.scheduledJobs ? { scheduledJobs: originStamp.scheduledJobs } : {}),
            ...(originStamp?.scheduledJobMakers ? { scheduledJobMakers: originStamp.scheduledJobMakers } : {}),
            text: buildStaleWaitNoticeText({ role: batch.role, waits: liveWaits, nowMs }),
            rollupKey: `stale-wait:${batch.recipientKey}`,
            modelContextLimit: 1,
            data: {
              to: batch.role,
              staleWait: true,
              ...(originStamp?.originRecorded ? { originRecorded: true } : {}),
              ...(quotesHarnessWait ? { ownerAuthorityWithheld: true } : {}),
              entryIds: liveWaits.map((wait) => wait.entryId),
              taskIds: liveWaits.map((wait) => wait.taskId),
              uiMessage: `Stale journal wait${liveWaits.length === 1 ? "" : "s"} (>4h): ${liveWaits.length} task${liveWaits.length === 1 ? "" : "s"}`,
            },
          },
        });
        for (const wait of liveWaits) {
          let deliveredTo = deliveredByEntry.get(wait.entryId);
          if (!deliveredTo) {
            deliveredTo = new Set();
            deliveredByEntry.set(wait.entryId, deliveredTo);
          }
          deliveredTo.add(batch.recipientKey);
        }
        deliveredTurns += 1;
      } catch (error) {
        log().warn(
          { evt: STALE_WAIT_EVENTS.failed, recipient: batch.recipientKey, error: String(error) },
          "failed to deliver stale-wait alert",
        );
      }
    }

    const byEntryId = new Map(candidates.map((wait) => [wait.entryId, wait]));
    const toMark: Array<{ entryId: number; sessionKey: string }> = [];
    for (const [entryId, recipients] of recipientsByEntry) {
      if (supersededEntryIds.has(entryId)) {
        continue;
      }
      const deliveredTo = deliveredByEntry.get(entryId);
      if (deliveredTo && recipients.every((recipient) => deliveredTo.has(recipient))) {
        const wait = byEntryId.get(entryId);
        if (wait) {
          toMark.push({ entryId: wait.entryId, sessionKey: wait.sessionKey });
        }
      }
    }
    if (toMark.length > 0) {
      await deps.markFlagged(toMark, nowMs);
      log().info(
        { evt: STALE_WAIT_EVENTS.flagged, entries: toMark.length, turns: deliveredTurns },
        "flagged stale session/task journal waits",
      );
    }
    return { candidates: candidates.length, deliveredTurns, flaggedEntries: toMark.length };
  } catch (error) {
    log().warn({ evt: STALE_WAIT_EVENTS.failed, error: String(error) }, "stale-wait sweep failed");
    return empty;
  }
}

let unregister: (() => void) | null = null;

/** Registers the periodic stale-wait sweep on the gateway's maintenance scheduler. Idempotent. */
export function registerStaleWaitSweep(): () => void {
  unregister ??= registerMaintenanceJob({
    name: "stale-wait-sweep",
    label: "Stale journal wait sweep",
    description:
      "Flags open session/task journal waits older than 4 hours with no time set to their lead and the operator's chat.",
    intervalMs: STALE_WAIT_SWEEP_INTERVAL_MS,
    run: async () => {
      await sweepStaleJournalWaits();
    },
    onError: (err) => log().warn({ evt: STALE_WAIT_EVENTS.failed, error: String(err) }, "stale-wait sweep job error"),
  });
  const registered = unregister;
  return () => {
    registered();
    if (unregister === registered) {
      unregister = null;
    }
  };
}
