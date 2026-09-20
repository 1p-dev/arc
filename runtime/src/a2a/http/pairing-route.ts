/**
 * The two HTTP endpoints a peer reaches during pairing.
 *
 *   POST /__a2a__/pair/request   a peer asks to use one of our published agents
 *   POST /__a2a__/pair/status    it asks whether a person here has approved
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
 * nothing about WHO holds it, which is exactly what the human code settles.
 *
 * WHAT THE HANDLERS WILL NOT SAY. A status reply is `pending`, `approved` or
 * `unknown`, and `unknown` covers an id that never existed, one that expired
 * and one whose attempts ran out. Nothing here tells a caller which agents this
 * instance publishes, whether a peer is known, or how many tries are left.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { verifyA2aRequestSignature } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { findLiveA2aGrant } from "../store/grants.js";
import { getA2aPairingRequest } from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeerByKeyId } from "../store/peers.js";
import { listA2aPublishedAgents } from "../store/publications.js";
import type { A2aPublishedAgent } from "../store/types.js";
import { recordIncomingPairingRequest } from "../pairing/incoming.js";
import type {
  A2aPairingRequestBody,
  A2aPairingRequestReply,
  A2aPairingStatusBody,
  A2aPairingStatusReply,
} from "../pairing/peer-client.js";
import { A2A_HTTP_ROUTE_PREFIX } from "../pairing/peer-client.js";
import { resolveA2aRequestUrl, type A2aOriginResolution } from "./request-url.js";

const log = createSubsystemLogger("a2a-pairing");

/** A pairing body is small by construction; anything larger is not one. */
const MAX_BODY_BYTES = 8 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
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
  sendJson(res, status, { error: reason });
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  return await new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(null));
  });
}

type VerifiedPeerRequest<TBody> = {
  body: TBody;
  publicKey: string;
  keyId: string;
};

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
}): Promise<VerifiedPeerRequest<TBody> | null> {
  const { req, res, origin } = params;
  if ((req.method ?? "").toUpperCase() !== "POST") {
    refuse(res, 405, "method_not_allowed");
    return null;
  }
  if (!origin.ok) {
    refuse(res, 400, "wrong_origin", origin.detail);
    return null;
  }
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    refuse(res, 503, "identity_unavailable", identity.detail);
    return null;
  }

  const raw = await readBody(req);
  if (raw === null) {
    refuse(res, 413, "body_too_large");
    return null;
  }
  let body: TBody;
  try {
    body = JSON.parse(raw) as TBody;
  } catch {
    refuse(res, 400, "malformed_body");
    return null;
  }
  const publicKey = typeof body.publicKey === "string" ? body.publicKey : "";
  if (!publicKey) {
    refuse(res, 400, "missing_public_key");
    return null;
  }

  const verification = await verifyA2aRequestSignature({
    method: "POST",
    url: origin.url,
    headers: req.headers,
    body: raw,
    // The key the caller presents IS the key we verify against. Self-certifying
    // on purpose: at first contact there is nothing else to check it with.
    lookupPeerPublicKey: (keyId) => (keyId === deriveKeyIdSafely(publicKey) ? publicKey : null),
  });
  if (!verification.ok) {
    refuse(res, 401, verification.reason);
    return null;
  }

  const derived = deriveKeyIdSafely(publicKey);
  if (!derived || derived !== verification.keyId) {
    // A signature that verifies against a key whose id is not the one it
    // claims. Cannot happen through our own client; refuse rather than reason
    // about which of the two to believe.
    refuse(res, 401, "key_mismatch");
    return null;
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
  if (path === `${A2A_HTTP_ROUTE_PREFIX}/pair/request`) {
    await handlePairRequest(req, res);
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
  const verified = await verifyPeerRequest<A2aPairingRequestBody>({ req, res, origin });
  if (!verified) {
    return;
  }
  const { body } = verified;
  if (typeof body.hostAgentId !== "string" || typeof body.codeCommitment !== "string") {
    refuse(res, 400, "malformed_body");
    return;
  }

  const recorded = await recordIncomingPairingRequest({
    requesterPublicKey: verified.publicKey,
    ...(typeof body.label === "string" ? { requesterLabel: body.label } : {}),
    hostAgentId: body.hostAgentId,
    codeCommitment: body.codeCommitment,
  });
  if (!recorded.ok) {
    // `unknown_publication` and `already_granted` are both 409-shaped from the
    // caller's side: nothing it sends will change the answer right now.
    refuse(res, recorded.reason === "identity_unavailable" ? 503 : 409, recorded.reason, recorded.detail);
    return;
  }

  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    refuse(res, 503, "identity_unavailable", identity.detail);
    return;
  }
  const reply: A2aPairingRequestReply = {
    requestId: recorded.request.requestId,
    expiresAtMs: recorded.request.expiresAtMs,
    peerPublicKey: identity.identity.publicKey,
    hostAgentId: recorded.publication.hostAgentId,
    ...(recorded.publication.displayName ? { displayName: recorded.publication.displayName } : {}),
  };
  sendJson(res, 200, reply);
}

async function handlePairStatus(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = resolveA2aRequestUrl(req);
  const verified = await verifyPeerRequest<A2aPairingStatusBody>({ req, res, origin });
  if (!verified) {
    return;
  }
  if (typeof verified.body.requestId !== "string" || typeof verified.body.hostAgentId !== "string") {
    refuse(res, 400, "malformed_body");
    return;
  }

  const identity = loadA2aInstanceIdentity();
  const self = await ensureSelfA2aPeer();
  if (!identity.ok || !self.ok) {
    refuse(res, 503, "identity_unavailable");
    return;
  }
  const peer = getA2aPeerByKeyId(verified.keyId);
  const unknown: A2aPairingStatusReply = {
    state: "unknown",
    peerPublicKey: identity.identity.publicKey,
    hostAgentId: "",
  };
  if (!peer) {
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
  const named = findSelfPublicationByAgentId(verified.body.hostAgentId);

  // A pending request first: while one is live the answer is `pending`
  // whatever else is true.
  const pending = getA2aPairingRequest(verified.body.requestId);
  if (
    named &&
    pending &&
    pending.direction === A2A_INCOMING_GRANT_DIRECTION &&
    pending.granteePeerId === peer.peerId &&
    pending.publicationId === named.publicationId
  ) {
    sendJson(res, 200, {
      state: "pending",
      peerPublicKey: identity.identity.publicKey,
      hostAgentId: named.hostAgentId,
      ...(named.displayName ? { displayName: named.displayName } : {}),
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
    state: "approved",
    peerPublicKey: identity.identity.publicKey,
    hostAgentId: named.hostAgentId,
    ...(named.displayName ? { displayName: named.displayName } : {}),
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

/** The publication a caller named, among OURS. Null for anything else. */
function findSelfPublicationByAgentId(hostAgentId: string): A2aPublishedAgent | null {
  return selfPublications().find((publication) => publication.hostAgentId === hostAgentId) ?? null;
}
