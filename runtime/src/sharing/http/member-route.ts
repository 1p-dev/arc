/**
 * `POST /__a2a__/shares/<shareId>/<verb>` (D1, D3; findings 3 and 8). The
 * order, after the protocol route's: POST, a known shape, the address limit,
 * the verb's body cap (declared, then read), the origin, the roster gate,
 * the per-key limit on what an authorised member may cost (the owner's roster
 * push and a leave exempt), the body, the pull-before-handle rule when the
 * body carries a newer roster number than this side holds, and only then the
 * verb. A refusal is charged to the address.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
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
import { refuseA2aRequest } from "../../a2a/transport/refusals.js";
import { A2A_REFUSAL_HEADER } from "../../canon/wire-headers.js";
import { authorizeShareMemberRequest } from "../member-auth.js";
import { isShareUuid } from "../paths.js";
import { pullRosterFromOwner } from "../roster-receive.js";
import { findShareRosterMemberByKey } from "../store-roster.js";
import { getShareByLocalId } from "../store.js";
import {
  SHARE_MEMBER_PATH_PREFIX,
  SHARE_MEMBER_VERBS,
  SHARE_VERB_MAX_BODY_BYTES,
  type ShareMemberVerb,
  type ShareWireRefusal,
} from "../types.js";
import {
  handleAnnounceVerb,
  handleFetchVerb,
  handleLeaveVerb,
  handleMessageVerb,
  handleRosterVerb,
  type VerbAnswer,
} from "../verbs.js";
import {
  bodyRosterNumber,
  readShareAnnounce,
  readShareFetch,
  readShareLeave,
  readShareMessage,
  readShareRosterVerb,
} from "../wire.js";

export const SHARE_MEMBER_ROUTE_PREFIX = SHARE_MEMBER_PATH_PREFIX.replace(/\/$/, "");

const STAGE = "share-member";

function isVerb(value: string | undefined): value is ShareMemberVerb {
  return (SHARE_MEMBER_VERBS as readonly string[]).includes(value ?? "");
}

function refuse(req: IncomingMessage, res: ServerResponse, status: number, reason: string, charge = true): true {
  if (charge) {
    chargeA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.shareMember);
  }
  refuseA2aRequest(res, { status, reason, stage: STAGE });
  return true;
}

function answer(res: ServerResponse, result: VerbAnswer): void {
  const body = JSON.stringify(result.ok ? result.body : { error: result.reason, ...result.extra });
  res.writeHead(result.ok ? 200 : result.status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...(result.ok ? {} : { [A2A_REFUSAL_HEADER]: result.reason }),
  });
  res.end(body);
}

/** Routes `/__a2a__/shares/...`; answers true when it owned the request. */
export async function shareMemberHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://route.invalid");
  if (!url.pathname.startsWith(SHARE_MEMBER_PATH_PREFIX)) {
    return false;
  }
  if ((req.method ?? "").toUpperCase() !== "POST") {
    return refuse(req, res, 405, "method_not_allowed", false);
  }
  const [shareId, verb, ...rest] = url.pathname.slice(SHARE_MEMBER_PATH_PREFIX.length).split("/");
  if (rest.length > 0 || !isShareUuid(shareId) || !isVerb(verb)) {
    return refuse(req, res, 404, "not_found", false);
  }
  const limit = checkA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.shareMember);
  if (!limit.allowed) {
    res.setHeader("retry-after", String(limit.retryAfterSeconds));
    return refuse(req, res, 429, "rate_limited", false);
  }
  const read = await readA2aRequestBody(req, SHARE_VERB_MAX_BODY_BYTES[verb]);
  if (!read.ok) {
    res.setHeader("connection", "close");
    return refuse(
      req,
      res,
      read.reason === "too_large" ? 413 : 400,
      read.reason === "too_large" ? "too_large" : "bad_body",
    );
  }
  const origin = resolveA2aRequestUrl(req);
  if (!origin.ok) {
    return refuse(req, res, 400, "wrong_origin");
  }
  const raw = read.body.toString("utf8");
  const auth = await authorizeShareMemberRequest({
    shareId,
    verb,
    method: "POST",
    url: origin.url,
    headers: req.headers,
    body: raw,
    expectedOrigin: origin.origin,
  });
  if (!auth.ok) {
    return refuse(req, res, auth.status, auth.reason);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse(req, res, 400, "bad_body");
  }
  const sender = auth.sender;
  const exempt = verb === "leave" || (verb === "roster" && (sender === null || sender.isOwner));
  if (sender && !exempt) {
    const keyLimit = checkA2aKeyRateLimit(sender.keyId, A2A_KEY_RATE_LIMIT_SCOPES.shareMember);
    if (!keyLimit.allowed) {
      res.setHeader("retry-after", String(keyLimit.retryAfterSeconds));
      return refuse(req, res, 429, "rate_limited", false);
    }
    chargeA2aKeyRateLimit(sender.keyId, A2A_KEY_RATE_LIMIT_SCOPES.shareMember);
  }
  const now = Date.now();
  let share = auth.share;
  // A body from a member says which roster it holds; a member that holds an
  // older one learns the newer from the owner before it believes the sender (finding 3).
  const carried = verb === "roster" || verb === "leave" ? null : bodyRosterNumber(parsed);
  if (carried !== null && share.role === "member" && carried > share.rosterNumber) {
    await pullRosterFromOwner(share.localId, now);
    share = getShareByLocalId(share.localId) ?? share;
    if (share.state !== "active" || (sender && !findShareRosterMemberByKey(share.localId, sender.keyId))) {
      return refuse(req, res, 401, "not_on_roster");
    }
  }
  answer(res, await dispatch(verb, share, sender, parsed, read.body.length, now));
  return true;
}

async function dispatch(
  verb: ShareMemberVerb,
  share: Parameters<typeof handleRosterVerb>[0],
  sender: Parameters<typeof handleRosterVerb>[1],
  parsed: unknown,
  bytes: number,
  now: number,
): Promise<VerbAnswer> {
  const badBody = (reason: ShareWireRefusal): VerbAnswer => ({ ok: false, status: 400, reason });
  if (verb === "roster") {
    const body = readShareRosterVerb(parsed);
    return body.ok ? await handleRosterVerb(share, sender, body.value, now) : badBody(body.reason);
  }
  if (!sender) {
    return { ok: false, status: 401, reason: "not_on_roster" };
  }
  if (verb === "announce") {
    const body = readShareAnnounce(parsed);
    return body.ok ? await handleAnnounceVerb(share, sender, body.value, bytes, now) : badBody(body.reason);
  }
  if (verb === "message") {
    const body = readShareMessage(parsed);
    return body.ok ? await handleMessageVerb(share, sender, body.value, bytes) : badBody(body.reason);
  }
  if (verb === "fetch") {
    const body = readShareFetch(parsed);
    return body.ok ? await handleFetchVerb(share, sender, body.value) : badBody(body.reason);
  }
  const body = readShareLeave(parsed);
  return body.ok ? await handleLeaveVerb(share, sender, now) : badBody(body.reason);
}
