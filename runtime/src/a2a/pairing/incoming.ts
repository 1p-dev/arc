/**
 * The OWNER's half of a pairing: a peer asked to use one of our published
 * agents, and a person decides.
 *
 * The shape is `docs/access.md` steps 2 to 4. The requester's runtime sends a
 * signed request carrying its public key and a COMMITMENT to a code -- never
 * the code, so a proxy that logged the request body learned nothing that lets
 * it approve anything. We record a pending request bound to that exact peer,
 * that exact publication and that direction. A person on the other end reads
 * the code out; a person here types it in; only then is there a grant.
 *
 * Three things this module refuses, and each is a rule from that document:
 *
 *   - A request whose grantee is THIS instance. One owner's two instances is
 *     the self-sharing case the product supports, and those are two instances
 *     with two keys; a single instance importing its own publication is a loop
 *     with nothing on the other end of it.
 *   - Confirmation by anything that is not a person. An agent may prepare,
 *     list and manage, and its scopes do not matter here: the code exists so
 *     that a human on each side agrees out of band, and a tool that can read
 *     or submit one has removed the only step that is not automatic.
 *   - A code that is wrong, late or tried too often, all of them
 *     indistinguishable from each other and from a request that never existed.
 *
 * Recording a peer row is NOT an approval. The row exists so the request can
 * name the key it came from; nothing is granted until a person types the code.
 */

import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import {
  A2A_PAIRING_CODE_MAX_ATTEMPTS,
  A2A_PAIRING_CODE_TTL_MS,
  a2aPairingCodeMatches,
  normalizeA2aPairingCode,
} from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant } from "../store/grants.js";
import {
  chargeFailedA2aPairingAttempt,
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  listA2aPairingRequests,
} from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeer, getA2aPeerByKeyId, upsertA2aPeer } from "../store/peers.js";
import { findA2aPublishedAgent, getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPairingRequest, A2aPeer, A2aPublishedAgent } from "../store/types.js";
import { authorizeA2aPairingConfirmation, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";

export type A2aIncomingRequestFailure =
  /** The key is unreadable, so there is nothing to bind the request to. */
  | "bad_public_key"
  /** Signed by this instance's own key. Not a peer. */
  | "self_peer"
  /** The route named an agent this instance has not published. */
  | "unknown_publication"
  /** This peer already has a live grant for it; there is nothing to approve. */
  | "already_granted"
  /** This instance cannot read its own identity, so it cannot tell self from peer. */
  | "identity_unavailable";

export type A2aIncomingRequestResult =
  | { ok: true; request: A2aPairingRequest; peer: A2aPeer; publication: A2aPublishedAgent; created: boolean }
  | { ok: false; reason: A2aIncomingRequestFailure; detail?: string };

export type RecordIncomingPairingRequestInput = {
  /** Raw Ed25519 public key, base64url, as presented and proved by the signature. */
  requesterPublicKey: string;
  /** Operator-facing name for the peer. Mutable, never identity. */
  requesterLabel?: string;
  /** The local agent the requester addressed, from the ROUTE. */
  hostAgentId: string;
  /** The requester's S256 commitment to the code its human will read out. */
  codeCommitment: string;
  /** The salt that commitment was computed with. Stored, and used again at approval. */
  codeSalt: string;
  now?: () => number;
};

/**
 * Record a pairing request that arrived from a peer.
 *
 * Deduplicating: a peer that retries, or whose first attempt was lost, gets the
 * request it already has rather than a second one. Two pending requests for the
 * same triple would mean two codes, and a person approving the older one after
 * the peer moved on.
 */
export async function recordIncomingPairingRequest(
  input: RecordIncomingPairingRequestInput,
): Promise<A2aIncomingRequestResult> {
  const now = input.now ?? Date.now;

  let keyId: string;
  try {
    keyId = deriveA2aPeerKeyId(input.requesterPublicKey);
  } catch {
    return { ok: false, reason: "bad_public_key" };
  }

  const self = await ensureSelfA2aPeer(now);
  if (!self.ok) {
    return { ok: false, reason: "identity_unavailable", detail: self.detail };
  }
  if (keyId === self.peer.keyId) {
    return { ok: false, reason: "self_peer" };
  }

  const publication = findA2aPublishedAgent(self.peer.peerId, input.hostAgentId);
  if (!publication) {
    return { ok: false, reason: "unknown_publication" };
  }

  // A peer row is a name for a key, not an approval.
  const existingPeer = getA2aPeerByKeyId(keyId);
  const peer =
    existingPeer ??
    (await upsertA2aPeer({ publicKey: input.requesterPublicKey, label: input.requesterLabel, now }));

  if (
    findLiveA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
    })
  ) {
    return { ok: false, reason: "already_granted" };
  }

  const pending = listA2aPairingRequests({ direction: A2A_INCOMING_GRANT_DIRECTION, now }).find(
    (candidate) => candidate.granteePeerId === peer.peerId && candidate.publicationId === publication.publicationId,
  );
  if (pending) {
    return { ok: true, request: pending, peer, publication, created: false };
  }

  // Is this peer already waiting for something? The card is coalesced on that,
  // not on the request: one peer asking after five agents is one thing an
  // operator has to deal with, and five cards is the notification target the
  // independent review measured.
  const alreadyWaiting = listA2aPairingRequests({ direction: A2A_INCOMING_GRANT_DIRECTION, now }).some(
    (candidate) => candidate.granteePeerId === peer.peerId,
  );

  const request = await createA2aPairingRequest({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    codeHash: input.codeCommitment,
    codeSalt: input.codeSalt,
    expiresAtMs: now() + A2A_PAIRING_CODE_TTL_MS,
    now,
  });
  if (!alreadyWaiting) {
    await appendA2aPairingNotice({
      kind: "requested",
      requestId: request.requestId,
      peerLabel: peer.label ?? peer.keyId.slice(0, 12),
      agentLabel: publication.displayName ?? publication.hostAgentId,
      direction: "export",
    });
  }
  return { ok: true, request, peer, publication, created: true };
}

