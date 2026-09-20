/**
 * Pairing-request rows: the pending thing a human is about to approve.
 *
 * Both sides of a pairing keep a row here and they hold different things. The
 * OWNER's row (direction `export`) holds only the SHA-256 of the code, so a
 * proxy that logged the request body learned nothing that lets it approve
 * anything. The REQUESTER's row (direction `import`) holds the code itself,
 * because its human has to read it out, and the id the owner assigned, because
 * that is what it quotes when it asks whether a human has approved yet.
 *
 * A row is bound to the exact peer, publication and direction, which is what
 * stops two simultaneous opposite-direction requests confirming one another.
 * Expiry is a deletion, never a flag: an expired request has to read exactly
 * like a request that never existed.
 */

import crypto from "node:crypto";
import type { A2aGrantDirection } from "../../canon/a2a-grant-state.js";
import { runEasyDbWrite } from "../../easy-db/database.js";
import { db, type Row, rowToPairingRequest } from "./rows.js";
import type { A2aPairingRequest } from "./types.js";


export function getA2aPairingRequest(requestId: string): A2aPairingRequest | null {
  const row = db().prepare("SELECT * FROM a2a_pairing_requests WHERE request_id = ?").get(requestId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToPairingRequest(row) : null;
}

export function listA2aPairingRequests(): A2aPairingRequest[] {
  const rows = db()
    .prepare("SELECT * FROM a2a_pairing_requests ORDER BY created_at ASC")
    .all() as Row[];
  return rows.flatMap((row) => {
    const request = rowToPairingRequest(row);
    return request ? [request] : [];
  });
}

export async function createA2aPairingRequest(params: {
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  codeHash: string;
  expiresAtMs: number;
  now?: () => number;
}): Promise<A2aPairingRequest> {
  const now = (params.now ?? Date.now)();
  const requestId = crypto.randomUUID();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_pairing_requests
           (request_id, direction, grantee_peer_id, publication_id, code_hash, attempts, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        requestId,
        params.direction,
        params.granteePeerId,
        params.publicationId,
        params.codeHash,
        now,
        params.expiresAtMs,
      ),
  );
  return {
    requestId,
    direction: params.direction,
    granteePeerId: params.granteePeerId,
    publicationId: params.publicationId,
    codeHash: params.codeHash,
    attempts: 0,
    createdAtMs: now,
    expiresAtMs: params.expiresAtMs,
  };
}

export async function deleteA2aPairingRequest(requestId: string): Promise<void> {
  await runEasyDbWrite(() => db().prepare("DELETE FROM a2a_pairing_requests WHERE request_id = ?").run(requestId));
}

/** Drop every request past its expiry. An expired request must read as absent. */
export async function pruneExpiredA2aPairingRequests(now: () => number = Date.now): Promise<void> {
  const at = now();
  await runEasyDbWrite(() => db().prepare("DELETE FROM a2a_pairing_requests WHERE expires_at <= ?").run(at));
}
