/**
 * The three HTTP endpoints a peer reaches during pairing.
 *
 *   POST /__a2a__/pair/request   a peer asks to use one of our published agents
 *   POST /__a2a__/pair/prove     it hands over its proof that it holds the secret
 *   POST /__a2a__/pair/status    it asks whether a person here has entered it
 *
 * Registered with `auth: "plugin"`, which means the gateway's bearer check does
 * NOT run and this route owns its entire denial path. That is correct and it is
 * the reason the file reads the way it does: a peer has no operator token and
 * never will, so the only thing standing between the open internet and these
 * handlers is what is written here.
 *
 * WHAT AUTHENTICATES A FIRST CONTACT. Neither side knows the other's key yet,
 * so the requester presents its key in the body and signs the request with it
 * (RFC 9421, the same profile every later request uses). The handler verifies
 * the signature against the key in the body and then checks the key id in the
 * signature equals the key id derived from that body. That proves possession of
 * the key being presented -- all it can prove, and all it needs to. It says
 * nothing about WHO holds it, which is what the copied secret settles: the
 * asking side's proof is kept here until a person enters the secret, and our
 * own proof goes back on an approved status answer (`../pairing/proof.ts`).
 *
 * NOTHING HERE EVER SEES THE SECRET. It arrives from this instance's own
 * person, through the authenticated `a2a.pair.approve`, and from nowhere else.
 *
 * WHAT THE HANDLERS WILL NOT SAY. A status reply is `pending`, `approved` or
 * `unknown`, and `unknown` covers an id that never existed, one that expired
 * and one whose attempts ran out. Nothing here tells a caller which agents this
 * instance publishes, whether a peer is known, or how many tries are left.
 *
 * And not saying it is about BEHAVIOUR as well as shape. A token this instance
 * does not know answers with the same four fields as one it does, and -- the
 * half that was missing -- it answers the same way twice, because a real
 * publication dedups and a decoy that minted fresh values on every probe was
 * distinguishable in two calls. See `pairing-decoy.ts`.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_REFUSAL_HEADER } from "../../canon/wire-headers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  A2A_PAIRING_WIRE_VERSION,
  A2A_UNSUPPORTED_WIRE_VERSION,
  isSupportedA2aPairingWireVersion,
} from "../contract.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { recordIncomingPairingProof, recordIncomingPairingRequest } from "../pairing/incoming.js";
import type {
  A2aPairingProveBody,
  A2aPairingProveReply,
  A2aPairingRequestBody,
  A2aPairingRequestReply,
  A2aPairingStatusBody,
  A2aPairingStatusReply,
} from "../pairing/peer-client.js";
import { A2A_HTTP_ROUTE_PREFIX } from "../pairing/peer-client.js";
import { verifyA2aRequestSignature } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { a2aShareTokenFingerprint } from "../share-token.js";
import { findLiveA2aGrant } from "../store/grants.js";
import { consumeA2aNonce } from "../store/nonces.js";
import { getA2aPairingRequest } from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeerByKeyId } from "../store/peers.js";
import { listA2aPublishedAgents } from "../store/publications.js";
import type { A2aPublishedAgent } from "../store/types.js";
import { a2aPairingDecoyFor } from "./pairing-decoy.js";
import {
  A2A_PEER_RATE_LIMIT_SCOPES,
  chargeA2aPeerRateLimit,
  checkA2aPeerRateLimit,
  resetA2aPeerRateLimitsForTests,
} from "./peer-rate-limit.js";
import { readA2aRequestBody } from "./request-body.js";
import { resolveA2aRequestUrl, type A2aOriginResolution } from "./request-url.js";
import { a2aShareHttpHandler } from "./share-route.js";

const log = createSubsystemLogger("a2a-pairing");

/**
 * Refuse a caller whose address has spent its attempts, and say who is charged.
 *
 * ASKING COMES FIRST, FOR EVERY CALL, before the body is read or a signature
 * checked, so a locked-out address costs this instance nothing.
 *
 * `pair/request` and `pair/prove` are charged ON ARRIVAL, every one of them and
 * not just the failures: on those two the WRITE is the cost, so a successful
 * probe is the expensive one.
 *
 * `pair/status` IS CHARGED AT ITS EXITS INSTEAD, AND ONE EXIT IS FREE: a call
 * that is signed, well formed and about the caller's OWN request
 * (`handlePairStatus`). The Connections page asks that every five seconds while
 * a code is on screen, and charging it on arrival locked an HONEST asker out
 * about forty seconds in, long before a friend had typed anything, with a row
 * that said the other instance had refused (the independent review of wire 4
 * measured `200 x8, 429 x4`). It is not an attempt at anything: it writes
 * nothing, and to reach that exit a caller must already hold a live request row
 * of its own, which cost it a charged `pair/request`. EVERY OTHER EXIT OF THE
 * STATUS CALL IS CHARGED AS BEFORE, so asking about ids that are not yours is
 * still probing and still locks the address out. NEVER `reset`: an honest beat
 * that cleared the counter would launder any number of bad calls made between
 * beats. What it costs, said plainly: a caller with a live request of its own
 * may poll it without limit for the ten minutes it lives, a signature check and
 * two indexed reads a time.
 *
 * THE COUNTS THAT PROTECT THE SECRET ARE NOT THIS ONE and are untouched: wrong
 * codes are counted on the owner's row (`pairing/incoming.ts`) and unproved
 * `approved` answers on the asking side's (`pairing/outgoing.ts`).
 *
 * THE ADDRESS IS THE VOUCHED ONE, not the socket peer. Both of the operator's
 * instances run behind a reverse proxy, where the socket peer is the proxy, so
 * keying on it put every caller in the world into one bucket and ten requests a
 * minute from anywhere took pairing offline for everybody (`{02x}`, from the
 * review of section 02 chunk B). That resolution is `client-address.ts` and it
 * now happens inside `peer-rate-limit.ts`, where the numbers and the
 * not-exempting-loopback decision already live, so every unauthenticated A2A
 * route gets it rather than each remembering to ask.
 */
