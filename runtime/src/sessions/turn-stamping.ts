import type { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  isExternalUserConversationalCustomMessage,
  isExternalUserConversationalMessage,
  readExternalUserIdempotencyKey,
  readStampedTurnNo,
  stampMessageWithTurn,
} from "./external-user-input.js";
import type { TranscriptBranchReader } from "./transcript-tail-branch.js";

const log = createSubsystemLogger("session-turns");
/**
 * How far back from the leaf a turn allocation looks. It is the ONLY thing the
 * stamp needs from the transcript, which is why `transcript-tail-branch.ts` can
 * serve it from a bounded window instead of a whole-file `SessionManager`:
 * exported so that reader is asked for exactly this many hops and no fewer.
 */
export const TURN_TAIL_ENTRY_LIMIT = 256;

type TurnTail = {
  maxTurnNo: number;
  idempotencySeen: boolean;
  idempotentTurnNo?: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function scanTurnTail(sessionManager: TranscriptBranchReader, idempotencyKey: string | undefined): TurnTail {
  let maxTurnNo = 0;
  try {
    let entry = sessionManager.getLeafEntry();
    for (let seen = 0; entry && seen < TURN_TAIL_ENTRY_LIMIT; seen += 1) {
      const turnNo = readStampedTurnNo(entry);
      if (turnNo !== undefined) {
        maxTurnNo = Math.max(maxTurnNo, turnNo);
      }
      if (idempotencyKey && readExternalUserIdempotencyKey(entry) === idempotencyKey) {
        return {
          maxTurnNo,
          idempotencySeen: true,
          ...(turnNo === undefined ? {} : { idempotentTurnNo: turnNo }),
        };
      }
      const parentId = asRecord(entry)?.parentId;
      entry = typeof parentId === "string" ? sessionManager.getEntry(parentId) : undefined;
    }
  } catch {
    // Allocation remains available from the latch and derived index.
  }
  return { maxTurnNo, idempotencySeen: false };
}

function readLegacyTurnBase(db: DatabaseSync, sessionKey: string): number {
  const session = db.prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(sessionKey) as
    | { sessionId?: unknown }
    | undefined;
  if (typeof session?.sessionId !== "string" || !session.sessionId) {
    return 0;
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
         FROM chat_history_offsets
        WHERE sessionId = ? AND kind = 'message' AND role = 'user'`,
    )
    .get(session.sessionId) as { count?: unknown } | undefined;
  const count = Number(row?.count ?? 0);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function ensureLatchFloor(sessionKey: string, nextTurnNo: number): void {
  if (!Number.isSafeInteger(nextTurnNo) || nextTurnNo <= 0) {
    return;
  }
  try {
    const now = new Date().toISOString();
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_turn_state (sessionKey, nextTurnNo, updatedAt)
         VALUES (?, ?, ?)
         ON CONFLICT(sessionKey) DO UPDATE SET
           nextTurnNo = MAX(session_turn_state.nextTurnNo, excluded.nextTurnNo),
           updatedAt = excluded.updatedAt`,
      )
      .run(sessionKey, nextTurnNo, now);
  } catch (error) {
    log.warn("turn latch floor update failed", {
      sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function allocateTurnNo(params: {
  sessionManager: TranscriptBranchReader;
  sessionKey: string;
  idempotencyKey?: string;
  existingTurnNo?: number;
}): number | undefined {
  const tail = scanTurnTail(params.sessionManager, params.idempotencyKey);
  const reusableTurnNo = params.existingTurnNo ?? tail.idempotentTurnNo;
  if (reusableTurnNo !== undefined) {
    ensureLatchFloor(params.sessionKey, Math.max(reusableTurnNo, tail.maxTurnNo) + 1);
    return reusableTurnNo;
  }
  if (tail.idempotencySeen) {
    return undefined;
  }

  let db: DatabaseSync | undefined;
  let inTransaction = false;
  try {
    db = getPlayerOneDb();
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    const row = db.prepare("SELECT nextTurnNo FROM session_turn_state WHERE sessionKey = ?").get(params.sessionKey) as
      | { nextTurnNo?: unknown }
      | undefined;
    const storedNext = Number(row?.nextTurnNo);
    const nextTurnNo =
      Number.isSafeInteger(storedNext) && storedNext > 0
        ? Math.max(storedNext, tail.maxTurnNo + 1)
        : Math.max(readLegacyTurnBase(db, params.sessionKey) + 1, tail.maxTurnNo + 1, 1);
    if (!Number.isSafeInteger(nextTurnNo) || nextTurnNo >= Number.MAX_SAFE_INTEGER) {
      throw new Error("turn latch exhausted");
    }
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO session_turn_state (sessionKey, nextTurnNo, updatedAt)
       VALUES (?, ?, ?)
       ON CONFLICT(sessionKey) DO UPDATE SET
         nextTurnNo = excluded.nextTurnNo,
         updatedAt = excluded.updatedAt`,
    ).run(params.sessionKey, nextTurnNo + 1, now);
    db.exec("COMMIT");
    inTransaction = false;
    return nextTurnNo;
  } catch (error) {
    if (db && inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure and fail open below.
      }
    }
    log.warn("turn allocation failed; appending input without a turn stamp", {
      sessionKey: params.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export function stampExternalUserMessageTurn(params: {
  /**
   * Anything that can answer "the leaf, and this entry by id" -- a real
   * `SessionManager`, or the bounded tail reader that answers the same walk
   * without parsing the whole transcript (`transcript-tail-branch.ts`).
   */
  sessionManager: TranscriptBranchReader;
  sessionKey?: string;
  message: AgentMessage;
}): AgentMessage {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || !isExternalUserConversationalMessage(params.message)) {
    return params.message;
  }
  const turnNo = allocateTurnNo({
    sessionManager: params.sessionManager,
    sessionKey,
    idempotencyKey: readExternalUserIdempotencyKey(params.message),
    existingTurnNo: readStampedTurnNo(params.message),
  });
  return turnNo === undefined ? params.message : stampMessageWithTurn(params.message, turnNo);
}

export function stampExternalUserCustomMessageTurn(params: {
  sessionManager: TranscriptBranchReader;
  sessionKey?: string;
  customType: string;
  details: unknown;
}): unknown {
  const sessionKey = params.sessionKey?.trim();
  const record = {
    type: "custom_message",
    customType: params.customType,
    details: params.details,
  };
  if (!sessionKey || !isExternalUserConversationalCustomMessage(record)) {
    return params.details;
  }
  const turnNo = allocateTurnNo({
    sessionManager: params.sessionManager,
    sessionKey,
    idempotencyKey: readExternalUserIdempotencyKey(record),
    existingTurnNo: readStampedTurnNo(record),
  });
  if (turnNo === undefined) {
    return params.details;
  }
  return {
    ...asRecord(params.details),
    playerOneTurn: turnNo,
  };
}
