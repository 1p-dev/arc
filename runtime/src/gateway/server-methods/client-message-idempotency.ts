import fs from "node:fs";
import {
  findRecordedSessionInputOutcome,
  recordSessionInputReceiptIfAbsent,
} from "../../agents/session-input/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { findAnyClientMessageOrIdempotencyKeyInTranscriptTail } from "../../sessions/transcript-idempotency.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { resolveTranscriptPath } from "./chat-transcript-append.js";

const log = createSubsystemLogger("gateway/client-message-idempotency");

export const DUPLICATE_MESSAGE_ID_REASON = "duplicate_message_id";

export type DuplicateClientMessageMatch = {
  matchedId: string;
  matchedEntryId?: string;
  source: "receipt" | "queued" | "transcript";
};

function normalizeUniqueValues(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function duplicateMessageIdErrorShape() {
  return errorShape(ErrorCodes.INVALID_REQUEST, "duplicate message id", {
    details: { reason: DUPLICATE_MESSAGE_ID_REASON },
  });
}

/** Whether a thrown gateway error is that refusal: an earlier message with the same id was accepted. */
export function isDuplicateMessageIdRefusal(err: unknown): boolean {
  return (err as { details?: { reason?: unknown } } | null)?.details?.reason === DUPLICATE_MESSAGE_ID_REASON;
}

export function resolveIdempotencyTranscriptPath(params: {
  sessionId?: string;
  storePath?: string;
  sessionFile?: string;
  agentId?: string;
}): string | undefined {
  if (!params.sessionId?.trim()) {
    return undefined;
  }
  try {
    return (
      resolveTranscriptPath({
        sessionId: params.sessionId,
        storePath: params.storePath,
        sessionFile: params.sessionFile,
        agentId: params.agentId,
      }) ?? undefined
    );
  } catch {
    return undefined;
  }
}

export function recordAcceptedClientMessageIds(params: {
  sessionKey: string;
  candidateIds: readonly (string | undefined)[];
  deliveryId?: string;
  outcome?: "processed" | "dropped";
  completedAt?: number;
}): void {
  const sessionKey = params.sessionKey.trim();
  const ids = normalizeUniqueValues(params.candidateIds);
  if (!sessionKey || ids.length === 0) {
    return;
  }
  try {
    const db = getPlayerOneDb();
    for (const id of ids) {
      recordSessionInputReceiptIfAbsent(db, {
        sessionKey,
        idempotencyKey: id,
        ...(params.deliveryId ? { deliveryId: params.deliveryId } : {}),
        ...(params.outcome ? { outcome: params.outcome } : {}),
        ...(params.completedAt !== undefined ? { completedAt: params.completedAt } : {}),
      });
    }
  } catch (error) {
    log.warn(
      `evt=client-message-receipt-write-failed session=${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Checks durable SQLite receipts/queue (`session_input_receipts` +
 * `session_input_queue`) and the bounded 1 MiB transcript tail for any repeat
 * client message ID / idempotency key on the session. Backfills a durable
 * receipt if a pre-fix repeat is discovered only in the transcript tail.
 * Callers that reconcile dropped durable deliveries (`chat.appendMessage`) can
 * pass `allowDroppedReceipt: true` so `"dropped"` receipts flow through to the
 * queue's idempotent `{ status: "dropped" }` response instead of being refused
 * as already delivered.
 */
export async function findDuplicateClientMessageId(params: {
  sessionKey: string;
  aliasSessionKeys?: readonly (string | undefined)[];
  candidateIds: readonly (string | undefined)[];
  transcriptPath?: string;
  allowDroppedReceipt?: boolean;
}): Promise<DuplicateClientMessageMatch | undefined> {
  const sessionKeys = normalizeUniqueValues([params.sessionKey, ...(params.aliasSessionKeys ?? [])]);
  const ids = normalizeUniqueValues(params.candidateIds);
  if (sessionKeys.length === 0 || ids.length === 0) {
    return undefined;
  }
  const canonicalSessionKey = sessionKeys[0];

  try {
    const db = getPlayerOneDb();
    for (const key of sessionKeys) {
      for (const id of ids) {
        const outcome = findRecordedSessionInputOutcome(db, key, id);
        if (outcome === "queued") {
          return { matchedId: id, source: "queued" };
        }
        if (outcome === "processed" || (outcome === "dropped" && !params.allowDroppedReceipt)) {
          return { matchedId: id, source: "receipt" };
        }
      }
    }
  } catch (error) {
    log.warn(
      `evt=client-message-receipt-read-failed session=${canonicalSessionKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const transcriptPath = params.transcriptPath?.trim();
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    const matched = await findAnyClientMessageOrIdempotencyKeyInTranscriptTail(transcriptPath, ids);
    if (matched) {
      recordAcceptedClientMessageIds({ sessionKey: canonicalSessionKey, candidateIds: [matched.matchedId] });
      return {
        matchedId: matched.matchedId,
        matchedEntryId: matched.entryId,
        source: "transcript",
      };
    }
  }

  return undefined;
}