function withinRateLimit(req: IncomingMessage, res: ServerResponse): boolean {
  const verdict = checkA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.pairing);
  if (!verdict.allowed) {
    res.setHeader("retry-after", String(verdict.retryAfterSeconds));
    refuse(res, 429, "too_many_requests");
    return false;
  }
  return true;
}

/** One attempt, to the caller's address. */
function chargePairingAttempt(req: IncomingMessage): void {
  chargeA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.pairing);
}

/** For a test that wants the next case to start from an empty counter. */
export { resetA2aPeerRateLimitsForTests as resetA2aPairingRateLimitForTests };

/** A pairing body is small by construction; anything larger is not one. */
const MAX_BODY_BYTES = 8 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * One refusal shape for everything.
 *
 * A peer gets a code it can act on and nothing it can probe with. The detail is
 * logged here, not returned: the difference between "no such agent" and "no
 * grant" is an operator fact, not a caller's.
 */
function refuse(res: ServerResponse, status: number, reason: string, detail?: string): void {
  if (detail) {
    log.info(`a2a pairing refused: ${reason} (${detail})`);
  }
  // The same token the body carries, on the header every A2A surface now sets,
  // so a caller that cannot read a body -- a HEAD, or a client that only looks
  // at headers -- meets one refusal vocabulary rather than a bare status.
  // Exactly the body's token and nothing more, so nothing here is newly
  // probeable: `transport/refusals.ts` carries the whole argument.
  res.setHeader(A2A_REFUSAL_HEADER, reason);
  sendJson(res, status, { error: reason });
}

type VerifiedPeerRequest<TBody> = {
  body: TBody;
  publicKey: string;
  keyId: string;
};

/**
 * The longest signature nonce this route will write down.
 *
 * Every Player One signer sends 16 random bytes, 22 characters of base64url
 * (`generateA2aNonce`). The nonce is the caller's own string, inside a header
 * Node lets grow to 16 KiB, and on this route the caller is anybody with a key
 * it minted a moment ago, so the row it buys is bounded here. A longer one is
 * refused as spent without being written.
 */
export const A2A_PAIRING_MAX_NONCE_CHARS = 128;

/**
 * Spend a signature's nonce, once, durably: the single-use half of the replay
 * defence every other signed A2A request already has (operator ruling D4,
 * 2026-09-26).
 *
 * Without it a captured `pair/prove` could be sent again inside the signature
 * window, and because the owner keeps the LATEST proof, an older one sent again
 * put back a stale proof and the friend's correct code was then refused (proved
 * by the review of pairing wire 4).
 *
 * WHAT THE WRITE COSTS, AND WHAT BOUNDS IT, because this route is
 * unauthenticated and its keys are self-certifying. One row, only once a
 * signature has verified, and only on `pair/request` and `pair/prove`, which are
 * already charged on arrival at ten a minute an address and already write a
 * row of their own. The row carries its expiry, the acceptance window and both
 * clock tolerances (`A2A_NONCE_RETENTION_MS`, twenty minutes), and every spend
 * sweeps the expired rows through the expiry index (`store/nonces.ts`), so the
 * table holds the charged calls of the last twenty minutes, and a quiet spell
 * leaves only what the next spend deletes first. The status poll spends
 * nothing: it is the one call an honest asker makes every five seconds, and it
 * writes no row of any kind.
 */
