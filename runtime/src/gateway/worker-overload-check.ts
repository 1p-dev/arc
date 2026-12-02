import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  decideWorkerOverloadNudge,
  WORKER_OVERLOAD_TYPE,
  type WorkerOverloadReason,
} from "../agents/worker-overload-check.js";
import { updateSessionStoreEntry } from "../config/sessions.js";
import type { SessionEntry, WorkerOverloadNudged } from "../config/sessions/types.js";
import { getJournalDb } from "../journal/database.js";
import { countSessionJournalTasks } from "../journal/open-waits.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { isManagerRole } from "../sessions/session-role.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

/**
 * Gateway hook for proactive worker-overload nudges at a worker's clean run end
 * (`agents/worker-overload-check.ts`). Reads only the worker's own session row,
 * its lead's row, and `idx_journal_entries_session` for that single worker:
 * zero full scans. Never throws.
 */

export const WORKER_OVERLOAD_EVENTS = {
  nudged: "worker-overload-nudged",
  failed: "worker-overload-failed",
} as const;

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/worker-overload"), "worker-overload");
  return taggedLog;
}

export type WorkerOverloadCheckDeps = {
  now: () => number;
  readRow: (sessionKey: string) => SessionEntry | undefined;
  isTrashed: (sessionKey: string, sessionId: string) => boolean;
  countTasks: (sessionKey: string) => number;
  deliver: (params: DeliverSessionInputParams) => Promise<void>;
  markNudged: (sessionKey: string, patch: WorkerOverloadNudged) => Promise<void>;
};

export type WorkerOverloadCheckResult = {
  nudged: boolean;
  reasons: WorkerOverloadReason[];
};

function readSafely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

export function gatewayWorkerOverloadDeps(): WorkerOverloadCheckDeps {
  return {
    now: Date.now,
    readRow: (sessionKey) => readSafely(() => loadSessionEntry(sessionKey).entry, undefined),
    isTrashed: (sessionKey, sessionId) => readSafely(() => isChatGenerationTrashed(sessionKey, sessionId), false),
    countTasks: (sessionKey) => readSafely(() => countSessionJournalTasks(getJournalDb(), sessionKey), 0),
    deliver: async (params) => {
      const { deliverSystemSessionInput } = await import("../agents/session-input/system-delivery.runtime.js");
      await deliverSystemSessionInput(params);
    },
    markNudged: async (sessionKey, patch) => {
      const loaded = loadSessionEntry(sessionKey);
      if (!loaded.entry) {
        return;
      }
      await updateSessionStoreEntry({
        storePath: loaded.storePath,
        sessionKey: loaded.canonicalKey,
        update: async (entry) => ({
          ...entry,
          workerOverloadNudged: { ...entry.workerOverloadNudged, ...patch },
        }),
      });
    },
  };
}

/** Checks one worker whose run just ended cleanly and nudges its lead once per threshold. Never throws. */
export async function checkWorkerOverloadAtRunEnd(
  params: { sessionKey: string; row: SessionEntry },
  deps: WorkerOverloadCheckDeps = gatewayWorkerOverloadDeps(),
): Promise<WorkerOverloadCheckResult> {
  const none: WorkerOverloadCheckResult = { nudged: false, reasons: [] };
  const { sessionKey } = params;
  try {
    const freshRow = deps.readRow(sessionKey) ?? params.row;
    if (isManagerRole(freshRow.role)) {
      return none;
    }
    const leadKey = leadKeyOf(freshRow);
    if (!leadKey) {
      return none;
    }
    const leadRow = deps.readRow(leadKey);
    const hasLiveLead = Boolean(
      leadRow &&
        typeof leadRow.haltedAt !== "number" &&
        !(leadRow.sessionId && deps.isTrashed(leadKey, leadRow.sessionId)),
    );
    if (!hasLiveLead) {
      return none;
    }
    const nowMs = deps.now();
    const taskCount = deps.countTasks(sessionKey);
    const decision = decideWorkerOverloadNudge({
      sessionKey,
      entry: freshRow,
      taskCount,
      hasLiveLead,
      nowMs,
    });
    if (!decision) {
      return none;
    }
    const reasonKey = decision.reasons.join("+");
    await deps.deliver({
      sessionKey: leadKey,
      idempotencyKey: `worker-overload:${sessionKey}:${reasonKey}`,
      input: {
        kind: "system",
        type: WORKER_OVERLOAD_TYPE,
        text: decision.text,
        rollupKey: `worker-overload:${sessionKey}`,
        modelContextLimit: 1,
        data: {
          workerSessionKey: sessionKey,
          reasons: decision.reasons,
          tasks: decision.snapshot.tasks,
          ...(decision.snapshot.usedTokens !== undefined
            ? { usedTokens: decision.snapshot.usedTokens } // secret-scan-ok -- token count
            : {}),
          ...(decision.snapshot.fillPct !== undefined ? { fillPct: decision.snapshot.fillPct } : {}),
          compactions: decision.snapshot.compactions,
          uiMessage: `Worker overloaded (${decision.reasons.join(", ")}): consider a fresh worker for new work`,
        },
      },
    });
    await deps.markNudged(sessionKey, decision.patch);
    log().info(
      {
        evt: WORKER_OVERLOAD_EVENTS.nudged,
        worker: sessionKey,
        lead: leadKey,
        reasons: decision.reasons,
        tasks: decision.snapshot.tasks,
        used: decision.snapshot.usedTokens,
      },
      "nudged lead about overloaded worker session",
    );
    return { nudged: true, reasons: decision.reasons };
  } catch (error) {
    log().warn(
      { evt: WORKER_OVERLOAD_EVENTS.failed, worker: sessionKey, error: String(error) },
      "could not check worker overload at run end",
    );
    return none;
  }
}
