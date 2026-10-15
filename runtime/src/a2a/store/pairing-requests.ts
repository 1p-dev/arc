/**
 * Pairing-request rows: the pending thing a human is about to approve.
 *
 * Both sides of a pairing keep a row here and they hold different things. The
 * REQUESTER's row (direction `import`) holds the SECRET its own person copies
 * out to the other person, and the id the owner assigned, because that is what
 * it quotes when it asks whether a human has approved yet. The OWNER's row
 * (direction `export`) never holds the secret in any form: it holds the asking
 * side's PROOF of knowledge of it, and after approval its own
 * (`../pairing/proof.ts`). A proxy that logged a body, or anything that read
 * this table, learned a MAC under a 150-bit key and nothing it can approve
 * anything with.
 *
 * The OWNER's row is bound to the exact peer, publication and direction, which
 * is what stops two simultaneous opposite-direction requests confirming one
 * another. The REQUESTER's row names no publication at all: it holds what the
 * link's installation CLAIMED (`A2aPairingClaimedOwner`), and that becomes a
 * peer row and a publication row only in the claim that verified the owner's
 * proof. A stranger's unsigned reply names nothing in this database but the
 * request it answered.
 * Expiry is a deletion, never a flag: an expired request has to read exactly
 * like a request that never existed.
 */

import crypto from "node:crypto";
import type { A2aGrantDirection } from "../../canon/a2a-grant-state.js";
import { recordFailedPairingAttempt } from "../../infra/pairing-attempts.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { pruneUnapprovedA2aPeers } from "./peers.js";
import { db, type Row, rowToPairingRequest } from "./rows.js";
import type { A2aPairingClaimedOwner, A2aPairingRequest } from "./types.js";

/**
 * Read a request, treating anything past its expiry as absent.
 *
 * The prune is a side effect of the read, exactly as the device-code store
 * prunes on load: a caller that asks about an expired request gets the same
 * answer as one that invented an id, and no code path has to remember to sweep
 * before it checks.
 */
export function getA2aPairingRequest(requestId: string, now: () => number = Date.now): A2aPairingRequest | null {
  const row = db().prepare("SELECT * FROM a2a_pairing_requests WHERE request_id = ?").get(requestId) as Row | undefined;
  const request = row ? rowToPairingRequest(row) : null;
  return request && request.expiresAtMs > now() ? request : null;
}

/**
 * Every PENDING request, oldest first. Expired rows are left out, not shown as
 * expired.
 *
 * AND SO ARE CONSUMED ONES. Under pairing wire 4 an approved request keeps its
 * row until it expires, holding the owner's proof for the asking side to fetch.
 * That row has exactly one reader, the status route, which reads it by id
 * (`getA2aPairingRequest`). To everything that lists -- the Requests tab, the
 * tool, the dedup of a repeated request -- it is a request that is over, and
 * leaving that to each caller to remember is how a spent request ends up on a
 * page with a box to type a code into.
 */
export function listA2aPairingRequests(filter?: {
  direction?: A2aGrantDirection;
  now?: () => number;
}): A2aPairingRequest[] {
  const at = (filter?.now ?? Date.now)();
  const rows = db().prepare("SELECT * FROM a2a_pairing_requests ORDER BY created_at ASC").all() as Row[];
  return rows.flatMap((row) => {
    const request = rowToPairingRequest(row);
    if (!request || request.expiresAtMs <= at || request.ownerProof) {
      return [];
    }
    return filter?.direction && request.direction !== filter.direction ? [] : [request];
  });
}

