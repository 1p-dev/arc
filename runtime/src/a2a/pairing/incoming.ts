/**
 * The OWNER's half of a pairing: a peer asked to use one of our published
 * agents, and a person decides.
 *
 * The shape is `docs/access.md` steps 2 to 4 under pairing wire 4. The
 * requester's runtime sends a signed request carrying its public key, and then
 * its PROOF that it holds a secret its person is copying to ours
 * (`proof.ts`). The secret itself never reaches this installation over the
 * wire in any form. We record a pending request bound to that exact peer, that
 * exact publication and that direction. A person here enters the secret their
 * friend sent them; it is checked against the stored proof there and then; and
 * only a match makes a grant.
 *
 * Three things this module refuses, and each is a rule from that document:
 *
 *   - A request whose grantee is THIS instance. One owner's two instances is
 *     the self-sharing case the product supports, and those are two instances
 *     with two keys; a single instance importing its own publication is a loop
 *     with nothing on the other end of it.
 *   - Entering the secret by anything that is not a person. An agent may
 *     prepare, list and manage, and its scopes do not matter here: entering it
 *     is the act that admits another installation to an agent of ours, and it
 *     is the one step of a pairing that is always a person's.
 *   - A secret that is wrong, late or tried too often. Wrong includes RIGHT BUT
 *     ENTERED ON THE WRONG ROW: a request from anybody but the friend's own
 *     installation carries a proof over different keys, so the friend's correct
 *     secret fails against it exactly as a typo does, is counted, and grants
 *     nothing.
 *
 * Recording a peer row is NOT an approval. The row exists so the request can
 * name the key it came from; nothing is granted until a person enters the
 * secret.
 */

