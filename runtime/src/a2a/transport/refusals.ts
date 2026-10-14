/**
 * Every way the A2A protocol route says no, in one vocabulary with one shape.
 *
 * TWO CHANNELS, BECAUSE THERE ARE TWO LAYERS, AND BOTH CARRY A TOKEN.
 *
 *   HTTP      everything decided before the JSON-RPC handler runs: the method,
 *             the size, the rate limit, the origin, the signature, the grant,
 *             the envelope and the hop bound. The body is `{"error":"<token>"}`
 *             with a status, which is byte-for-byte the shape 01's pairing
 *             route already uses, so a peer meets ONE refusal format across
 *             both of this instance's A2A surfaces.
 *   JSON-RPC  everything that can only be decided once the message has been
 *             parsed and its conversation resolved: an unknown context, a
 *             deleted chat, a grant revoked between the authorization and the
 *             delivery. Those ride an SDK `A2AError` whose
 *             `data[0].metadata.playerOneReason` is the same token vocabulary.
 *
 * WHY `UnsupportedOperationError` CARRIES ALL OF THE SECOND KIND. A2A's error
 * set has no member for "that conversation is not one I know" or "a person
 * ended this grant a moment ago", and minting a JSON-RPC code of our own would
 * be inventing protocol -- which `docs/access.md` forbids for the auth profile
 * and which is no better here. So the SDK's "this server will not do that"
 * carries the refusal and the TOKEN is the thing to branch on, in the one place
 * the A2A spec leaves for exactly this (`ErrorInfo.metadata`).
 *
 * THE DETAIL IS LOGGED, NEVER RETURNED. Same rule as 01's route: the difference
 * between "no such publication" and "no grant" is an operator fact, not a
 * caller's. The peer gets the token; the sentence goes to the log line.
 *
 * ONE TAGGED LINE PER REFUSAL, and it is `evt=` plus `key=value` fields so a
 * log reader greps rather than parses prose.
 */

import type { ServerResponse } from "node:http";
import { A2A_REFUSAL_HEADER } from "../../canon/wire-headers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { A2aExchangeRefusal } from "../conversation/native-state.js";
import type { A2aChatJoinHostRefusal } from "../invites/join-refusals.js";
import type { A2aAuthorizationDenialReason } from "../service.js";
import type { A2aWireRefusalReason } from "../wire/envelope.js";

const log = createSubsystemLogger("a2a-protocol");

/** The refusals this route decides for itself, before anything else has run. */
export const A2A_ROUTE_REFUSALS = {
  methodNotAllowed: "method_not_allowed",
  unknownPath: "unknown_path",
  /** The request envelope itself is over the cap. */
  bodyTooLarge: "body_too_large",
  /**
   * The envelope fitted and the MESSAGE did not.
   *
   * A distinct token from `body_too_large` on purpose: the two are fixed by
   * different things at the other end, and the inline user-turn limit is a
   * property of the receiving queue rather than of HTTP.
   */
  messageTooLarge: "message_too_large",
  tooManyRequests: "too_many_requests",
  malformedBody: "malformed_body",
  /** The hop chain ran past the bound a local exchange stops at. */
  hopLimitExceeded: "hop_limit_exceeded",
} as const;

export type A2aRouteRefusal = (typeof A2A_ROUTE_REFUSALS)[keyof typeof A2A_ROUTE_REFUSALS];

/**
 * Every token this route can put on the wire.
 *
 * The three unions are deliberately merged rather than renamed: an
 * authorization denial already has a token 01 owns, a wire refusal already has
 * one the envelope module owns, and an exchange refusal already has one
 * `conversation/native-state.ts` owns. Restating any of them here would be a
 * second spelling of somebody else's fact.
 */
export type A2aRefusalToken =
  | A2aRouteRefusal
  | A2aAuthorizationDenialReason
  | A2aWireRefusalReason
  | A2aExchangeRefusal
  /** A join refused by the host, said as it is (`invites/join-refusals.ts` says why). */
  | A2aChatJoinHostRefusal;

/**
 * The HTTP status for a wire-level refusal.
 *
 * A request this build cannot read is 400; a bound this instance enforces is
 * 403. Authorization denials do NOT come through here: `authorizeA2aRequest`
 * already decided 401, 403 or 503 and the route echoes its answer rather than
 * mapping it a second time.
 */
export const A2A_WIRE_REFUSAL_STATUS: Readonly<Record<A2aWireRefusalReason, 400>> = {
  wire_envelope_absent: 400,
  wire_envelope_malformed: 400,
  wire_version_unsupported: 400,
};

/**
 * What a peer is told for each exchange refusal, and what is only logged.
 *
 * `satisfies Record<A2aExchangeRefusal, ...>` rather than a lookup with a
 * fallback: when the ingress lane adds a refusal to that union, `pnpm tsgo`
 * fails here until somebody decides what a peer should be told, instead of a
 * new cause silently arriving as a generic internal error.
 */
