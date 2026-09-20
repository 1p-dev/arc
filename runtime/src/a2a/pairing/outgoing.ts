/**
 * The REQUESTER's half of a pairing: we paste a URL somebody sent and ask.
 *
 * `docs/access.md` steps 2, 3 and 5. The operator has a URL and nothing else,
 * and that is all they should need: the runtimes exchange keys and prove
 * possession from there. We mint a code, commit to it, send the commitment, and
 * hold the code for our own human to read out. When the other person has
 * approved, we claim, and only then does an imported agent appear in the
 * roster.
 *
 * Three refusals worth naming. The URL must parse to a published agent, or we
 * would be pairing with whatever the paste happened to be. The peer must not
 * be us: self-sharing is one owner's two instances, and an instance importing
 * its own publication is a loop. And reading the code is refused to anything
 * that is not an authenticated person, whatever scopes its session carries --
 * a code a model can read has stopped being the thing that makes the other
 * human agree.
 *
 * POLLING AND CLAIMING ARE TWO THINGS, AND THE SPLIT IS THE POINT. Asking the
 * peer whether a person over there has approved is a report, and the page runs
 * it on a beat. FINISHING the import is a person's act on this side too: our
 * human confirms that the other human told them, on the same call, that the
 * code was accepted, and only that confirmation registers anything. Until the
 * independent review of the key binding, the page claimed by itself within five
 * seconds of an UNSIGNED reply saying `approved`, so the short string
 * authenticated the requester's key to the OWNER and nothing at all to the
 * requester: an attacker who owned the URL the person was given answered both
 * calls itself and the import landed while the code was still being read out.
 * RFC 6189 section 7 requires the string to be compared at BOTH ends, and
 * `m.sas.v1` will not proceed until both users confirm. This is that second
 * comparison, and it costs one click.
 *
 * Claiming is idempotent on the grant, so a double click or a reconnect land on
 * the registration that already exists.
 */