import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { a2aGranteeLabel } from "../open/types.js";
import { normalizeA2aOrigin } from "../origin.js";
import { A2A_PAIRING_CODE_MAX_ATTEMPTS, A2A_PAIRING_CODE_TTL_MS } from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant } from "../store/grants.js";
import {
  chargeFailedA2aPairingAttempt,
  consumeA2aPairingRequest,
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  listA2aPairingRequests,
  recordA2aPairingRequesterProof,
} from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeer, getA2aPeerByKeyId, upsertA2aPeer } from "../store/peers.js";
import { findA2aPublishedAgentByShareToken, getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPairingRequest, A2aPeer, A2aPublishedAgent } from "../store/types.js";
import { authorizeA2aPairingConfirmation, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";
import {
  a2aPairingProof,
  a2aPairingProofMatches,
  isA2aPairingProofShape,
  type A2aPairingProofTranscript,
} from "./proof.js";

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
  | {
      ok: true;
      request: A2aPairingRequest;
      peer: A2aPeer;
      publication: A2aPublishedAgent;
      created: boolean;
    }
  | { ok: false; reason: A2aIncomingRequestFailure; detail?: string };

export type RecordIncomingPairingRequestInput = {
  /** Raw Ed25519 public key, base64url, as presented and proved by the signature. */
  requesterPublicKey: string;
  /**
   * THE SHARE TOKEN the requester presented, from its SIGNED body.
   *
   * It replaced the agent id when the share link stopped naming one. The owner
   * resolves it to one of its own publications; a token it does not know is
   * `unknown_publication`, which the route answers with the decoy.
   */
  shareToken: string;
  /**
   * WHERE THE REQUESTER MAY BE CALLED BACK, from the signed request body.
   *
   * Recorded on the request and carried to the grant at approval, because a
   * proactive message from this side -- our person speaking later, our agent
   * following up after a task ended -- needs an address, and there was none.
   * Absent when the requester has no public URL, which is legitimate: it can
   * still hold a conversation, because answers inside a task come back on its
   * own outbound exchange.
   */
  returnOrigin?: string;
  now?: () => number;
};

/**
 * Record a pairing request that arrived from a peer.
 *
 * Deduplicating: a peer that retries, or whose first attempt was lost, gets the
 * request it already has rather than a second one. Two pending requests for the
 * same triple would be two rows for one person to choose between, and only one
 * of them holds the proof for the secret they were sent.
 *
 * NOTHING HERE IS A CONTRIBUTION TO A CODE ANY MORE. Wire 3 minted an ephemeral
 * key at this point; under wire 4 the owner contributes its request id and its
 * identity key, both of which the asking side's proof names.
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

  const byToken = findA2aPublishedAgentByShareToken(input.shareToken);
  // OURS, and not merely a row in the table. The same table holds the
  // publications peers host, carrying the tokens our own person pasted, and
  // accepting a pairing request against one of those would be this instance
  // granting access to somebody else's agent.
  const publication = byToken && byToken.hostPeerId === self.peer.peerId ? byToken : null;
  if (!publication) {
    return { ok: false, reason: "unknown_publication" };
  }

  // A peer row is a name for a key, not an approval.
  const existingPeer = getA2aPeerByKeyId(keyId);
  const peer =
    existingPeer ??
    // No label: nothing the asker sends is a name for itself (see
    // `A2aPairingRequestBody.label`). The page names it by its host until our
    // person gives it one.
    (await upsertA2aPeer({ publicKey: input.requesterPublicKey, now }));

  if (
    findLiveA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
    })
  ) {
    return { ok: false, reason: "already_granted" };
  }

  // PENDING ones only, which is what the list answers: an approved request
  // keeps its row until it expires so the asking side can fetch the owner's
  // proof, and if that grant is revoked inside those ten minutes and the peer
  // asks again, it must get a fresh request and not the spent one.
  const waiting = listA2aPairingRequests({ direction: A2A_INCOMING_GRANT_DIRECTION, now }).filter(
    (candidate) => candidate.granteePeerId === peer.peerId,
  );
  const pending = waiting.find((candidate) => candidate.publicationId === publication.publicationId);
  if (pending) {
    // A retried request gets the row it already has, and its request id with
    // it. The proof on it is rewritten by the `pair/prove` that follows.
    return { ok: true, request: pending, peer, publication, created: false };
  }

  // Is this peer already waiting for something? The card is coalesced on that,
  // not on the request: one peer asking after five agents is one thing an
  // operator has to deal with, and five cards is the notification target the
  // independent review measured.
  const alreadyWaiting = waiting.length > 0;

  // Normalised on the way in, once, so the transcript and the grant carry the
  // same bytes and a peer cannot make two spellings of one address.
  const returnOrigin = normalizeA2aOrigin(input.returnOrigin);
  const request = await createA2aPairingRequest({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    ...(returnOrigin ? { returnOrigin } : {}),
    expiresAtMs: now() + A2A_PAIRING_CODE_TTL_MS,
    now,
  });
  if (!alreadyWaiting) {
    await appendA2aPairingNotice({
      kind: "requested",
      requestId: request.requestId,
      peerLabel: a2aGranteeLabel(peer.peerId, peer, returnOrigin ?? undefined),
      publication,
      direction: "export",
    });
  }
  return { ok: true, request, peer, publication, created: true };
}

/**
 * The asking installation's proof of knowledge, kept for the person to check a
 * secret against.
 *
 * NOTHING IS VERIFIED HERE, AND NOTHING CAN BE. This installation does not hold
 * the secret and never will until its own person enters it; what arrives is a
 * MAC, and the only thing to do with a MAC whose key you do not have is keep
 * it. Verification is `approveIncomingPairingRequest`'s.
 *
 * Who may write it is the whole of the check: the signed caller has to be the
 * peer the row is bound to, naming the publication the row is for. The latest
 * proof wins until an approval consumes the row
 * (`recordA2aPairingRequesterProof` says why).
 */
export async function recordIncomingPairingProof(input: {
  requesterPublicKey: string;
  requestId: string;
  /** The share token the call was signed with. Checked against the row's publication. */
  shareToken: string;
  proof: string;
  now?: () => number;
}): Promise<{ ok: true } | { ok: false; reason: "unknown_request" | "bad_proof" }> {
  const now = input.now ?? Date.now;
  // The SHAPE first, before any row is read, so the answer to a malformed proof
  // says nothing about which requests exist.
  if (!isA2aPairingProofShape(input.proof)) {
    return { ok: false, reason: "bad_proof" };
  }
  let requesterKeyId: string;
  try {
    requesterKeyId = deriveA2aPeerKeyId(input.requesterPublicKey);
  } catch {
    return { ok: false, reason: "unknown_request" };
  }
  const peer = getA2aPeerByKeyId(requesterKeyId);
  const request = getA2aPairingRequest(input.requestId, now);
  if (
    !peer ||
    !request ||
    request.direction !== A2A_INCOMING_GRANT_DIRECTION ||
    request.granteePeerId !== peer.peerId ||
    request.ownerProof
  ) {
    // An id that never existed, one that expired, one for another peer and one
    // already approved all read the same from outside.
    return { ok: false, reason: "unknown_request" };
  }
  // The proof names the same publication the request named, or it is not a
  // proof for this exchange. It reads the same as an id that never existed.
  const publication = getA2aPublishedAgent(request.publicationId);
  if (!publication?.shareToken || publication.shareToken !== input.shareToken) {
    return { ok: false, reason: "unknown_request" };
  }
  const kept = await recordA2aPairingRequesterProof({ requestId: request.requestId, proof: input.proof });
  return kept ? { ok: true } : { ok: false, reason: "unknown_request" };
}

/**
 * The pairing as THIS installation sees it, for both proofs.
 *
 * EVERY FIELD IS OURS. The asking key is the one on the peer row the request is
 * bound to, which the route took from the SIGNATURE; the owner key is our own;
 * the token, the agent id and the request id are from our rows; the return
 * address is what the signed request carried. Nothing a caller could restate
 * after the fact is in here, which is the point: whatever differs between this
 * and what the asking side proved over is exactly what somebody changed.
 */
function transcriptAsOwnerSeesIt(params: {
  role: A2aPairingProofTranscript["role"];
  request: A2aPairingRequest;
  requester: A2aPeer;
  self: A2aPeer;
  publication: A2aPublishedAgent;
}): A2aPairingProofTranscript {
  return {
    role: params.role,
    wireVersion: A2A_PAIRING_WIRE_VERSION,
    requesterPublicKey: params.requester.publicKey,
    ownerPublicKey: params.self.publicKey,
    requestId: params.request.requestId,
    shareToken: params.publication.shareToken ?? "",
    hostAgentId: params.publication.hostAgentId,
    returnOrigin: params.request.returnOrigin ?? "",
  };
}

export type A2aApprovalFailure =
  /** A tool tried to confirm. Only a person may. */
  | "human_confirmation_required"
  /** A person, without the scope. */
  | "missing_scope"
  /**
   * No such live request. Deliberately the same answer for an id that never
   * existed, one that expired, one whose attempts ran out and one that has
   * already been approved.
   */
  | "unknown_request"
  /** Wrong code, and the request survives with one fewer attempt. */
  | "invalid_code"
  /** Wrong code, and that was the last attempt: the request is gone. */
  | "too_many_attempts"
  /** Something granted it between the read and the write. */
  | "already_granted"
  | "identity_unavailable";

export type A2aApprovalResult =
  | { ok: true; grant: A2aGrant; peer: A2aPeer; publication: A2aPublishedAgent }
  | { ok: false; reason: A2aApprovalFailure; scope?: string };

/**
 * Approve a pending request by entering the secret the other person sent.
 *
 * THE SECRET IS VERIFIED, HERE AND NOW, AGAINST THE ASKING SIDE'S PROOF. This
 * installation has never seen it before this call and does not keep it after:
 * it derives the MAC key from what was entered, rebuilds the transcript AS IT
 * SEES THE PAIRING, and compares with the proof on the row. A match means the
 * installation that signed this request holds the secret our person was sent,
 * and saw the same keys, agent, request and return address we did. Anything
 * else is a wrong code: a typo, a secret meant for another request, or the
 * right secret on a row that somebody other than the friend's installation
 * made. All three cost an attempt and grant nothing.
 *
 * WHAT THE REFUSALS DO AND DO NOT HIDE. An expired request, one whose attempts
 * ran out, one already approved and one that never existed are all
 * `unknown_request`. What is NOT hidden is live-but-wrong: a wrong code on a
 * real request answers `invalid_code` and on a made-up id `unknown_request`.
 * That is deliberate -- it is the difference between "check what you pasted"
 * and "that request is gone, start over", and an operator needs both -- and it
 * is safe here because the caller is already an authenticated person who can
 * list their own requests, and the ids are v4 UUIDs.
 *
 * Three orderings below are load-bearing. The authorization check runs BEFORE
 * the attempt is charged, so a model cannot burn a pending request by guessing
 * at it. The request is consumed before the grant is created, by one guarded
 * statement, so a retry or a replay cannot grant twice. And our own proof is
 * made BEFORE the consumption and written BY it, so there is no moment at which
 * a request is spent and the asking side has nothing to fetch.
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
  // `ownerProof` is a request an approval has already consumed. It is kept only
  // for the asking side to fetch, and reads here as if it were gone.
  if (!request || request.direction !== A2A_INCOMING_GRANT_DIRECTION || request.ownerProof) {
    return { ok: false, reason: "unknown_request" };
  }
  const publication = getA2aPublishedAgent(request.publicationId);
  const peer = getA2aPeer(request.granteePeerId);
  if (!publication || !peer) {
    return { ok: false, reason: "unknown_request" };
  }
  const self = await ensureSelfA2aPeer(now);
  if (!self.ok) {
    return { ok: false, reason: "identity_unavailable" };
  }

  // A malformed code, a wrong one and a request whose proof never arrived all
  // cost an attempt and all read the same. Charging only for well-formed
  // guesses would tell a caller which of its guesses were even the right shape.
  const seen = { request, requester: peer, self: self.peer, publication };
  const proved = a2aPairingProofMatches({
    secret: input.code,
    transcript: transcriptAsOwnerSeesIt({ role: "requester", ...seen }),
    proof: request.requesterProof,
  });
  if (!proved) {
    const outcome = await chargeFailedA2aPairingAttempt({
      request,
      maxAttempts: A2A_PAIRING_CODE_MAX_ATTEMPTS,
    });
    return { ok: false, reason: outcome === "burned" ? "too_many_attempts" : "invalid_code" };
  }

  // OUR OWN PROOF, under the same secret, over the same pairing, in our role.
  // It is the only thing that will let the asking side import.
  const ownerProof = a2aPairingProof({
    secret: input.code,
    transcript: transcriptAsOwnerSeesIt({ role: "owner", ...seen }),
  });

  // Consume the request BEFORE granting: a secret is single-use, and a crash
  // between the two must not leave a request that still approves against a
  // grant that already exists. False means another approval got there first.
  const consumed = await consumeA2aPairingRequest({ requestId: request.requestId, ownerProof });
  if (!consumed) {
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
    // THE ADDRESS THE PERSON JUST APPROVED. It was in the signed request, it
    // is in the transcript both proofs are over, and the page showed it to them
    // before they entered anything. Written here, once; there is no updater,
    // because a value that could change afterwards would be a conversation
    // redirected past the approval that allowed it.
    ...(request.returnOrigin ? { returnOrigin: request.returnOrigin } : {}),
    now,
  });
  await appendA2aPairingNotice({
    kind: "approved",
    grantId: grant.grantId,
    peerLabel: a2aGranteeLabel(peer.peerId, peer, request.returnOrigin),
    publication,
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
  // An approved row is not a pending one: rejecting it would take the owner's
  // proof away from a requester that was approved a moment ago, and revoking
  // the grant is how an approval is undone.
  if (!request || request.direction !== A2A_INCOMING_GRANT_DIRECTION || request.ownerProof) {
    return { ok: false, reason: "unknown_request" };
  }
  await deleteA2aPairingRequest(request.requestId);
  return { ok: true };
}