export type A2aApprovalFailure =
  /** A tool tried to confirm. Only a person may. */
  | "human_confirmation_required"
  /** A person, without the scope. */
  | "missing_scope"
  /**
   * No such live request. Deliberately the same answer for an id that never
   * existed, one that expired and one whose attempts ran out.
   */
  | "unknown_request"
  /** Wrong code, and the request survives with one fewer attempt. */
  | "invalid_code"
  /** Wrong code, and that was the last attempt: the request is gone. */
  | "too_many_attempts"
  /** Something granted it between the read and the write. */
  | "already_granted";

export type A2aApprovalResult =
  | { ok: true; grant: A2aGrant; peer: A2aPeer; publication: A2aPublishedAgent }
  | { ok: false; reason: A2aApprovalFailure; scope?: string };

/**
 * Approve a pending request by typing the code the other person read out.
 *
 * WHAT THE REFUSALS DO AND DO NOT HIDE. An expired request, one whose attempts
 * ran out and one that never existed are all `unknown_request`: expiry deletes
 * the row and the last wrong code burns it, so absence is the only state any
 * of them has. What is NOT hidden is live-but-wrong: a wrong code on a real
 * request answers `invalid_code` and on a made-up id `unknown_request`, so the
 * two are distinguishable. That is deliberate -- it is the difference between
 * "you typed it wrong, try again" and "that request is gone, start over", and
 * an operator needs both -- and it is safe here because the caller is already
 * an authenticated person who can list their own requests, and the ids are v4
 * UUIDs. The docstring used to claim otherwise; the independent review of
 * chunks B and C measured the difference.
 *
 * Two orderings below are load-bearing. The authorization check runs BEFORE
 * the attempt is charged, so a model cannot burn a pending request by guessing
 * at it; and the request is consumed before the grant is created, so a retry
 * cannot grant twice.
 */
export async function approveIncomingPairingRequest(input: {
  requestId: string;
  code: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aApprovalResult> {
  const now = input.now ?? Date.now;

  const authorized = authorizeA2aPairingConfirmation(input.caller);
  if (!authorized.ok) {
    return authorized.reason === "missing_scope"
      ? { ok: false, reason: "missing_scope", scope: authorized.scope }
      : { ok: false, reason: "human_confirmation_required" };
  }

  const request = getA2aPairingRequest(input.requestId, now);
  if (!request || request.direction !== A2A_INCOMING_GRANT_DIRECTION) {
    return { ok: false, reason: "unknown_request" };
  }

  const typed = normalizeA2aPairingCode(input.code);
  // A malformed code still costs an attempt. Charging only for well-formed
  // guesses would tell a caller which of its guesses were even the right shape.
  if (!typed || !a2aPairingCodeMatches(typed, request.codeSalt ?? "", request.codeHash)) {
    const outcome = await chargeFailedA2aPairingAttempt({
      request,
      maxAttempts: A2A_PAIRING_CODE_MAX_ATTEMPTS,
    });
    return { ok: false, reason: outcome === "burned" ? "too_many_attempts" : "invalid_code" };
  }

  // Consume the request BEFORE granting: a code is single-use, and a crash
  // between the two must not leave a code that still works against a grant
  // that already exists.
  await deleteA2aPairingRequest(request.requestId);

  const publication = getA2aPublishedAgent(request.publicationId);
  const peer = getA2aPeer(request.granteePeerId);
  if (!publication || !peer) {
    return { ok: false, reason: "unknown_request" };
  }
  if (
    findLiveA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
    })
  ) {
    return { ok: false, reason: "already_granted" };
  }

  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
    now,
  });
  await appendA2aPairingNotice({
    kind: "approved",
    grantId: grant.grantId,
    peerLabel: peer.label ?? peer.keyId.slice(0, 12),
    agentLabel: publication.displayName ?? publication.hostAgentId,
    direction: "export",
  });
  return { ok: true, grant, peer, publication };
}

/** Drop a pending request without granting anything. Management, not confirmation. */
export async function rejectIncomingPairingRequest(input: {
  requestId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<{ ok: true } | { ok: false; reason: "missing_scope" | "unknown_request"; scope?: string }> {
  const now = input.now ?? Date.now;
  const authorized = authorizeA2aPairingConfirmation(input.caller);
  if (!authorized.ok) {
    // Rejecting is as final as approving, so it takes the same authority: an
    // agent that could reject could deny its operator every connection.
    return authorized.reason === "missing_scope"
      ? { ok: false, reason: "missing_scope", scope: authorized.scope }
      : { ok: false, reason: "unknown_request" };
  }
  const request = getA2aPairingRequest(input.requestId, now);
  if (!request || request.direction !== A2A_INCOMING_GRANT_DIRECTION) {
    return { ok: false, reason: "unknown_request" };
  }
  await deleteA2aPairingRequest(request.requestId);
  return { ok: true };
}