import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import {
  a2aSasCommitment,
  a2aSasPublicKeyFromPrivate,
  deriveA2aSasCode,
  generateA2aSasKeyPair,
} from "./sas.js";
import {
  A2A_PAIRING_CODE_TTL_MS,
  a2aPairingCodeCommitment,
  generateA2aPairingCodeSalt,
  formatA2aPairingCode,
} from "../pairing-code.js";
import { resolveA2aExpectedOrigin } from "../http/request-url.js";
import { normalizeA2aOrigin } from "../origin.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant } from "../store/grants.js";
import {
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  listA2aPairingRequests,
  readA2aPairingRequestCode,
  settleA2aSasDerivation,
} from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeer, getA2aPeerByKeyId, upsertA2aPeer } from "../store/peers.js";
import {
  getA2aPublishedAgent,
  listA2aPublishedAgents,
  upsertA2aPublishedAgent,
} from "../store/publications.js";
import type { A2aImportedAgent, A2aPairingRequest, A2aPeer, A2aPublishedAgent } from "../store/types.js";
import { authorizeA2aPairingConfirmation, authorizeA2aPairingManagement, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";
import {
  a2aProtocolUrl,
  parseA2aShareUrl,
  type A2aPeerCallFailure,
  type A2aPeerPairingTransport,
} from "./peer-client.js";
import { A2A_DISPLAY_NAME_MAX_CHARS, readA2aPeerText } from "../peer-text.js";
import { writeA2aSharedAvatar } from "../profile/avatar-store.js";
import { importA2aShareProfileBeforeRegistration } from "../profile/service.js";
import { registerImportedAgent } from "./register-imported.js";

export type A2aStartRequestFailure =
  | "missing_scope"
  /** The paste is not a share URL for a published agent. */
  | "bad_url"
  /** The URL points at this instance. */
  | "self_peer"
  /** We already have a live grant or a live request for it. */
  | "already_requested"
  | "identity_unavailable"
  /** The peer could not be reached, or refused. Its own words travel in `detail`. */
  | "peer_refused"
  /**
   * THIS INSTANCE WOULD NOT MAKE THE CALL, and no socket was opened.
   *
   * The outbound guard refused the address: private, loopback, link-local or a
   * cloud metadata endpoint, with nobody who could vouch for it. Every link
   * that arrives through the `a2a_connections` tool is in that position, which
   * is the whole reason the tool cannot be argued into probing this box's
   * neighbours. Separate from `peer_refused` because the two are opposite facts
   * and only one of them is about the other instance.
   */
  | "destination_not_allowed";

export type A2aStartRequestResult =
  | { ok: true; request: A2aPairingRequest; peer: A2aPeer; publication: A2aPublishedAgent }
  | {
      ok: false;
      reason: A2aStartRequestFailure;
      scope?: string;
      detail?: string;
      /**
       * On `already_requested`, the pairing that is already live. The page
       * shows THAT code: the owner keeps the first commitment it was sent, so
       * any other code is one the other side can never accept.
       */
      requestId?: string;
    };

/**
 * A failed peer call as this module's own vocabulary.
 *
 * The guard's refusal keeps its own name all the way to the operator: it is the
 * one failure here that is about THIS instance rather than the other one, and
 * flattening it into `peer_refused` would send somebody to check a peer that
 * was never called.
 */
function startFailureFor(reason: A2aPeerCallFailure): "destination_not_allowed" | "peer_refused" {
  return reason === "destination_not_allowed" ? "destination_not_allowed" : "peer_refused";
}

/**
 * Start a request from a pasted URL.
 *
 * The code is generated here, stored here and NOT returned: whoever called
 * this may be a tool, and the code belongs to the person. They fetch it from
 * `readOutgoingPairingCode`, which is a separate authenticated call.
 */
export async function startOutgoingPairingRequest(input: {
  url: string;
  label?: string;
  caller: A2aPairingCaller;
  transport: A2aPeerPairingTransport;
  now?: () => number;
}): Promise<A2aStartRequestResult> {
  const now = input.now ?? Date.now;

  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", scope: "scope" in authorized ? authorized.scope : undefined };
  }

  const target = parseA2aShareUrl(input.url);
  if (!target) {
    return { ok: false, reason: "bad_url" };
  }

  const self = await ensureSelfA2aPeer(now);
  if (!self.ok) {
    return { ok: false, reason: "identity_unavailable", detail: self.detail };
  }

  // A SECOND PASTE OF THE SAME LINK IS NOT A SECOND PAIRING.
  //
  // The owner dedups on its side and keeps the FIRST commitment it was sent, so
  // a second local row holds a code that can never be accepted -- and every
  // attempt with it costs the owner one of five, which five duplicate pastes
  // spend outright. Neither person can see why: the owner sees a wrong code and
  // the requester reads out the code the page shows them. Caught here, before
  // the network call, on the URL that was pasted, so a double click costs the
  // other instance nothing at all.
  const alreadyLive = findLiveOutgoingRequestForShareToken(target.shareToken, now);
  if (alreadyLive?.holdsCode) {
    return { ok: false, reason: "already_requested", requestId: alreadyLive.requestId };
  }

  // A HALF-FINISHED ATTEMPT IS RESUMED, NOT STARTED AGAIN.
  //
  // A row with no code is an attempt that got as far as the owner and no
  // further: a dropped reveal, a 5xx, an unreadable contribution. The owner is
  // holding a row whose commitment is OUR FIRST ONE -- it keeps the first
  // deliberately, so a retried request gets the row it already has -- and a
  // fresh ephemeral would therefore reveal something it never committed to, so
  // it answered `bad_reveal` to every retry for the whole ten-minute TTL while
  // this side held nothing at all and let each retry through. Carrying the
  // contribution and the salt forward is what makes the second attempt the same
  // attempt. `a2aSasPublicKeyFromPrivate` exists for this.
  const carried =
    alreadyLive?.sasPrivateKeyPem && alreadyLive.codeSalt
      ? { privateKeyPem: alreadyLive.sasPrivateKeyPem, codeSalt: alreadyLive.codeSalt }
      : null;

  // OUR HALF OF THE EXCHANGE, committed to before the owner has shown its own.
  // The code does not exist yet: it is derived below, from both contributions
  // and both long-term keys, which is what makes it mean anything.
  const ephemeral = carried
    ? { privateKeyPem: carried.privateKeyPem, publicKey: a2aSasPublicKeyFromPrivate(carried.privateKeyPem) }
    : generateA2aSasKeyPair();
  const codeSalt = carried?.codeSalt ?? generateA2aPairingCodeSalt();

  // WHERE THE OWNER MAY CALL US BACK, from the same resolver the expected-origin
  // check uses, so the address we hand over is the one we would answer for.
  // Empty when this instance has no configured public URL, which is a real
  // answer rather than a failure: in-task replies come back on our own outbound
  // exchange, so we can hold a conversation and simply cannot be sent a later
  // follow-up. The owner's person is told which of the two it is.
  const returnOrigin = normalizeA2aOrigin(resolveA2aExpectedOrigin()) ?? "";
  const sent = await input.transport.requestPairing(target, {
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: self.peer.publicKey,
    codeSalt,
    ...(input.label ? { label: input.label } : {}),
    shareToken: target.shareToken,
    ...(returnOrigin ? { returnOrigin } : {}),
    sasCommitment: a2aSasCommitment(ephemeral.publicKey),
  });
  if (!sent.ok) {
    return { ok: false, reason: startFailureFor(sent.reason), detail: sent.detail };
  }

  // The owner's key as IT presented it, recorded unverified. Be precise about
  // what that is worth: our request was signed, so the owner knows who asked,
  // but the reply is a plain JSON body and nothing here proves the key in it
  // belongs to whoever answered. What proves it is the owner's NEXT signed
  // request to us, which fails closed against this row if the key is wrong.
  // Nothing is granted on the strength of it either: the grant is created only
  // after a person on each side has agreed on a code out of band. The residual
  // exposure is an active MITM inside TLS during the pairing itself, who could
  // substitute this key in both the reply and the later status reply; that is
  // recorded as a known gap rather than papered over, and closing it means the
  // owner signing its replies, which is 02's transport to design.
  // The reply is somebody else's JSON. A missing or non-string key threw out of
  // this function and out of the RPC behind it; it is a refusal, like every
  // other thing a peer can get wrong.
  if (typeof sent.reply.peerPublicKey !== "string" || !sent.reply.peerPublicKey.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no public key" };
  }
  if (typeof sent.reply.requestId !== "string" || !sent.reply.requestId.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no request id" };
  }
  let peerKeyId: string;
  try {
    peerKeyId = deriveA2aPeerKeyId(sent.reply.peerPublicKey);
  } catch {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent an unreadable public key" };
  }
  if (typeof sent.reply.ephemeralPublicKey !== "string" || !sent.reply.ephemeralPublicKey.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no contribution to the code" };
  }
  // THE AGENT THE OWNER ANSWERED WITH, and there is nothing local to check it
  // against any more: the link names a token, not an agent.
  //
  // It does not need a local check. The id goes into the transcript beside the
  // token, so an owner that answers with one id and derives the code with
  // another produces a string its own person cannot match -- the same
  // protection the old equality check gave, moved from a comparison this side
  // could make to one the two people make out loud. (The defect it replaced was
  // real and measured: pasted `researcher`, imported `admin-bot`.) What is
  // checked here is only that there IS one, because the protocol endpoint is
  // built from it.
  //
  // BOUNDED LIKE EVERY OTHER STRING A PEER SENDS, through the one owner of that
  // rule. It was checked for being a non-empty string and nothing else, and it
  // is then stored raw, embedded in `cardUrl`, hashed into the SAS transcript,
  // rendered in this instance's UI and written into a persisted chat entry a
  // model reads -- so a megabyte of it, or a line of it carrying a newline, was
  // accepted at every one of those. Line breaks are NOT folded here: a newline
  // in an id would break the one-line marker exactly as it would in a name.
  const hostAgentId = readA2aPeerText(sent.reply.hostAgentId, A2A_DISPLAY_NAME_MAX_CHARS);
  if (!hostAgentId) {
    return { ok: false, reason: "peer_refused", detail: "the other instance named no agent" };
  }
  // The expiry was the one field the version-skew fix missed. Absent gave
  // `Math.min(undefined, ...)` = NaN, which reached the insert and threw
  // `NOT NULL constraint failed: a2a_pairing_requests.expires_at` out of this
  // function and out of the RPC behind it -- word for word the failure the
  // sibling checks were added to close.
  if (typeof sent.reply.expiresAtMs !== "number" || !Number.isFinite(sent.reply.expiresAtMs)) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no expiry for the request" };
  }
  if (peerKeyId === self.peer.keyId) {
    return { ok: false, reason: "self_peer" };
  }
  const peer =
    getA2aPeerByKeyId(peerKeyId) ??
    (await upsertA2aPeer({ publicKey: sent.reply.peerPublicKey, label: input.label, now }));
  // NO PROFILE YET. The reply to a request is what a stranger can obtain, so it
  // carries no name, no description and no picture; those come from the share
  // card, fetched through the outbound guard, and land on the row when the
  // person confirms (`claimOutgoingPairingRequest`) or when they preview the
  // link before asking.
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId,
    // The PROTOCOL endpoint, built from the origin our person pasted and the id
    // the owner answered with -- which the code binds. `cardUrl` is where
    // JSON-RPC goes (`transport/target.ts`), never the share link; the share
    // link is the token beside it, kept so a profile refresh can ask again.
    cardUrl: a2aProtocolUrl({ origin: target.origin, hostAgentId }),
    shareToken: target.shareToken,
    now,
  });

  if (
    findLiveA2aGrant({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: self.peer.peerId,
      publicationId: publication.publicationId,
    })
  ) {
    return { ok: false, reason: "already_requested" };
  }
  // The same check again, now that the reply has resolved the publication: two
  // different spellings of one agent's URL reach the same row here and not
  // above.
  const livePending = listA2aPairingRequests({ direction: A2A_OUTGOING_GRANT_DIRECTION, now }).find(
    (candidate) =>
      candidate.publicationId === publication.publicationId && candidate.requestId !== alreadyLive?.requestId,
  );
  if (livePending) {
    return { ok: false, reason: "already_requested", requestId: livePending.requestId };
  }

  // THE ROW COMES BEFORE THE REVEAL, and that ordering is the fix. It used to
  // come after, so every failure between the owner's reply and the reveal left
  // the owner holding our commitment and us holding nothing to resume from. It
  // carries the contribution and the salt, the way the owner's row does, and no
  // code: the code does not exist until the reveal has landed.
  if (alreadyLive) {
    // The owner may have moved on and minted a new request id, and the expiry
    // has certainly moved, so the stale row goes and its contribution is what
    // travels -- not the row.
    await deleteA2aPairingRequest(alreadyLive.requestId);
  }
  const request = await createA2aPairingRequest({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    codeHash: "",
    codeSalt,
    sasPrivateKeyPem: ephemeral.privateKeyPem,
    remoteRequestId: sent.reply.requestId,
    expiresAtMs: Math.min(sent.reply.expiresAtMs, now() + A2A_PAIRING_CODE_TTL_MS),
    now,
  });

  // The reveal, which is what lets the OWNER derive the same code. It is a
  // separate call for the reason ZRTP and m.sas.v1 separate them: revealing
  // before the other side has committed would let it choose the code.
  const revealed = await input.transport.revealPairing(target, {
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: self.peer.publicKey,
    requestId: sent.reply.requestId,
    shareToken: target.shareToken,
    ephemeralPublicKey: ephemeral.publicKey,
  });
  if (!revealed.ok) {
    // The row stays, holding the contribution the owner committed to. The next
    // attempt resumes from it instead of minting a contribution the owner will
    // refuse. It holds no code, so it is invisible to the page and unclaimable.
    return { ok: false, reason: startFailureFor(revealed.reason), detail: revealed.detail };
  }

  // THE CODE, DERIVED. Both long-term key ids are in it, so a peer that
  // substituted a key -- or anything in the middle that did -- derives a
  // different string from the one this side shows its person, and the two
  // people read out codes that do not match.
  let code: string;
  try {
    code = deriveA2aSasCode({
      role: "requester",
      privateKeyPem: ephemeral.privateKeyPem,
      peerEphemeralPublicKey: sent.reply.ephemeralPublicKey,
      requesterKeyId: self.peer.keyId,
      ownerKeyId: peerKeyId,
      shareToken: target.shareToken,
      hostAgentId: publication.hostAgentId,
      returnOrigin,
      requestId: sent.reply.requestId,
      salt: codeSalt,
    });
  } catch {
    return { ok: false, reason: "peer_refused", detail: "the other instance's contribution was unreadable" };
  }

  // Our own row holds the code, because our human has to read it out, possibly
  // minutes later. The owner's row never does. The same call drops the
  // ephemeral key on both sides: the exchange is over and it has no life beyond
  // it.
  await settleA2aSasDerivation({
    requestId: request.requestId,
    codeHash: a2aPairingCodeCommitment(code, codeSalt),
    code,
  });
  if (!alreadyLive) {
    // A resumed attempt is the same pairing, so it does not raise a second card.
    await appendA2aPairingNotice({
      kind: "requested",
      requestId: request.requestId,
      peerLabel: peer.label ?? peer.keyId.slice(0, 12),
      publication,
      direction: "import",
    });
  }
  return { ok: true, request: getA2aPairingRequest(request.requestId, now) ?? request, peer, publication };
}

