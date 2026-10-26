/**
 * The share link's route (D1): `GET /__a2a__/join/<token>` and
 * `POST /__a2a__/join/<token>/ask`.
 *
 * The GET answers one neutral body for every token, known or not, behind the
 * pairing card's answer floor: a link names nothing to whoever fetches it. The
 * ask is a stranger's first contact, so it is bounded before it is read
 * (address limit charged on arrival, declared and read body cap), proved
 * before it is trusted (origin, identity, a self-certifying RFC 9421
 * signature with a bounded nonce spent, the key id matching its key, never our
 * own key, a per-key limit), and only then looked up. From the lookup on,
 * every outcome answers `waiting` with the same shape behind the same floor:
 * a real request, or the derived decoy (finding 23), so the ask is no
 * existence oracle (findings 19 and 22).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { holdUntilFloor } from "../../a2a/http/answer-floor.js";
import { resolveA2aClientAddress } from "../../a2a/http/client-address.js";
import {
  A2A_KEY_RATE_LIMIT_SCOPES,
  A2A_PEER_RATE_LIMIT_SCOPES,
  chargeA2aKeyRateLimit,
  chargeA2aPeerRateLimit,
  checkA2aKeyRateLimit,
  checkA2aPeerRateLimit,
} from "../../a2a/http/peer-rate-limit.js";
import { readA2aRequestBody } from "../../a2a/http/request-body.js";
import { resolveA2aRequestUrl } from "../../a2a/http/request-url.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { verifyA2aRequestSignature } from "../../a2a/request-auth.js";
import { consumeA2aNonce } from "../../a2a/store/nonces.js";
import { deriveA2aPeerKeyId } from "../../a2a/store/peers.js";
import { refuseA2aRequest } from "../../a2a/transport/refusals.js";
import { shareAllowsPlainHttp, shareLinkDigest } from "../link.js";
import { receiveShareAsk } from "../requests.js";
import { SHARE_ASK_MAX_BODY_BYTES, SHARE_JOIN_PATH_PREFIX, SHARE_WIRE_VERSION } from "../types.js";
import { readShareAskBody } from "../wire.js";
import { shareAskDecoy } from "./ask-decoy.js";

/** The route prefix, without the trailing slash, for registration. */
export const SHARE_JOIN_ROUTE_PREFIX = SHARE_JOIN_PATH_PREFIX.replace(/\/$/, "");

const NEUTRAL_LINK_BODY = JSON.stringify({
  v: SHARE_WIRE_VERSION,
  kind: "player-one-share",
  say: "This is a Player One share link. Paste it into your own Player One to ask to join.",
});

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,256}$/;
const MAX_NONCE_CHARS = 128;
const STAGE = "share-join";

function refuse(res: ServerResponse, status: number, reason: string): true {
  refuseA2aRequest(res, { status, reason, stage: STAGE });
  return true;
}

function sendJson(res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extra,
  });
  res.end(body);
}

function keyIdOf(publicKey: string): string | null {
  try {
    return deriveA2aPeerKeyId(publicKey);
  } catch {
    return null;
  }
}

/** Routes `/__a2a__/join/...`; answers true when it owned the request. */
export async function shareJoinHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://route.invalid");
  if (!url.pathname.startsWith(SHARE_JOIN_PATH_PREFIX)) {
    return false;
  }
  const segments = url.pathname.slice(SHARE_JOIN_PATH_PREFIX.length).split("/");
  const method = (req.method ?? "").toUpperCase();
  if (segments.length === 1 && segments[0]) {
    if (method !== "GET" && method !== "HEAD") {
      return refuse(res, 405, "method_not_allowed");
    }
    const startedAt = process.hrtime.bigint();
    await holdUntilFloor(startedAt);
    sendJson(res, 200, NEUTRAL_LINK_BODY);
    return true;
  }
  if (segments.length !== 2 || segments[1] !== "ask" || !TOKEN_SHAPE.test(segments[0] ?? "")) {
    return refuse(res, 404, "not_found");
  }
  if (method !== "POST") {
    return refuse(res, 405, "method_not_allowed");
  }
  return await handleAsk(req, res, segments[0] ?? "");
}