function spendPairingNonce(params: { keyId: string; nonce: string; expiresAtMs: number }): Promise<boolean> {
  if (params.nonce.length > A2A_PAIRING_MAX_NONCE_CHARS) {
    return Promise.resolve(false);
  }
  return consumeA2aNonce(params);
}

/**
 * Read, verify and self-certify one pairing request.
 *
 * The order matters: the origin is checked before the crypto, so a request
 * addressed to a host this instance does not answer for costs nothing; the
 * signature is checked before the body is trusted for anything at all; and the
 * key-id match is checked last, because it is the step that makes the presented
 * key mean something.
 */
async function verifyPeerRequest<TBody extends { publicKey?: unknown }>(params: {
  req: IncomingMessage;
  res: ServerResponse;
  origin: A2aOriginResolution;
  /**
   * TRUE for `pair/request` and `pair/prove`: charged here, whatever follows.
   * FALSE for `pair/status` only: nothing is charged on arrival, every refusal
   * below charges before it refuses, and a call that gets through is charged by
   * its handler at every exit but one (`withinRateLimit` says which and why).
   */
  chargeOnArrival: boolean;
  /**
   * TRUE for `pair/request` and `pair/prove`: the signature's nonce is spent,
   * so the same signed request a second time is refused `replayed_nonce`.
   * FALSE for `pair/status` only, which writes nothing (`spendPairingNonce`).
   */
  spendsNonce: boolean;
}): Promise<VerifiedPeerRequest<TBody> | null> {
  const { req, res, origin } = params;
  if ((req.method ?? "").toUpperCase() !== "POST") {
    refuse(res, 405, "method_not_allowed");
    return null;
  }
  if (!withinRateLimit(req, res)) {
    return null;
  }
  if (params.chargeOnArrival) {
    chargePairingAttempt(req);
  }
  // A refusal is an attempt on every call. Where the arrival was not charged,
  // the refusal is.
  const refuseCharged = (status: number, reason: string, detail?: string): null => {
    if (!params.chargeOnArrival) {
      chargePairingAttempt(req);
    }
    refuse(res, status, reason, detail);
    return null;
  };
  if (!origin.ok) {
    return refuseCharged(400, "wrong_origin", origin.detail);
  }
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return refuseCharged(503, "identity_unavailable", identity.detail);
  }

  // The shared reader, which is 02's and carries the same rule this route
  // learned the hard way: stop reading, never destroy, so the refusal has a
  // socket to go out on. It also refuses a declared length over the cap before
  // reading a byte.
  const read = await readA2aRequestBody(req, MAX_BODY_BYTES);
  if (!read.ok) {
    // `connection: close` because the rest of an oversized body is still on the
    // wire and nothing here is going to read it.
    res.setHeader("connection", "close");
    return refuseCharged(
      read.reason === "too_large" ? 413 : 400,
      read.reason === "too_large" ? "body_too_large" : "malformed_body",
    );
  }
  const raw = read.body.toString("utf8");
  let body: TBody;
  try {
    body = JSON.parse(raw) as TBody;
  } catch {
    return refuseCharged(400, "malformed_body");
  }
  // The version before the content. A build that does not speak this wire is
  // told so by name, rather than getting `malformed_body` for a field it has
  // never heard of.
  if (!isSupportedA2aPairingWireVersion((body as { v?: unknown }).v)) {
    return refuseCharged(
      400,
      A2A_UNSUPPORTED_WIRE_VERSION,
      `this instance speaks pairing wire ${A2A_PAIRING_WIRE_VERSION}`,
    );
  }
  const publicKey = typeof body.publicKey === "string" ? body.publicKey : "";
  if (!publicKey) {
    return refuseCharged(400, "missing_public_key");
  }

  const verification = await verifyA2aRequestSignature({
    method: "POST",
    url: origin.url,
    headers: req.headers,
    body: raw,
    // The key the caller presents IS the key we verify against. Self-certifying
    // on purpose: at first contact there is nothing else to check it with.
    lookupPeerPublicKey: (keyId) => (keyId === deriveKeyIdSafely(publicKey) ? publicKey : null),
    ...(params.spendsNonce ? { consumeNonce: spendPairingNonce } : {}),
  });
  if (!verification.ok) {
    return refuseCharged(401, verification.reason);
  }

  const derived = deriveKeyIdSafely(publicKey);
  if (!derived || derived !== verification.keyId) {
    // A signature that verifies against a key whose id is not the one it
    // claims. Cannot happen through our own client; refuse rather than reason
    // about which of the two to believe.
    return refuseCharged(401, "key_mismatch");
  }
  return { body, publicKey, keyId: derived };
}