export type A2aReadCodeResult =
  | { ok: true; requestId: string; code: string; expiresAtMs: number }
  | { ok: false; reason: "human_confirmation_required" | "missing_scope" | "unknown_request"; scope?: string };

/**
 * The code for one of OUR outgoing requests.
 *
 * The only place a code leaves this runtime, and only to an authenticated
 * person. Formatted for reading aloud rather than for copying, because reading
 * it aloud is what it is for.
 *
 * IT IS NO LONGER A SECRET THIS SIDE CHOSE. It is derived from the exchange,
 * so the owner has the same string and the two people are comparing rather than
 * transferring. What a mismatch means has changed with it: it used to be a
 * typo, and it is now a typo OR somebody in the middle, which is what the page
 * should say.
 */
export function readOutgoingPairingCode(input: {
  requestId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): A2aReadCodeResult {
  const authorized = authorizeA2aPairingConfirmation(input.caller);
  if (!authorized.ok) {
    return authorized.reason === "missing_scope"
      ? { ok: false, reason: "missing_scope", scope: authorized.scope }
      : { ok: false, reason: "human_confirmation_required" };
  }
  const request = getA2aPairingRequest(input.requestId, input.now ?? Date.now);
  if (!request || request.direction !== A2A_OUTGOING_GRANT_DIRECTION || !request.holdsCode) {
    return { ok: false, reason: "unknown_request" };
  }
  const code = readA2aPairingRequestCode(request.requestId, input.now ?? Date.now);
  if (!code) {
    return { ok: false, reason: "unknown_request" };
  }
  return {
    ok: true,
    requestId: request.requestId,
    code: formatA2aPairingCode(code),
    expiresAtMs: request.expiresAtMs,
  };
}

export type A2aPairingProgressFailure =
  | "missing_scope"
  /** An agent asked to finish an import. Only a person may. */
  | "human_confirmation_required"
  | "unknown_request"
  /** The owner has nothing waiting: expired, rejected, or never there. */
  | "expired"
  /** The peer could not be reached, or refused. Its own words travel in `detail`. */
  | "peer_refused"
  /** The outbound guard would not call that address. No socket was opened. */
  | "destination_not_allowed"
  /**
   * The key this answer carries is not the key the request reply carried.
   *
   * The reply to the request is unsigned, so the key on the peer row is
   * recorded rather than proved -- but it is recorded ONCE, and everything
   * after it has to agree. A status answer naming a different key is either a
   * peer rotating a key nobody approved (`docs/access.md` requires that to fail
   * closed) or somebody in the middle swapping it after the code was derived.
   * Both are the same refusal and both stop here.
   */
  | "peer_key_changed";

export type A2aPollResult =
  | { ok: true; state: "pending" }
  /**
   * They have approved. NOTHING IS IMPORTED BY THIS: the person still has to
   * confirm that the other person said the code was accepted.
   *
   * The peer's display name is deliberately NOT reported here. It is the
   * other side's own text, and before the two people have agreed there is
   * nothing yet to put it on; it arrives with the confirm, on the roster row.
   */
  | { ok: true; state: "approved" }
  | { ok: false; reason: A2aPairingProgressFailure; detail?: string };

export type A2aClaimResult =
  | { ok: true; state: "approved"; imported: A2aImportedAgent; peer: A2aPeer; publication: A2aPublishedAgent }
  | { ok: true; state: "pending" }
  | { ok: false; reason: A2aPairingProgressFailure; detail?: string };

/**
 * What the peer says about one of our outgoing requests, with its answer
 * checked against what it told us the first time.
 *
 * Shared by the poll and the confirm so that the two cannot disagree about what
 * `approved` means or about which key is allowed to say it. The confirm asks
 * again rather than trusting what the poll last saw: a caller-supplied state
 * would be the whole defect back in a different shape.
 */
async function askPeerAboutRequest(input: {
  requestId: string;
  transport: A2aPeerPairingTransport;
  now: () => number;
}): Promise<
  | {
      ok: true;
      state: "pending" | "approved";
      request: A2aPairingRequest;
      peer: A2aPeer;
      publication: A2aPublishedAgent;
      self: A2aPeer;
    }
  | { ok: false; reason: Exclude<A2aPairingProgressFailure, "missing_scope" | "human_confirmation_required">; detail?: string }
> {
  const now = input.now;
  const request = getA2aPairingRequest(input.requestId, now);
  // `holdsCode` is the reveal having landed. A row without one is an attempt
  // that never produced a code, so no person on this side can have read one
  // out, so there is nothing for either of them to have agreed on.
  if (
    !request ||
    request.direction !== A2A_OUTGOING_GRANT_DIRECTION ||
    !request.remoteRequestId ||
    !request.holdsCode
  ) {
    return { ok: false, reason: "unknown_request" };
  }
  const publication = getA2aPublishedAgent(request.publicationId);
  const peer = publication ? getA2aPeer(publication.hostPeerId) : null;
  const self = await ensureSelfA2aPeer(now);
  if (!publication || !peer || !self.ok) {
    return { ok: false, reason: "unknown_request" };
  }

  if (!publication.shareToken) {
    // A row from before share tokens, or one whose token was never recorded.
    // Nothing to ask about: the owner resolves a status call by token.
    return { ok: false, reason: "unknown_request" };
  }
  const status = await input.transport.pollPairing(
    { origin: originOf(publication.cardUrl), shareToken: publication.shareToken },
    {
      v: A2A_PAIRING_WIRE_VERSION,
      publicKey: self.peer.publicKey,
      requestId: request.remoteRequestId,
      shareToken: publication.shareToken,
    },
  );
  if (!status.ok) {
    return { ok: false, reason: startFailureFor(status.reason), detail: status.detail };
  }

  // THE KEY HAS TO BE THE SAME KEY. It was recorded from the reply to our
  // request and the code was derived over the id of THAT key; an answer in a
  // different name is not the peer this pairing is with, whoever it is. Checked
  // before the state is read, so a substituted key cannot even say `approved`.
  if (typeof status.reply.peerPublicKey !== "string" || !status.reply.peerPublicKey.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no public key" };
  }
  if (status.reply.peerPublicKey !== peer.publicKey) {
    return {
      ok: false,
      reason: "peer_key_changed",
      detail: "the other instance is answering with a different key from the one it started with",
    };
  }

  // DEFAULT-DENY ON THE STATE. It used to test `pending`, then `unknown`, and
  // fall through to the grant-creating branch, so a state value this build does
  // not know -- from a newer instance, or a peer that answers something else
  // entirely -- was treated as APPROVED. Approved is now the only value that
  // reaches the grant.
  if (status.reply.state === "unknown") {
    // Expired, rejected or never there: the owner does not say which, so we do
    // not either. Our own row goes, so the operator can start again cleanly.
    await deleteA2aPairingRequest(request.requestId);
    return { ok: false, reason: "expired" };
  }
  return {
    ok: true,
    state: status.reply.state === "approved" ? "approved" : "pending",
    request,
    peer,
    publication,
    self: self.peer,
  };
}

/**
 * Ask the peer whether a person over there has approved. IMPORTS NOTHING.
 *
 * This is what the page runs on a beat while a code is on screen, and it is
 * deliberately management rather than confirmation: reporting an answer is not
 * acting on it. `approved` here means "they say yes, now check with them and
 * finish", and the only thing that finishes it is
 * `claimOutgoingPairingRequest`, which a person calls.
 */
export async function pollOutgoingPairingRequest(input: {
  requestId: string;
  caller: A2aPairingCaller;
  transport: A2aPeerPairingTransport;
  now?: () => number;
}): Promise<A2aPollResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope" };
  }
  const asked = await askPeerAboutRequest({
    requestId: input.requestId,
    transport: input.transport,
    now: input.now ?? Date.now,
  });
  if (!asked.ok) {
    return { ok: false, reason: asked.reason, ...(asked.detail ? { detail: asked.detail } : {}) };
  }
  return { ok: true, state: asked.state === "approved" ? "approved" : "pending" };
}

