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
  a2aSasCommitmentMatches,
  a2aSasPublicKeyFromPrivate,
  deriveA2aSasCode,
  generateA2aSasKeyPair,
} from "./sas.js";
import {
  A2A_PAIRING_CODE_MAX_ATTEMPTS,
  A2A_PAIRING_CODE_TTL_MS,
  a2aPairingCodeCommitment,
  a2aPairingCodeMatches,
  normalizeA2aPairingCode,
} from "../pairing-code.js";
import { normalizeA2aOrigin } from "../origin.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant } from "../store/grants.js";
import {
  chargeFailedA2aPairingAttempt,
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  settleA2aSasDerivation,
  listA2aPairingRequests,
} from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeer, getA2aPeerByKeyId, upsertA2aPeer } from "../store/peers.js";
import { findA2aPublishedAgentByShareToken, getA2aPublishedAgent } from "../store/publications.js";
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
  | {
      ok: true;
      request: A2aPairingRequest;
      peer: A2aPeer;
      publication: A2aPublishedAgent;
      created: boolean;
      /** This instance's ephemeral public key for the exchange. */
      ephemeralPublicKey: string;
    }
  | { ok: false; reason: A2aIncomingRequestFailure; detail?: string };

export type RecordIncomingPairingRequestInput = {
  /** Raw Ed25519 public key, base64url, as presented and proved by the signature. */
  requesterPublicKey: string;
  /** Operator-facing name for the peer. Mutable, never identity. */
  requesterLabel?: string;
  /**
   * THE SHARE TOKEN the requester presented, from its SIGNED body.
   *
   * It replaced the agent id when the share link stopped naming one. The owner
   * resolves it to one of its own publications; a token it does not know is
   * `unknown_publication`, which the route answers with the decoy.
   */
  shareToken: string;
  /** The requester's S256 commitment to the code its human will read out. */
  /** The requester's commitment to its ephemeral key. Checked at the reveal. */
  sasCommitment: string;
  /** The exchange's salt: the HKDF salt both sides derive the code with. */
  codeSalt: string;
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
    // A retried request gets the row it already has, and with it the
    // contribution this side already made: a second ephemeral would derive a
    // code the requester never sees.
    return {
      ok: true,
      request: pending,
      peer,
      publication,
      created: false,
      ephemeralPublicKey: sasPublicKeyOf(pending),
    };
  }

  // Is this peer already waiting for something? The card is coalesced on that,
  // not on the request: one peer asking after five agents is one thing an
  // operator has to deal with, and five cards is the notification target the
  // independent review measured.
  const alreadyWaiting = listA2aPairingRequests({ direction: A2A_INCOMING_GRANT_DIRECTION, now }).some(
    (candidate) => candidate.granteePeerId === peer.peerId,
  );

  // OUR HALF OF THE EXCHANGE. The requester committed to its contribution
  // before it saw this one, which is what stops either side steering the code
  // (`sas.ts`). The private key lives on the row until the reveal derives the
  // code, and goes with it.
  const ephemeral = generateA2aSasKeyPair();
  // Normalised on the way in, once, so the transcript and the grant carry the
  // same bytes and a peer cannot make two spellings of one address.
  const returnOrigin = normalizeA2aOrigin(input.returnOrigin);
  const request = await createA2aPairingRequest({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    // No code yet: it does not exist until both contributions are in.
    codeHash: "",
    codeSalt: input.codeSalt,
    sasCommitment: input.sasCommitment,
    sasPrivateKeyPem: ephemeral.privateKeyPem,
    ...(returnOrigin ? { returnOrigin } : {}),
    expiresAtMs: now() + A2A_PAIRING_CODE_TTL_MS,
    now,
  });
  if (!alreadyWaiting) {
    await appendA2aPairingNotice({
      kind: "requested",
      requestId: request.requestId,
      peerLabel: peer.label ?? peer.keyId.slice(0, 12),
      publication,
      direction: "export",
    });
  }
  return { ok: true, request, peer, publication, created: true, ephemeralPublicKey: ephemeral.publicKey };
}

/**
 * The requester's contribution, checked against what it committed to, and the
 * code derived from the two.
 *
 * THE COMMITMENT CHECK IS THE PROTOCOL. A reveal that does not match what was
 * committed to is a second party trying to choose the code after seeing this
 * side's contribution, which is exactly what the commit step exists to stop.
 *
 * The owner keeps the SALTED HASH of the derived code, not the code: its person
 * types what the other person reads out, and a row worth stealing would undo
 * the point of the exchange.
 */