function deriveKeyIdSafely(publicKey: string): string | null {
  try {
    return deriveA2aPeerKeyId(publicKey);
  } catch {
    return null;
  }
}

/**
 * The route handler. Returns true when it owned the request.
 *
 * Shaped as a prefix handler so the A2A protocol path section 02 adds
 * (`/__a2a__/agent/<id>`) lands beside these two rather than needing a second
 * registration.
 */
export async function a2aHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const path = (req.url ?? "").split("?")[0] ?? "";
  // The share card and its picture, which are GETs by a person's browser or by
  // an importing runtime and share nothing with the three signed POSTs below
  // but the prefix. It answers false for a path it does not own.
  if (await a2aShareHttpHandler(req, res)) {
    return true;
  }
  if (path === `${A2A_HTTP_ROUTE_PREFIX}/pair/request`) {
    await handlePairRequest(req, res);
    return true;
  }
  if (path === `${A2A_HTTP_ROUTE_PREFIX}/pair/prove`) {
    await handlePairProve(req, res);
    return true;
  }
  if (path === `${A2A_HTTP_ROUTE_PREFIX}/pair/status`) {
    await handlePairStatus(req, res);
    return true;
  }
  return false;
}

async function handlePairRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = resolveA2aRequestUrl(req);
  const verified = await verifyPeerRequest<A2aPairingRequestBody>({
    req,
    res,
    origin,
    chargeOnArrival: true,
    spendsNonce: true,
  });
  if (!verified) {
    return;
  }
  const { body } = verified;
  if (typeof body.shareToken !== "string") {
    refuse(res, 400, "malformed_body");
    return;
  }

  const recorded = await recordIncomingPairingRequest({
    requesterPublicKey: verified.publicKey,
    // An older asker still sends `label`, and it is read by nobody: it was that
    // person's name for THIS instance, not a name for theirs.
    shareToken: body.shareToken,
    // Where this caller may be called back. It is part of the SIGNED body, so
    // it is the caller's own claim proved with the caller's own key, and it is
    // in the transcript both proofs are over, so it cannot be swapped in
    // flight. A
    // non-string is simply absent: an unreadable address is no address, and a
    // pairing without one still works for everything but a later follow-up.
    ...(typeof body.returnOrigin === "string" ? { returnOrigin: body.returnOrigin } : {}),
  });

  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    refuse(res, 503, "identity_unavailable", identity.detail);
    return;
  }

  if (!recorded.ok && recorded.reason === "unknown_publication") {
    // AN AGENT WE DO NOT PUBLISH ANSWERS LIKE ONE WE DO.
    //
    // The 409 here was an existence oracle: one probe per name told a stranger
    // exactly which agents an instance publishes, and the route's own docstring
    // claimed the opposite. The reply below is the same shape, the same status
    // and the same fields as a real one, and NOTHING is recorded behind it --
    // no peer row, no request, no card. A requester that is genuinely waiting
    // on an agent this instance does not publish polls and reads `unknown`,
    // which is what a request nobody approved reads like anyway.
    // The token is NOT in the line: it is the secret in the URL somebody was
    // sent, and a journal that carried it would hand the link to anything that
    // can read logs. The fingerprint is enough to tell two probes apart.
    log.info(`a2a pairing decoy: no publication for share ${a2aShareTokenFingerprint(body.shareToken)}`);
    // REMEMBERED, NOT MINTED. A real publication dedups, so the same signed
    // body twice comes back with the same values; a decoy that minted
    // fresh ones each time was distinguishable in two probes, whatever its
    // shape. `pairing-decoy.ts` says what that cost and what bounds it.
    const decoy = a2aPairingDecoyFor({ requesterKeyId: verified.keyId, shareToken: body.shareToken });
    sendJson(res, 200, {
      v: A2A_PAIRING_WIRE_VERSION,
      requestId: decoy.requestId,
      expiresAtMs: decoy.expiresAtMs,
      peerPublicKey: identity.identity.publicKey,
      // AN AGENT ID FOR AN AGENT THAT DOES NOT EXIST, derived from the same
      // remembered decoy so two probes agree. A real reply carries the host's
      // own id for the agent behind the token, so an empty string here would be
      // the tell that used to be the 409.
      hostAgentId: decoy.hostAgentId,
    } satisfies A2aPairingRequestReply);
    return;
  }
  if (!recorded.ok) {
    // `already_granted` is 409-shaped from the caller's side and tells it
    // nothing it does not hold already; `identity_unavailable` is ours.
    refuse(res, recorded.reason === "identity_unavailable" ? 503 : 409, recorded.reason, recorded.detail);
    return;
  }

  // The same four fields the decoy above sends, in the same order, for the same
  // reason: before a person has approved, the two answers must be one answer.
  const reply: A2aPairingRequestReply = {
    v: A2A_PAIRING_WIRE_VERSION,
    requestId: recorded.request.requestId,
    expiresAtMs: recorded.request.expiresAtMs,
    peerPublicKey: identity.identity.publicKey,
    hostAgentId: recorded.publication.hostAgentId,
  };
  sendJson(res, 200, reply);
}