/**
 * Our person confirms the code was accepted, and the import is registered.
 *
 * THE SECOND HUMAN ACT, and the reason the spoken code means anything on this
 * side. The person has read ten characters out; the other person has typed them
 * in and told them, on the same call, that they were accepted. That sentence is
 * what this call represents, and nothing else may make it: an agent caller is
 * refused whatever scopes its session holds, the same way reading and typing a
 * code are.
 *
 * It asks the peer again rather than trusting what the page last polled, and
 * the answer has to carry the key the request reply carried. A person who is
 * told "there is no request here" must stop rather than press this, and the
 * page says so in those words.
 *
 * Safe to call repeatedly. The registration is keyed on the grant, so a second
 * confirm returns the roster row the first one made rather than a second row --
 * which is the duplicate-roster defect `docs/access.md` names by hand.
 */
export async function claimOutgoingPairingRequest(input: {
  requestId: string;
  caller: A2aPairingCaller;
  transport: A2aPeerPairingTransport;
  now?: () => number;
}): Promise<A2aClaimResult> {
  const now = input.now ?? Date.now;

  const authorized = authorizeA2aPairingConfirmation(input.caller);
  if (!authorized.ok) {
    return authorized.reason === "missing_scope"
      ? { ok: false, reason: "missing_scope" }
      : { ok: false, reason: "human_confirmation_required" };
  }

  const returnOrigin = normalizeA2aOrigin(resolveA2aExpectedOrigin()) ?? "";
  const asked = await askPeerAboutRequest({ requestId: input.requestId, transport: input.transport, now });
  if (!asked.ok) {
    return { ok: false, reason: asked.reason, ...(asked.detail ? { detail: asked.detail } : {}) };
  }
  if (asked.state !== "approved") {
    return { ok: true, state: "pending" };
  }
  const { request, peer, publication, self } = asked;

  const existingGrant = findLiveA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peerId,
    publicationId: publication.publicationId,
  });
  const grant =
    existingGrant ??
    (await createA2aGrant({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: self.peerId,
      publicationId: publication.publicationId,
      state: "active",
      // What we told them, kept on our own side of the pairing. The column
      // holds the REQUESTING side's address in both directions, and here we
      // are the requester: this is the record of the address the owner may use
      // to reach us, and the page can show a person what they gave out.
      ...(returnOrigin ? { returnOrigin } : {}),
      now,
    }));

  // THE PROFILE ARRIVES HERE, and this is the only moment in a pairing when it
  // does. Two people have now agreed on the code, so the runtime fetches the
  // share card the other operator authored -- its name, its description and its
  // picture -- through the outbound guard, keeps the picture locally and puts
  // the words on the publication row. It is deliberately NOT on the status
  // reply any more: that reply is what an approved peer can obtain and it could
  // only ever have carried one of the three facts, which made it a second owner
  // of a name and no owner at all of the rest.
  //
  // A fetch that fails leaves the row as it is and the roster takes the neutral
  // name; section 04's refresh button asks again. Nothing about the grant
  // depends on it, so a peer that cannot be reached here still produces an
  // import a person approved.
  //
  // THE ORDER IS LOAD-BEARING. `registerImportedAgent` writes the agent's
  // config entry from the publication it is handed, so the profile has to be on
  // the row BEFORE it runs or the roster shows the host's internal agent id as
  // the agent's name -- the one thing a share must never do. The picture cannot
  // land in the same step, because the local agent id it is keyed on does not
  // exist until the registration mints it, so it comes back here and is stored
  // after.
  const imported = await importA2aShareProfileBeforeRegistration({ publication });
  const named = imported.ok ? imported.publication : publication;
  const registered = await registerImportedAgent({ grantId: grant.grantId, peer, publication: named, now });
  if (imported.ok && imported.picture) {
    await writeA2aSharedAvatar({
      key: registered.registration.localAgentId,
      bytes: imported.picture.bytes,
      type: imported.picture.type,
    });
  }
  await deleteA2aPairingRequest(request.requestId);
  if (registered.created) {
    await appendA2aPairingNotice({
      kind: "approved",
      grantId: grant.grantId,
      peerLabel: peer.label ?? peer.keyId.slice(0, 12),
      publication: named,
      // The roster row, so the card can draw the picture this instance has
      // just imported rather than a nameless strip.
      localAgentId: registered.registration.localAgentId,
      direction: "import",
    });
  }
  return { ok: true, state: "approved", imported: registered.registration, peer, publication: named };
}