export async function createA2aPairingRequest(params: {
  direction: A2aGrantDirection;
  granteePeerId: string;
  /** Owner side: the publication asked for. Empty on the asking side, which holds `claimed`. */
  publicationId: string;
  /** Asking side only: what the link's installation claimed, unproved. */
  claimed?: A2aPairingClaimedOwner;
  /** The REQUESTING side's return address, from the signed request body. */
  returnOrigin?: string;
  /** Requesting side only: the secret its own person copies out. */
  code?: string;
  /** Requesting side only: the id the owner assigned. */
  remoteRequestId?: string;
  expiresAtMs: number;
  now?: () => number;
}): Promise<A2aPairingRequest> {
  const now = (params.now ?? Date.now)();
  const requestId = crypto.randomUUID();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        // `code_hash` is a wire 3 column, NOT NULL and unused: see
        // `ensureA2aPairingProofColumns` in `player-one-db/schema.ts`.
        `INSERT INTO a2a_pairing_requests
           (request_id, direction, grantee_peer_id, publication_id, code_hash,
            return_origin, code, remote_request_id,
            claimed_origin, claimed_share_token, claimed_host_agent_id, claimed_peer_public_key, claimed_label,
            attempts, created_at, expires_at)
         VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        requestId,
        params.direction,
        params.granteePeerId,
        params.publicationId,
        params.returnOrigin ?? null,
        params.code ?? null,
        params.remoteRequestId ?? null,
        params.claimed?.origin ?? null,
        params.claimed?.shareToken ?? null,
        params.claimed?.hostAgentId ?? null,
        params.claimed?.peerPublicKey ?? null,
        params.claimed?.label ?? null,
        now,
        params.expiresAtMs,
      ),
  );
  return {
    requestId,
    direction: params.direction,
    granteePeerId: params.granteePeerId,
    publicationId: params.publicationId,
    ...(params.claimed ? { claimed: params.claimed } : {}),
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
 * secret has exactly one door, and what is on the other side of it is
 * `pairing/outgoing.ts` alone: the reader that shows it to this side's own
 * person, and the check of the owner's proof. Before this the plaintext was on
 * the row type, so three call sites had to remember to strip it and nothing
 * stopped a fourth.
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
 * OWNER SIDE: keep the asking installation's proof on its pending request.
 *
 * THE LATEST ONE WINS, until approval. Only the key the row is bound to can
 * reach this (the route checks the signature and the peer before it calls), so
 * nobody else can write it; and the asking side mints a fresh secret on every
 * attempt, so the proof that matters is the one for the secret its person is
 * looking at now. Wire 3 kept the FIRST commitment instead, which is what made
 * a lost reply a ten-minute deadlock (the key-binding review's D5).
 *
 * False when there is nothing to write to: no such row, or one an approval has
 * already consumed. An approved row's proofs are never rewritten.
 */
export async function recordA2aPairingRequesterProof(params: { requestId: string; proof: string }): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE a2a_pairing_requests SET requester_proof = ? WHERE request_id = ? AND owner_proof IS NULL")
      .run(params.proof, params.requestId),
  );
  return Number((result as { changes?: number } | undefined)?.changes ?? 0) === 1;
}

/**
 * OWNER SIDE: consume a request by writing this installation's own proof.
 *
 * ONE GUARDED STATEMENT IS THE CONSUMPTION. `owner_proof IS NULL` is in the
 * WHERE, so of two approvals racing on one row exactly one changes it, and a
 * replayed approval changes nothing. The row is not deleted, because the
 * asking side has still to fetch this proof; it is never approvable again, and
 * it goes at its expiry.
 */
export async function consumeA2aPairingRequest(params: { requestId: string; ownerProof: string }): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE a2a_pairing_requests SET owner_proof = ? WHERE request_id = ? AND owner_proof IS NULL")
      .run(params.ownerProof, params.requestId),
  );
  return Number((result as { changes?: number } | undefined)?.changes ?? 0) === 1;
}

export async function deleteA2aPairingRequest(requestId: string): Promise<void> {
  await runPlayerOneDbWrite(() => db().prepare("DELETE FROM a2a_pairing_requests WHERE request_id = ?").run(requestId));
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
  await runPlayerOneDbWrite(() =>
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
  const result = await runPlayerOneDbWrite(() =>
    db().prepare("DELETE FROM a2a_pairing_requests WHERE expires_at <= ?").run(at),
  );
  const peers = await pruneUnapprovedA2aPeers();
  return { requests: Number((result as { changes?: number } | undefined)?.changes ?? 0), peers };
}