/**
 * The asking side's proof that it holds the secret, kept for our person to
 * check the secret against.
 *
 * Its own call rather than a field on the request, because the transcript it is
 * over names OUR request id and OUR key as the asking side saw them, and both
 * are in the reply to `pair/request`.
 *
 * ONE ANSWER FOR EVERYTHING THAT IS NOT A LIVE, PENDING REQUEST OF THIS PEER'S:
 * status 200 and `unknown`, for an id that never existed, one that expired, one
 * for another peer, one for another publication and one already approved. A
 * body whose proof is not the SHAPE of one is `malformed_body`, judged before
 * any row is read, so it says nothing about what exists.
 */
async function handlePairProve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = resolveA2aRequestUrl(req);
  const verified = await verifyPeerRequest<A2aPairingProveBody>({
    req,
    res,
    origin,
    chargeOnArrival: true,
    spendsNonce: true,
  });
  if (!verified) {
    return;
  }
  const { body } = verified;
  if (typeof body.requestId !== "string" || typeof body.shareToken !== "string" || typeof body.proof !== "string") {
    refuse(res, 400, "malformed_body");
    return;
  }
  const recorded = await recordIncomingPairingProof({
    requesterPublicKey: verified.publicKey,
    requestId: body.requestId,
    shareToken: body.shareToken,
    proof: body.proof,
  });
  if (!recorded.ok && recorded.reason === "bad_proof") {
    refuse(res, 400, "malformed_body");
    return;
  }
  if (!recorded.ok) {
    sendJson(res, 200, { v: A2A_PAIRING_WIRE_VERSION, state: "unknown" } satisfies A2aPairingProveReply);
    return;
  }
  sendJson(res, 200, { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } satisfies A2aPairingProveReply);
}