export const A2A_EXCHANGE_REFUSAL_WIRE_TOKEN = {
  grant_revoked: "grant_revoked",
  grant_pending: "grant_pending",
  no_transport: "unknown_context",
  not_imported: "unknown_context",
  unmapped: "unknown_context",
  unknown_grant: "unknown_context",
  unknown_publication: "unknown_context",
  unknown_peer: "unknown_context",
  unknown_context: "unknown_context",
  chat_deleted: "chat_deleted",
  unknown_target: "unknown_context",
  // An unreadable frozen return route is this instance's own fault and not
  // something a peer can act on, so it collapses with the rest: the operator
  // fact is in the log line.
  return_route_unreadable: "unknown_context",
  message_too_large: "message_too_large",
  // Never reaches a peer: it is refused before anything leaves. Mapped anyway,
  // because the exhaustiveness above is what makes that claim checkable.
  nothing_to_send: "unknown_context",
  files_not_offered: "unknown_context",
  // Both are refusals of a LOCAL caller on a surface this instance has not
  // built yet, so no peer is waiting on either. Same reason they collapse.
  direct_chat_only: "unknown_context",
  no_return_channel: "unknown_context",
  // Its own token: the peer holds a grant, so telling it that it has spent
  // what that grant may spend discloses nothing it did not already know, and
  // it is the one refusal here a peer can act on by waiting.
  grant_budget_exceeded: "grant_budget_exceeded",
  peer_unreachable: "unknown_context",
  peer_refused: "unknown_context",
  wire_version_unsupported: "wire_version_unsupported",
  hop_limit_exceeded: "hop_limit_exceeded",
} as const satisfies Record<A2aExchangeRefusal, string>;

/**
 * The token a peer sees for one exchange refusal.
 *
 * Several causes collapse onto `unknown_context`, and that is the point: the
 * difference between "this instance has no mapping for your context", "the
 * agent behind it is gone" and "we could not reach a third party" is an
 * operator fact. Telling a peer which one it was is the existence oracle 01
 * closed on the pairing route, arriving through a different door.
 */
export function a2aExchangeRefusalToken(reason: A2aExchangeRefusal): string {
  return A2A_EXCHANGE_REFUSAL_WIRE_TOKEN[reason];
}

export type A2aRefusalLogFields = Record<string, string | number | undefined>;

/**
 * One line per refusal, tagged, with `key=value` fields.
 *
 * Exported so the route and the request handler emit the same line whichever
 * channel answers, and so a test can assert a refusal was RECORDED as well as
 * returned -- a refusal nobody can find in a log is half a refusal.
 */
export function logA2aRefusal(params: {
  stage: string;
  reason: string;
  detail?: string;
  fields?: A2aRefusalLogFields;
}): void {
  const fields = Object.entries(params.fields ?? {})
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([key, value]) => ` ${key}=${String(value)}`)
    .join("");
  const detail = params.detail ? ` detail=${JSON.stringify(params.detail)}` : "";
  log.info(`evt=a2a_refused stage=${params.stage} reason=${params.reason}${fields}${detail}`);
}

/**
 * The JSON body of every HTTP-level refusal. One shape, one key, plus the one
 * fact a peer needs to explain a refusal in its own words.
 *
 * `limit` is only ever the causal-hop bound. It is not an operator fact being
 * leaked: the bound is a property of the protocol both sides are speaking, and
 * without it the other instance can only tell its person "too many hops" and
 * not how many it had. Everything else stays in the log line, which is the rule
 * this function's neighbours follow.
 */
export function a2aRefusalBody(reason: string, extra?: { limit?: number }): string {
  return JSON.stringify(extra?.limit === undefined ? { error: reason } : { error: reason, limit: extra.limit });
}

/**
 * Answer one HTTP-level refusal and record it.
 *
 * Writes the status and the body before anything closes the socket, which is
 * the defect 01's route shipped and fixed: a caller that gets an empty status
 * line cannot tell a refusal from a crash.
 *
 * THE TOKEN ALSO RIDES A HEADER, AND THAT IS NOT BELT AND BRACES. A refusal to
 * a `HEAD` has no body -- HTTP says a HEAD response carries none, so Node drops
 * the one written here -- and on the content route seven refusals share status
 * 403: a connection grant revoked or still pending, a publication that is not
 * ours, a share belonging to another peer, a share expired, a share revoked.
 * Without the header a receiver confirming a file's length before it commits
 * cannot tell "your connection was ended" from "that share was ended", which is
 * the only part of it a person can act on. Found by chunk B's real-collaborator
 * battery, 2026-09-21; ruled for all three A2A surfaces by `{a80}`.
 *
 * IT CARRIES EXACTLY WHAT THE BODY CARRIES AND NOTHING MORE, so every
 * indistinguishability property already argued for the body holds unchanged:
 * one token for the three causes of `unknown_content_grant`, the neutral
 * answers on the pairing and share routes, and the operator's sentence still
 * only in the log line. It is an ADDITION -- the body stays exactly as it was.
 */
export function refuseA2aRequest(
  res: ServerResponse,
  params: {
    status: number;
    reason: string;
    stage: string;
    detail?: string;
    fields?: A2aRefusalLogFields;
    /** The causal-hop bound, on the one refusal whose caller can act on it. */
    limit?: number;
  },
): void {
  logA2aRefusal({
    stage: params.stage,
    reason: params.reason,
    ...(params.detail ? { detail: params.detail } : {}),
    ...(params.fields ? { fields: params.fields } : {}),
  });
  if (res.headersSent) {
    return;
  }
  const body = a2aRefusalBody(params.reason, params.limit === undefined ? undefined : { limit: params.limit });
  res.writeHead(params.status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    [A2A_REFUSAL_HEADER]: params.reason,
  });
  res.end(body);
}