export async function recordIncomingPairingReveal(input: {
  requesterPublicKey: string;
  requestId: string;
  /**
   * The share token the reveal was signed with.
   *
   * CHECKED, NOT DECORATIVE. It is in the signed body, and it was declared and
   * type-checked by the route and then never passed here -- so a field a reader
   * would reasonably assume was verified was not. It cannot currently be wrong
   * without the request id also being wrong, because the id resolves the row;
   * that is precisely why it costs one comparison to make the assumption true
   * rather than leaving the next reader to discover it is not.
   */
  shareToken: string;
  ephemeralPublicKey: string;
  now?: () => number;
}): Promise<{ ok: true } | { ok: false; reason: "unknown_request" | "bad_reveal" | "identity_unavailable" }> {
  const now = input.now ?? Date.now;
  const self = await ensureSelfA2aPeer(now);
  if (!self.ok) {
    return { ok: false, reason: "identity_unavailable" };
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
    !request.sasPrivateKeyPem ||
    !request.sasCommitment
  ) {
    // An id that never existed, one that expired, one for another peer and one
    // already revealed all read the same from outside.
    return { ok: false, reason: "unknown_request" };
  }
  if (!a2aSasCommitmentMatches(input.ephemeralPublicKey, request.sasCommitment)) {
    return { ok: false, reason: "bad_reveal" };
  }

  // The agent this request is for, from OUR publication row rather than from
  // anything the caller sent: the requester puts the id its person pasted into
  // the transcript, and the two only agree when they are the same agent.
  const publication = getA2aPublishedAgent(request.publicationId);
  if (!publication) {
    return { ok: false, reason: "unknown_request" };
  }
  // The reveal names the same publication the request named, or it is not a
  // reveal for this exchange. It reads the same as an id that never existed.
  if (!publication.shareToken || publication.shareToken !== input.shareToken) {
    return { ok: false, reason: "unknown_request" };
  }

  let code: string;
  try {
    code = deriveA2aSasCode({
      role: "owner",
      privateKeyPem: request.sasPrivateKeyPem,
      peerEphemeralPublicKey: input.ephemeralPublicKey,
      requesterKeyId,
      ownerKeyId: self.peer.keyId,
      // Both terms of what the token names: the token the requester's person
      // pasted, and our own id for the agent behind it. From OUR row in both
      // cases -- a reveal cannot restate either, because they are terms the
      // code already covers.
      shareToken: publication.shareToken ?? "",
      hostAgentId: publication.hostAgentId,
      // From OUR row, which took it from the signed request body. A reveal
      // cannot restate it: the address is a term the code already covers.
      returnOrigin: request.returnOrigin ?? "",
      requestId: request.requestId,
      salt: request.codeSalt ?? "",
    });
  } catch {
    return { ok: false, reason: "bad_reveal" };
  }
  await settleA2aSasDerivation({
    requestId: request.requestId,
    codeHash: a2aPairingCodeCommitment(code, request.codeSalt ?? ""),
  });
  return { ok: true };
}

/** The ephemeral public key behind a row's stored private one. */
function sasPublicKeyOf(request: A2aPairingRequest): string {
  return request.sasPrivateKeyPem ? a2aSasPublicKeyFromPrivate(request.sasPrivateKeyPem) : "";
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
 * THE CODE IS DERIVED, NOT TYPED-AT. Both sides computed the same short string
 * from the exchange (`sas.ts`), so what a person does here is COMPARE: the
 * typed code is checked against the one this instance derived. A mismatch is
 * therefore a mistyped code or an interception, and no longer only the first.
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
    // THE ADDRESS THE PERSON JUST APPROVED. It was in the signed request, it
    // was in the code they compared, and the page told them approving lets this
    // instance send later messages back to it. Written here, once; there is no
    // updater, because a value that could change afterwards would be a
    // conversation redirected past the approval that allowed it.
    ...(request.returnOrigin ? { returnOrigin: request.returnOrigin } : {}),
    now,
  });
  await appendA2aPairingNotice({
    kind: "approved",
    grantId: grant.grantId,
    peerLabel: peer.label ?? peer.keyId.slice(0, 12),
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
  if (!request || request.direction !== A2A_INCOMING_GRANT_DIRECTION) {
    return { ok: false, reason: "unknown_request" };
  }
  await deleteA2aPairingRequest(request.requestId);
  return { ok: true };
}