async function handlePairStatus(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = resolveA2aRequestUrl(req);
  // NOT CHARGED ON ARRIVAL, the one call that is not: see `withinRateLimit`.
  // From here every exit charges, except the one further down that is about
  // the caller's own request. And no nonce is spent: a poll writes no row.
  const verified = await verifyPeerRequest<A2aPairingStatusBody>({
    req,
    res,
    origin,
    chargeOnArrival: false,
    spendsNonce: false,
  });
  if (!verified) {
    return;
  }
  if (typeof verified.body.requestId !== "string" || typeof verified.body.shareToken !== "string") {
    chargePairingAttempt(req);
    refuse(res, 400, "malformed_body");
    return;
  }

  const identity = loadA2aInstanceIdentity();
  const self = await ensureSelfA2aPeer();
  if (!identity.ok || !self.ok) {
    chargePairingAttempt(req);
    refuse(res, 503, "identity_unavailable");
    return;
  }
  const peer = getA2aPeerByKeyId(verified.keyId);
  const unknown: A2aPairingStatusReply = {
    v: A2A_PAIRING_WIRE_VERSION,
    state: "unknown",
    peerPublicKey: identity.identity.publicKey,
    hostAgentId: "",
  };
  if (!peer) {
    chargePairingAttempt(req);
    sendJson(res, 200, unknown);
    return;
  }

  // THE ANSWER IS ABOUT ONE AGENT, THE ONE THE CALLER NAMED.
  //
  // It used to be about the caller: any live grant to this peer answered
  // `approved`, whatever the caller had asked about. A peer holding one grant
  // could therefore ask for a second agent, be ignored or refused, poll, read
  // `approved`, and register an import nobody granted -- which is
  // `docs/access.md`'s "reusing identity never reuses approval" broken by the
  // endpoint that exists to report approval. Found by the independent review of
  // chunks B and C. The publication is resolved from the id in the body, and
  // every answer below is about that publication alone.
  const named = findSelfPublicationByShareToken(verified.body.shareToken);

  // The request THIS caller named, if it is this caller's and for that
  // publication. Bound three ways, because its row carries our proof and that
  // goes to nobody but the peer it was made for.
  const row = getA2aPairingRequest(verified.body.requestId);
  const request =
    named &&
    row &&
    row.direction === A2A_INCOMING_GRANT_DIRECTION &&
    row.granteePeerId === peer.peerId &&
    row.publicationId === named.publicationId
      ? row
      : null;

  // THE ONE FREE EXIT, AND IT IS THIS BINDING AND NOTHING WIDER. The caller is
  // authenticated by signature, the body is well formed, and the row it named
  // is its own, for the publication its token names: that is the asking side's
  // page on its five second beat, pending or approved, and it is not an
  // attempt at anything. Without such a row the call is about something that
  // is not the caller's (an id it made up, another peer's, another agent's, one
  // that has gone), and it is charged exactly as it always was.
  if (!request) {
    chargePairingAttempt(req);
  }

  // A pending request first: while one is live and nobody has entered the
  // secret, the answer is `pending` whatever else is true.
  if (named && request && !request.ownerProof) {
    sendJson(res, 200, {
      v: A2A_PAIRING_WIRE_VERSION,
      state: "pending",
      peerPublicKey: identity.identity.publicKey,
      hostAgentId: named.hostAgentId,
    } satisfies A2aPairingStatusReply);
    return;
  }

  // The request is gone. Approved is a live grant for THIS peer on THAT
  // publication; anything else is `unknown`, and the caller is not told which
  // of the several "anything else"s it was -- an id that never existed, one
  // that expired, one that was rejected, and an agent this instance does not
  // publish all read the same.
  const grant = named
    ? findLiveA2aGrant({
        direction: A2A_INCOMING_GRANT_DIRECTION,
        granteePeerId: peer.peerId,
        publicationId: named.publicationId,
      })
    : null;
  if (!named || grant?.state !== "active") {
    sendJson(res, 200, unknown);
    return;
  }
  sendJson(res, 200, {
    v: A2A_PAIRING_WIRE_VERSION,
    state: "approved",
    peerPublicKey: identity.identity.publicKey,
    // NO DISPLAY NAME. It used to ride here, which made this reply a second
    // owner of a fact the share card now owns; the requester refreshes the
    // whole profile -- name, description and picture -- from the card on a
    // fresh pairing, through the outbound guard.
    hostAgentId: named.hostAgentId,
    // OUR PROOF, which is what makes this `approved` worth anything to the
    // asking side: it imports nothing without verifying it. Written by the
    // approval that consumed the request, and here for as long as that row
    // lives. After that the grant still reads `approved` with no proof, which
    // tells a peer only what calling the agent would tell it, and a requester
    // that never fetched the proof pairs again.
    ...(request?.ownerProof ? { proof: request.ownerProof } : {}),
  } satisfies A2aPairingStatusReply);
}

/**
 * Our own publications only.
 *
 * Read through the self peer rather than over the whole table, because the
 * table also holds the ones PEERS host and a status reply must never name one
 * of those.
 */
function selfPublications(): A2aPublishedAgent[] {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return [];
  }
  const self = getA2aPeerByKeyId(identity.identity.keyId);
  return self ? listA2aPublishedAgents(self.peerId) : [];
}

/**
 * The publication a caller's SHARE TOKEN names, among OURS. Null otherwise.
 *
 * Resolved through our own publications rather than by a bare token lookup: the
 * table also holds rows for publications peers host, carrying tokens our own
 * person pasted, and answering a status call about one of those would be this
 * instance reporting on somebody else's approval.
 */
function findSelfPublicationByShareToken(shareToken: string): A2aPublishedAgent | null {
  return selfPublications().find((publication) => publication.shareToken === shareToken) ?? null;
}
