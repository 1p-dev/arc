/**
 * Join requests on the owner's side (`share_requests`, D6).
 *
 * One pending request per (share, asker key), held by a partial unique index;
 * a refusal stays as the sticky record for its key and link generation
 * (finding 19); expiry is a state, never a deletion, so the card's lifecycle
 * can fold it.
 */

import type { DatabaseSync } from "node:sqlite";
import { db, type Row } from "../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import { rowToShareRequest, type ShareRequestRecord } from "./store-rows.js";
import type { ShareAgentFacts, ShareProfile, ShareRequestState } from "./types.js";

export type { ShareRequestRecord } from "./store-rows.js";

function requests(rows: Row[]): ShareRequestRecord[] {
  return rows.map(rowToShareRequest).filter((request): request is ShareRequestRecord => request !== null);
}

export function getShareRequest(requestId: string): ShareRequestRecord | null {
  const row = db().prepare("SELECT * FROM share_requests WHERE request_id = ?").get(requestId) as Row | undefined;
  return row ? rowToShareRequest(row) : null;
}

/** The newest request in one state from one key on one share, optionally on one link generation. */
export function findShareRequestByKey(params: {
  shareLocalId: string;
  askerKeyId: string;
  state: ShareRequestState;
  linkGeneration?: number;
}): ShareRequestRecord | null {
  const generation = params.linkGeneration;
  const row = (
    generation === undefined
      ? db()
          .prepare(
            `SELECT * FROM share_requests WHERE share_local_id = ? AND asker_key_id = ? AND state = ?
              ORDER BY created_at DESC LIMIT 1`,
          )
          .get(params.shareLocalId, params.askerKeyId, params.state)
      : db()
          .prepare(
            `SELECT * FROM share_requests
              WHERE share_local_id = ? AND asker_key_id = ? AND state = ? AND link_generation = ?
              ORDER BY created_at DESC LIMIT 1`,
          )
          .get(params.shareLocalId, params.askerKeyId, params.state, generation)
  ) as Row | undefined;
  return row ? rowToShareRequest(row) : null;
}

/**
 * The approved request that put this participant on the roster: its id is the
 * welcome the newcomer's first roster carries, without which a member still
 * `asked` refuses that roster (`verbs.ts`), whoever sends it, the approval's
 * own push or the sweep's retry.
 */
export function findApprovedShareRequestForParticipant(
  shareLocalId: string,
  participantId: string,
): ShareRequestRecord | null {
  const row = db()
    .prepare(
      `SELECT * FROM share_requests WHERE share_local_id = ? AND participant_id = ? AND state = 'approved'
        ORDER BY answered_at DESC LIMIT 1`,
    )
    .get(shareLocalId, participantId) as Row | undefined;
  return row ? rowToShareRequest(row) : null;
}