/**
 * A live outgoing request for the publication this SHARE TOKEN names, if there
 * is one.
 *
 * Keyed on the token rather than on the pasted string, which is strictly
 * better than the `cardUrl` match it replaced: two spellings of one link (a
 * trailing slash, a query string) now agree before any network call, where
 * before only the second check after the owner's reply caught them.
 */
function findLiveOutgoingRequestForShareToken(shareToken: string, now: () => number): A2aPairingRequest | null {
  const publicationIds = new Set(
    listA2aPublishedAgents()
      .filter((publication) => publication.shareToken === shareToken)
      .map((publication) => publication.publicationId),
  );
  if (publicationIds.size === 0) {
    return null;
  }
  return (
    listA2aPairingRequests({ direction: A2A_OUTGOING_GRANT_DIRECTION, now }).find((request) =>
      publicationIds.has(request.publicationId),
    ) ?? null
  );
}

/**
 * The origin a publication was reached at, from the URL we stored for it.
 *
 * Through `normalizeA2aOrigin` rather than the share-URL parser it used to use:
 * `cardUrl` is the PROTOCOL endpoint now, and a parser that insists on a share
 * path would answer empty for every row.
 */
function originOf(cardUrl: string | undefined): string {
  return normalizeA2aOrigin(cardUrl) ?? "";
}
