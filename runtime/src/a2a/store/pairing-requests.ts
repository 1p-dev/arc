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
import { recordFailedPairingAttempt } from "../../infra/pairing-attempts.js";
import { pruneUnapprovedA2aPeers } from "./peers.js";
import { db, type Row, rowToPairingRequest } from "./rows.js";
import type { A2aPairingRequest } from "./types.js";

/**
 * Read a request, treating anything past its expiry as absent.
 *
 * The prune is a side effect of the read, exactly as the device-code store
 * prunes on load: a caller that asks about an expired request gets the same
 * answer as one that invented an id, and no code path has to remember to sweep
 * before it checks.
 */
export function getA2aPairingRequest(requestId: string, now: () => number = Date.now): A2aPairingRequest | null {
  const row = db().prepare("SELECT * FROM a2a_pairing_requests WHERE request_id = ?").get(requestId) as
    | Row
    | undefined;
  const request = row ? rowToPairingRequest(row) : null;
  return request && request.expiresAtMs > now() ? request : null;
}

/** Every live request, oldest first. Expired rows are left out, not shown as expired. */
export function listA2aPairingRequests(filter?: {
  direction?: A2aGrantDirection;
  now?: () => number;
}): A2aPairingRequest[] {
  const at = (filter?.now ?? Date.now)();
  const rows = db().prepare("SELECT * FROM a2a_pairing_requests ORDER BY created_at ASC").all() as Row[];
  return rows.flatMap((row) => {
    const request = rowToPairingRequest(row);
    if (!request || request.expiresAtMs <= at) {
      return [];
    }
    return filter?.direction && request.direction !== filter.direction ? [] : [request];
  });
}

export async function createA2aPairingRequest(params: {
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
  codeHash: string;
  /** The salt the commitment was computed with, and the derivation's HKDF salt. */
  codeSalt?: string;
  /** The requester's commitment, on the owner's row. */
  sasCommitment?: string;
  /** This side's ephemeral private key, cleared once the code is derived. */
  sasPrivateKeyPem?: string;
  /** The REQUESTING side's return address, from the signed request body. */
  returnOrigin?: string;
  /** Requesting side only: the code its human reads out. */
  code?: string;
  /** Requesting side only: the id the owner assigned. */
  remoteRequestId?: string;
  expiresAtMs: number;
  now?: () => number;
}): Promise<A2aPairingRequest> {
  const now = (params.now ?? Date.now)();
  const requestId = crypto.randomUUID();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_pairing_requests
           (request_id, direction, grantee_peer_id, publication_id, code_hash, code_salt,
            sas_commitment, sas_private, return_origin, code, remote_request_id, attempts, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        requestId,
        params.direction,
        params.granteePeerId,
        params.publicationId,
        params.codeHash,
        params.codeSalt ?? null,
        params.sasCommitment ?? null,
        params.sasPrivateKeyPem ?? null,
        params.returnOrigin ?? null,
        params.code ?? null,
        params.remoteRequestId ?? null,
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
    ...(params.codeSalt ? { codeSalt: params.codeSalt } : {}),
    ...(params.sasCommitment ? { sasCommitment: params.sasCommitment } : {}),
    ...(params.sasPrivateKeyPem ? { sasPrivateKeyPem: params.sasPrivateKeyPem } : {}),
    ...(params.returnOrigin ? { returnOrigin: params.returnOrigin } : {}),
    holdsCode: Boolean(params.code),
    remoteRequestId: params.remoteRequestId,
    attempts: 0,
    createdAtMs: now,
    expiresAtMs: params.expiresAtMs,
  };
}

/**
 * THE ONE READ THAT RETURNS THE CODE.
 *
 * Every other read answers `holdsCode` and nothing more. This exists so the
 * secret has exactly one door, and `readOutgoingPairingCode` -- the human-only
 * call -- is the only thing on the other side of it. Before this the plaintext
 * was on the row type, so three call sites had to remember to strip it and
 * nothing stopped a fourth.
 */