export function countPendingShareRequests(shareLocalId: string, clientAddress?: string): number {
  const row = (
    clientAddress === undefined
      ? db()
          .prepare("SELECT COUNT(*) AS n FROM share_requests WHERE share_local_id = ? AND state = 'pending'")
          .get(shareLocalId)
      : db()
          .prepare(
            "SELECT COUNT(*) AS n FROM share_requests WHERE share_local_id = ? AND state = 'pending' AND client_address = ?",
          )
          .get(shareLocalId, clientAddress)
  ) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** One share's requests, or the requests of the shares bound to one chat, pending first then newest. */
export function listShareRequests(filter: { shareLocalId?: string; sessionKey?: string } = {}): ShareRequestRecord[] {
  const order = "ORDER BY CASE r.state WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC";
  if (filter.shareLocalId) {
    return requests(
      db()
        .prepare(`SELECT r.* FROM share_requests r WHERE r.share_local_id = ? ${order}`)
        .all(filter.shareLocalId) as Row[],
    );
  }
  if (filter.sessionKey) {
    return requests(
      db()
        .prepare(
          `SELECT r.* FROM share_requests r JOIN shares s ON s.local_id = r.share_local_id
            WHERE s.local_session_key = ? ${order}`,
        )
        .all(filter.sessionKey) as Row[],
    );
  }
  return requests(db().prepare(`SELECT r.* FROM share_requests r ${order}`).all() as Row[]);
}

export type NewShareRequestRow = {
  requestId: string;
  shareLocalId: string;
  linkGeneration: number;
  askerKeyId: string;
  askerPublicKey: string;
  askerAddress: string;
  clientAddress: string | null;
  profile: ShareProfile;
  agent: ShareAgentFacts;
  claimedSender: string | null;
  now: number;
};

/**
 * Insert a pending request, or answer the pending one this key already holds
 * on this share: a repeated ask is the same request (idempotent on the partial
 * unique index). Answers the request id and whether it was new.
 */
export function insertPendingShareRequestInTransaction(
  database: DatabaseSync,
  row: NewShareRequestRow,
): { requestId: string; created: boolean } {
  const held = database
    .prepare(
      "SELECT request_id FROM share_requests WHERE share_local_id = ? AND asker_key_id = ? AND state = 'pending'",
    )
    .get(row.shareLocalId, row.askerKeyId) as { request_id: string } | undefined;
  if (held) {
    return { requestId: held.request_id, created: false };
  }
  database
    .prepare(
      `INSERT INTO share_requests
         (request_id, share_local_id, link_generation, asker_key_id, asker_public_key, asker_address, client_address,
          profile_json, agent_json, claimed_sender, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(
      row.requestId,
      row.shareLocalId,
      row.linkGeneration,
      row.askerKeyId,
      row.askerPublicKey,
      row.askerAddress,
      row.clientAddress,
      JSON.stringify(row.profile),
      JSON.stringify(row.agent),
      row.claimedSender,
      row.now,
      row.now,
    );
  return { requestId: row.requestId, created: true };
}

/**
 * Move a PENDING request to an answer. Conditional on `pending`, so two
 * answers racing cannot both land; the client address is cleared with it.
 */
export function answerShareRequestInTransaction(
  database: DatabaseSync,
  requestId: string,
  answer: { state: "approved" | "refused" | "expired"; participantId?: string; now: number },
): boolean {
  const result = database
    .prepare(
      `UPDATE share_requests
          SET state = ?, participant_id = COALESCE(?, participant_id), client_address = NULL,
              answered_at = ?, updated_at = ?
        WHERE request_id = ? AND state = 'pending'`,
    )
    .run(answer.state, answer.participantId ?? null, answer.now, answer.now, requestId);
  return Number(result.changes ?? 0) === 1;
}

/** Expire every pending request of a share (rotation, end, expiry); answers the ids it expired. */
export function expirePendingShareRequestsInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  now: number,
): string[] {
  const ids = (
    database
      .prepare("SELECT request_id FROM share_requests WHERE share_local_id = ? AND state = 'pending'")
      .all(shareLocalId) as Array<{ request_id: string }>
  ).map((row) => row.request_id);
  for (const id of ids) {
    answerShareRequestInTransaction(database, id, { state: "expired", now });
  }
  return ids;
}

/** Refusals owed a delivery attempt: refused, not settled, under the attempt cap (finding 21). */
export function listOwedShareRefusals(maxAttempts: number): ShareRequestRecord[] {
  return requests(
    db()
      .prepare(
        `SELECT * FROM share_requests
          WHERE state = 'refused' AND refusal_settled_at IS NULL AND refusal_attempts < ?
          ORDER BY answered_at`,
      )
      .all(maxAttempts) as Row[],
  );
}

/** Count one refusal attempt; settled ends the owe whatever the outcome. */
export async function recordShareRefusalAttempt(
  requestId: string,
  outcome: { settled: boolean; now: number },
): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_requests
            SET refusal_attempts = MIN(refusal_attempts + 1, 2),
                refusal_settled_at = CASE WHEN ? THEN ? ELSE refusal_settled_at END,
                updated_at = ?
          WHERE request_id = ? AND state = 'refused'`,
      )
      .run(outcome.settled ? 1 : 0, outcome.now, outcome.now, requestId),
  );
}