async function handleAsk(req: IncomingMessage, res: ServerResponse, token: string): Promise<true> {
  const verdict = checkA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.shareJoin);
  if (!verdict.allowed) {
    res.setHeader("retry-after", String(verdict.retryAfterSeconds));
    return refuse(res, 429, "rate_limited");
  }
  chargeA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.shareJoin);
  const origin = resolveA2aRequestUrl(req);
  if (!origin.ok) {
    return refuse(res, 400, "wrong_origin");
  }
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return refuse(res, 503, "identity_unavailable");
  }
  const read = await readA2aRequestBody(req, SHARE_ASK_MAX_BODY_BYTES);
  if (!read.ok) {
    res.setHeader("connection", "close");
    return refuse(res, read.reason === "too_large" ? 413 : 400, read.reason === "too_large" ? "too_large" : "bad_body");
  }
  const raw = read.body.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse(res, 400, "bad_body");
  }
  if ((parsed as { v?: unknown } | null)?.v !== SHARE_WIRE_VERSION) {
    return refuse(res, 400, "bad_body");
  }
  const publicKey = (parsed as { publicKey?: unknown }).publicKey;
  const presentedKeyId = typeof publicKey === "string" ? keyIdOf(publicKey) : null;
  if (typeof publicKey !== "string" || !presentedKeyId) {
    return refuse(res, 400, "bad_body");
  }
  const verification = await verifyA2aRequestSignature({
    method: "POST",
    url: origin.url,
    headers: req.headers,
    body: raw,
    lookupPeerPublicKey: (keyId) => (keyId === presentedKeyId ? publicKey : null),
    consumeNonce: (params) => (params.nonce.length > MAX_NONCE_CHARS ? false : consumeA2aNonce(params)),
  });
  if (!verification.ok) {
    return refuse(res, 401, verification.reason === "unknown_peer" ? "key_mismatch" : "bad_signature");
  }
  if (verification.keyId !== presentedKeyId) {
    return refuse(res, 401, "key_mismatch");
  }
  if (presentedKeyId === identity.identity.keyId) {
    return refuse(res, 403, "self_peer");
  }
  const keyVerdict = checkA2aKeyRateLimit(presentedKeyId, A2A_KEY_RATE_LIMIT_SCOPES.shareAsk);
  if (!keyVerdict.allowed) {
    res.setHeader("retry-after", String(keyVerdict.retryAfterSeconds));
    return refuse(res, 429, "rate_limited");
  }
  chargeA2aKeyRateLimit(presentedKeyId, A2A_KEY_RATE_LIMIT_SCOPES.shareAsk);
  const body = readShareAskBody(parsed, shareAllowsPlainHttp());
  if (!body.ok) {
    return refuse(res, 400, body.reason);
  }
  // From here every outcome is `waiting`, with the same shape, behind the same
  // floor, except an address naming this instance, refused before the token is read.
  const startedAt = process.hrtime.bigint();
  const client = resolveA2aClientAddress(req);
  const outcome = await receiveShareAsk({
    token,
    askerKeyId: presentedKeyId,
    body: body.value,
    clientAddress: typeof client === "string" ? client : null,
    now: Date.now(),
  });
  if (outcome.kind === "refused") {
    return refuse(res, 400, outcome.reason);
  }
  const ids =
    outcome.kind === "real"
      ? { requestId: outcome.requestId, shareId: outcome.shareId }
      : shareAskDecoy({ keyId: presentedKeyId, tokenDigest: shareLinkDigest(token) ?? token });
  await holdUntilFloor(startedAt);
  if (!ids) {
    return refuse(res, 503, "identity_unavailable");
  }
  sendJson(
    res,
    200,
    JSON.stringify({
      v: SHARE_WIRE_VERSION,
      state: "waiting",
      requestId: ids.requestId,
      shareId: ids.shareId,
      owner: { keyId: identity.identity.keyId, publicKey: identity.identity.publicKey },
    }),
  );
  return true;
}