export function readA2aPairingRequestCode(requestId: string, now: () => number = Date.now): string | null {
  const request = getA2aPairingRequest(requestId, now);
  if (!request) {
    return null;
  }
  const row = db().prepare("SELECT code FROM a2a_pairing_requests WHERE request_id = ?").get(requestId) as
    | { code?: unknown }
    | undefined;
  return typeof row?.code === "string" && row.code ? row.code : null;
}

/**
 * Write the derived code onto a request and drop the ephemeral key with it.
 *
 * The requester stores the plaintext, because its person has to read it out;
 * the owner stores the salted hash, because its person types it and the row
 * must not be worth stealing. Both clear `sas_private`: the exchange is over
 * and the key has no life beyond it.
 */
export async function settleA2aSasDerivation(params: {
  requestId: string;
  codeHash: string;
  /** Requester side only. */
  code?: string;
}): Promise<void> {
  await runEasyDbWrite(() =>
    db()
      .prepare("UPDATE a2a_pairing_requests SET code_hash = ?, code = ?, sas_private = NULL WHERE request_id = ?")
      .run(params.codeHash, params.code ?? null, params.requestId),
  );
}

export async function deleteA2aPairingRequest(requestId: string): Promise<void> {
  await runEasyDbWrite(() => db().prepare("DELETE FROM a2a_pairing_requests WHERE request_id = ?").run(requestId));
}

/**
 * Charge a wrong code to a request, and say whether that was its last.
 *
 * The rule is `recordFailedPairingAttempt`, shared with the device-code flow;
 * only the store differs. A burn DELETES the row, so the next attempt finds
 * nothing and cannot tell "you used them all" from "no such request".
 */
export async function chargeFailedA2aPairingAttempt(params: {
  request: A2aPairingRequest;
  maxAttempts: number;
}): Promise<"burned" | "counted"> {
  const outcome = recordFailedPairingAttempt({
    attempts: params.request.attempts,
    maxAttempts: params.maxAttempts,
  });
  if (outcome.kind === "burn") {
    await deleteA2aPairingRequest(params.request.requestId);
    return "burned";
  }
  await runEasyDbWrite(() =>
    db()
      .prepare("UPDATE a2a_pairing_requests SET attempts = ? WHERE request_id = ?")
      .run(outcome.attempts, params.request.requestId),
  );
  return "counted";
}

/**
 * Drop every request past its expiry. An expired request must read as absent.
 *
 * And the peer rows it stranded. The route creates a peer row for whoever asks,
 * because a request points at one; a row nobody approved, with no grant and no
 * request left, is the write an unauthenticated caller was able to leave behind
 * for good.
 *
 * ITS PRODUCTION CALLER IS `infra/db-maintenance/maintenance-pass.ts`, the
 * hourly pass the job orchestrator's tick drives. That is worth naming here,
 * because for a while this function and `pruneUnapprovedA2aPeers` had NO
 * production caller at all: the test that claimed to prove pruning called the
 * prune itself, so in a running instance every unauthenticated probe left a
 * permanent `a2a_peers` row and no expired request was ever deleted. Expiry is
 * a read-time filter (`getA2aPairingRequest`, `listA2aPairingRequests`) and
 * always was; reclaiming is this, and it only reclaims if something calls it.
 *
 * Counts are returned so the pass can say what it did in its log line. A sweep
 * nobody can see the size of is the shape the first defect took.
 */
export async function pruneExpiredA2aPairingRequests(
  now: () => number = Date.now,
): Promise<{ requests: number; peers: number }> {
  const at = now();
  const result = await runEasyDbWrite(() =>
    db().prepare("DELETE FROM a2a_pairing_requests WHERE expires_at <= ?").run(at),
  );
  const peers = await pruneUnapprovedA2aPeers();
  return { requests: Number((result as { changes?: number } | undefined)?.changes ?? 0), peers };
}
