/**
 * The A2A protocol endpoint: one path, two verbs, and a denial path it owns
 * entirely.
 *
 *   GET  /__a2a__/agent/<id>   the agent card
 *   POST /__a2a__/agent/<id>   JSON-RPC, with SSE for the streaming methods
 *
 * Registered `auth: "plugin"`, `match: "prefix"`, which means the gateway's
 * bearer check does not run: a peer has no operator token and never will. So
 * every line below is load-bearing, in this order, on every request:
 *
 *   1  the path names an agent, and the verb is one of the two
 *   2  the DECLARED size, before a byte is read
 *   3  the rate limiter (`gateway/auth-rate-limit.ts`, 01's limiter)
 *   4  the body, under the cap, answered before anything closes
 *   5  `resolveA2aRequestUrl`  -- the reconstruction, against the configured origin
 *   6  `authorizeA2aRequest`   -- the signature, the peer, the publication, the grant
 *   7  the Player One envelope's version
 *   8  the hop bound
 *   9  the message's own size
 *  10  the SDK's JSON-RPC handler, over Player One's request handler, over the ingress
 *
 * WHY 5 AND 6 ARE CALLED AND NEVER COPIED. `@authority`, `@scheme` and `@path`
 * are signed, so the verifier has to reconstruct exactly what the peer signed,
 * safely, against a configured origin -- and that reconstruction is one owner's
 * (`http/request-url.ts`), being changed by another lane this round. A second
 * copy here would be the one that goes stale.
 *
 * WHY 7 TO 9 ARE HERE AND NOT IN THE REQUEST HANDLER. "Before the ingress" has
 * to mean before anything durable happens, and inside the SDK's dispatch a task
 * row can already exist by the time a refusal is decided. So the three checks
 * that stop a message dead read the raw body through `rpc-peek.ts` -- the method
 * name, the metadata bag and the text length, and nothing else -- and answer
 * with the same `{"error":"<token>"}` shape 01's pairing route uses.
 *
 * THE LIMITER IS CHARGED ON FAILURE, NOT ON ARRIVAL, AND A PEER HAS ITS OWN
 * BUCKET. 01's pairing route charges every request because there the WRITE is
 * the cost and every caller is a stranger. Here a caller that gets past step 6
 * has a human-approved grant, and a conversation legitimately sends many
 * messages, so only a refusal spends one. A stranger still gets ten a minute
 * and then a lockout.
 *
 * Two keys, because there are two kinds of caller. Everything decided BEFORE
 * the grant is known is charged to the caller's vouched address
 * (`client-address.ts`, through the platform's own trusted-proxy resolver);
 * everything after it is charged to the peer's own identity. Before this the
 * key was the socket peer and the success cleared it, so behind a reverse
 * proxy ten bad requests from anywhere took the whole surface offline and any
 * authorised peer's ordinary traffic continuously wiped an attacker's counter.
 * Neither key is ever reset by a caller that did not fill it.
 *
 * AND THE PEER'S KEY IS CLEARED BY AN ANSWER, NOT BY A VETTING. The reset has
 * been in the wrong place twice. First it sat immediately after the
 * authorization, BEFORE every refusal that charges the peer, so at most one
 * failure was ever in the bucket (the independent re-review of chunk B, R2).
 * Then it was the last line of `vetRequest`, which is still before the request
 * HANDLER runs: every refusal decided in there -- an unknown context, a grant
 * over its budget, an ingress refusal, a task that is not the caller's, an
 * operation this instance does not offer -- cost a peer nothing, and the
 * request that carried it had already wiped whatever the peer had accumulated.
 * A refusal whose value to a peer is as a probe was therefore free and
 * unbounded (the independent review of B1, E2). The counter now moves in ONE
 * place, `settlePeerLimiter`, after the handler has answered: a refusal is
 * charged, an accepted request clears it, and a fault of this instance's own
 * does neither. Getting a signature verified is not the success, and nor is
 * getting vetted; getting a request accepted is.
 *
 * WHAT AN UNPAIRED CALLER LEARNS: nothing it did not bring. The card is the
 * same bytes for an agent this instance publishes and one it does not
 * (`transport/card.ts`), and every refusal is a token with no detail, exactly
 * as on 01's route -- the sentence goes to the log line, not the reply.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AuthRateLimiter, type RateLimitSubject, createAuthRateLimiter } from "../../gateway/auth-rate-limit.js";
import { INLINE_USER_TURN_LIMIT_BYTES } from "../../gateway/inline-user-turn-limit.js";
import { isKeyableSegment } from "../conversation/correlation.js";
import { advanceA2aHopChain } from "../conversation/hop-guard.js";
import { A2A_HTTP_ROUTE_PREFIX } from "../pairing/peer-client.js";
import { authorizeA2aRequest } from "../service.js";
import { buildA2aAgentCard } from "../transport/card.js";
import { A2A_ROUTE_REFUSALS, A2A_WIRE_REFUSAL_STATUS, logA2aRefusal, refuseA2aRequest } from "../transport/refusals.js";
import { peekA2aRpcRequest } from "../transport/rpc-peek.js";
import { loadA2aSdk, type A2aSdk } from "../transport/sdk-load.js";
import {
  A2A_CALL_STATE_KEY,
  createPlayerOneA2aRequestHandler,
  readA2aReceiptEffect,
  type A2aAuthorizedCall,
  type A2aReceiptEffect,
  type A2aServerHandlerDeps,
} from "../transport/server-handler.js";
import { readPlayerOneWireEnvelope, requireReadablePlayerOneWireEnvelope } from "../wire/envelope.js";
import { a2aPeerRateLimitKey, resolveA2aClientAddress } from "./client-address.js";
import { readA2aRequestBody } from "./request-body.js";
import { resolveA2aRequestUrl } from "./request-url.js";

/** The protocol path, under the prefix 01's pairing endpoints already hold. */
export const A2A_AGENT_ROUTE_PREFIX = `${A2A_HTTP_ROUTE_PREFIX}/agent`;

/**
 * The whole JSON-RPC envelope's cap.
 *
 * Generous against the message cap below because an envelope carries the
 * method, the ids, the metadata and the base64 of any inline part; files do not
 * come this way (the card advertises `text/plain` only, and section 03 owns
 * transfers), so nothing legitimate approaches it.
 */
export const A2A_MAX_RPC_BODY_BYTES = 256 * 1024;

/**
 * The cap on the text of one message, and it is NOT a number of ours.
 *
 * A peer's message becomes an inline user turn on the receiving side, and that
 * path already owns the limit (`gateway/inline-user-turn-limit.ts`). Writing a
 * second number here would be a copy that drifts, and the direction it drifts
 * decides whether a peer is refused for something the queue would have taken or
 * accepted into something that fails deeper in. So the constant is imported and
 * the refusal simply happens EARLIER, before a task row exists, under the token
 * the ingress uses for the same cause.
 */
export const A2A_MAX_MESSAGE_TEXT_BYTES = INLINE_USER_TURN_LIMIT_BYTES;

const RATE_LIMIT = { maxAttempts: 10, windowMs: 60_000, lockoutMs: 60_000 } as const;
const RATE_LIMIT_SCOPE = "a2a-protocol";

// Built on first use, never at module scope: the limiter starts an interval.
let rateLimiter: AuthRateLimiter | null = null;

function protocolRateLimiter(): AuthRateLimiter {
  // `exemptLoopback` is off for the same reason 01's route turns it off:
  // loopback here is a peer or the proxy in front of one, never a local
  // operator.
  rateLimiter ??= createAuthRateLimiter({ ...RATE_LIMIT, exemptLoopback: false });
  return rateLimiter;
}

/** For a test that wants the next case to start from an empty counter. */
export function resetA2aProtocolRateLimitForTests(): void {
  rateLimiter?.dispose();
  rateLimiter = null;
}

/** Overridable so a test can drive the real route without the real ingress. */
let handlerDeps: Omit<A2aServerHandlerDeps, "sdk" | "card"> = {};

export function configureA2aProtocolRoute(deps: Omit<A2aServerHandlerDeps, "sdk" | "card">): void {
  handlerDeps = deps;
}

/** The agent id this request names, or null when the path names none. */
export function parseA2aAgentPath(rawUrl: string | undefined): string | null {
  const path = (rawUrl ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path; nothing here is resolved against a tree
  if (!path.startsWith(`${A2A_AGENT_ROUTE_PREFIX}/`)) {
    return null;
  }
  const rest = path.slice(A2A_AGENT_ROUTE_PREFIX.length + 1);
  if (!rest || rest.includes("/")) {
    // One segment exactly. A deeper path is not this route's, and a bare
    // `/agent` names no agent.
    return null;
  }
  try {
    const id = decodeURIComponent(rest).trim();
    return id || null;
  } catch {
    return null;
  }
}

/**
 * The Player One token an SDK error carries, when it is one of ours.
 *
 * `A2AError` puts `ErrorInfo.metadata` straight on the error object, and every
 * refusal this instance raises inside the request handler writes `playerOneReason`
 * into it (`transport/refusals.ts`). Anything else -- a genuine fault -- has
 * none, and is reported as a stream failure.
 */
function readPlayerOneRefusalToken(error: unknown): string | undefined {
  const metadata = (error as { metadata?: Record<string, string> } | null | undefined)?.metadata;
  const reason = metadata?.playerOneReason;
  return typeof reason === "string" && reason ? reason : undefined;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function handleCard(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> {
  const limiter = protocolRateLimiter();
  const ip = resolveA2aClientAddress(req);
  if (!limiter.check(ip, RATE_LIMIT_SCOPE).allowed) {
    refuseA2aRequest(res, { status: 429, reason: A2A_ROUTE_REFUSALS.tooManyRequests, stage: "card" });
    return;
  }
  const origin = resolveA2aRequestUrl(req);
  if (!origin.ok) {
    limiter.recordFailure(ip, RATE_LIMIT_SCOPE);
    refuseA2aRequest(res, { status: 400, reason: "wrong_origin", stage: "card", detail: origin.detail });
    return;
  }
  // No store read of any kind: the card is the same bytes whether or not this
  // instance publishes the id, which is what stops one request per guess from
  // enumerating an instance's agents.
  const sdk = await loadA2aSdk();
  sendJson(res, 200, sdk.AgentCard.toJSON(buildA2aAgentCard({ endpointUrl: origin.url, requestedAgentId: agentId })));
}

type AuthorizedRequest = {
  call: A2aAuthorizedCall;
  raw: string;
  endpointUrl: string;
  /** The PEER's own bucket, which is the only one a vetted request can move. */
  limiterKey: RateLimitSubject;
};

/** What one answered request does to the peer's counter. */
export type A2aPeerLimiterVerdict = "charge" | "clear" | "leave";

/**
 * Decide it, as a pure function, so the table is testable without a socket.
 *
 * A REFUSAL IS ANY ERROR THE PEER IS ANSWERED WITH, not only one carrying an
 * Player One token. `TaskNotFoundError` is the SDK's own and carries none, and it is
 * exactly the answer a peer gets for naming a task that is not its to name --
 * the probe B1 made indistinguishable from an id that never existed. Keying on
 * the token alone would have made that probe the one free reset.
 *
 * A RECEIPT ANSWERS SUCCESS WHATEVER IT DID, because a peer must not learn from
 * the reply whether its receipt matched anything. So the handler leaves what it
 * did on the call's state bag (`A2A_RECEIPT_EFFECT_STATE_KEY`) for this route
 * alone: `ignored` named nothing this instance ever offered and is charged like
 * any other guess; `recorded` is a request accepted; `already_known` is an
 * honest redelivery, which earns nothing and costs nothing -- clearing on it
 * would let one genuine receipt, replayed, wipe the counter for ever.
 *
 * A FAULT OF OURS MOVES NOTHING. A stream that broke with no token is this
 * instance failing, and neither charging the peer for it nor rewarding it is
 * right.
 */
export function a2aPeerLimiterVerdict(params: {
  refused: boolean;
  faulted?: boolean;
  receipt: A2aReceiptEffect | null;
}): A2aPeerLimiterVerdict {
  if (params.refused || params.receipt === "ignored") {
    return "charge";
  }
  if (params.faulted || params.receipt === "already_known") {
    return "leave";
  }
  return "clear";
}

/** THE ONE PLACE A VETTED PEER'S COUNTER MOVES. See the list at the top of this file. */
function settlePeerLimiter(key: RateLimitSubject, verdict: A2aPeerLimiterVerdict): void {
  const limiter = protocolRateLimiter();
  if (verdict === "charge") {
    limiter.recordFailure(key, RATE_LIMIT_SCOPE);
  } else if (verdict === "clear") {
    limiter.reset(key, RATE_LIMIT_SCOPE);
  }
}

/** Is this JSON-RPC answer an error, whoever raised it? */
function isRpcErrorAnswer(answer: unknown): boolean {
  return typeof answer === "object" && answer !== null && (answer as { error?: unknown }).error != null;
}

/**
 * Steps 2 to 9. Returns the authorized call, or answers and returns null.
 *
 * Written as one function in one order so the order is readable as a list
 * rather than inferred from control flow spread over a file.
 */
async function vetRequest(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
): Promise<AuthorizedRequest | null> {
  const limiter = protocolRateLimiter();
  // The stranger's key until the grant is known, and the peer's after it.
  const ip = resolveA2aClientAddress(req);
  let key = ip;
  const spend = (): void => limiter.recordFailure(key, RATE_LIMIT_SCOPE);

  if (!limiter.check(ip, RATE_LIMIT_SCOPE).allowed) {
    refuseA2aRequest(res, { status: 429, reason: A2A_ROUTE_REFUSALS.tooManyRequests, stage: "rate_limit" });
    return null;
  }

  const read = await readA2aRequestBody(req, A2A_MAX_RPC_BODY_BYTES);
  if (!read.ok) {
    spend();
    if (read.reason === "aborted") {
      return null;
    }
    // `connection: close` because the rest of an oversized body is still on the
    // wire and nothing here is going to read it. The refusal goes out first.
    res.setHeader("connection", "close");
    refuseA2aRequest(res, { status: 413, reason: A2A_ROUTE_REFUSALS.bodyTooLarge, stage: "body_size" });
    return null;
  }

  const origin = resolveA2aRequestUrl(req);
  if (!origin.ok) {
    spend();
    refuseA2aRequest(res, { status: 400, reason: "wrong_origin", stage: "origin", detail: origin.detail });
    return null;
  }

  const authorization = await authorizeA2aRequest({
    method: "POST",
    url: origin.url,
    headers: req.headers,
    body: read.body,
    // From the ROUTE, never from the body: a peer naming another agent in its
    // payload changes nothing.
    targetAgentId: agentId,
    expectedOrigin: origin.origin,
  });
  if (!authorization.ok) {
    spend();
    refuseA2aRequest(res, {
      status: authorization.status,
      reason: authorization.reason,
      stage: "authorize",
      ...(authorization.detail ? { detail: authorization.detail } : {}),
      fields: { agent: agentId },
    });
    return null;
  }
  // Past the crypto and the grant: this caller is not a stranger. From here
  // every refusal is charged to the PEER, and the reset clears the peer's own
  // key and nothing else -- resetting the address would hand a stranger who
  // happens to share it a cleared counter, which is what it used to do.
  key = a2aPeerRateLimitKey(authorization.authorized.peer.peerId);
  if (!limiter.check(key, RATE_LIMIT_SCOPE).allowed) {
    refuseA2aRequest(res, { status: 429, reason: A2A_ROUTE_REFUSALS.tooManyRequests, stage: "rate_limit_peer" });
    return null;
  }

  const raw = read.body.toString("utf8");
  const peek = peekA2aRpcRequest(raw);
  if (!peek.ok) {
    // CHARGED, like every other refusal past the grant. A body this cannot
    // read still cost a 256 KiB read and an Ed25519 verification, and an
    // authenticated peer sending them at line rate was met by nothing at all:
    // this arm and the key-grammar arm below were the two the peer's bucket
    // never saw.
    spend();
    refuseA2aRequest(res, { status: 400, reason: A2A_ROUTE_REFUSALS.malformedBody, stage: "peek" });
    return null;
  }

  const grantId = authorization.authorized.grant.grantId;
  if (peek.carriesMessage) {
    const envelope = requireReadablePlayerOneWireEnvelope(readPlayerOneWireEnvelope(peek.metadata));
    if (!envelope.ok) {
      spend();
      refuseA2aRequest(res, {
        status: A2A_WIRE_REFUSAL_STATUS[envelope.reason],
        reason: envelope.reason,
        stage: "envelope",
        detail: envelope.detail,
        fields: { grant: grantId },
      });
      return null;
    }
    const advanced = advanceA2aHopChain(envelope.envelope.chain, () => randomUUID());
    if (!advanced.ok) {
      spend();
      refuseA2aRequest(res, {
        status: 403,
        reason: A2A_ROUTE_REFUSALS.hopLimitExceeded,
        stage: "hop_guard",
        detail: `hop ${advanced.hop} of ${advanced.limit}`,
        fields: { grant: grantId },
        // The bound travels, so the peer can tell its own person how many hops
        // a chain has rather than only that it ran out.
        limit: advanced.limit,
      });
      return null;
    }
    // THE IDS A KEY IS BUILT FROM, BEFORE THE SDK DISPATCHES. `a2aContextKey`
    // and `a2aTaskKey` THROW for an id that is empty, holds a control
    // character or is over the bound, and on `message/stream` that throw lands
    // after the SSE headers have gone out: the peer gets a bare `stream_failed`
    // frame and this route's own tagged refusal line never runs. The request
    // handler refuses the same ids in the same vocabulary for any other caller
    // (`transport/server-handler.ts`); here is where a peer gets a status and a
    // token. One grammar answers both (`conversation/correlation.ts`).
    for (const candidate of [
      { what: "context", value: peek.contextId },
      { what: "task", value: peek.taskId },
    ]) {
      if (candidate.value !== undefined && !isKeyableSegment(candidate.value)) {
        spend();
        refuseA2aRequest(res, {
          status: 400,
          reason: "unknown_context",
          stage: "key_grammar",
          detail: `the peer's ${candidate.what} id is not one a key may be built from`,
          fields: { grant: grantId },
        });
        return null;
      }
    }
    if (peek.textBytes > A2A_MAX_MESSAGE_TEXT_BYTES) {
      spend();
      refuseA2aRequest(res, {
        status: 413,
        reason: A2A_ROUTE_REFUSALS.messageTooLarge,
        stage: "message_size",
        detail: `${peek.textBytes} bytes of text, limit ${A2A_MAX_MESSAGE_TEXT_BYTES}`,
        fields: { grant: grantId },
      });
      return null;
    }
  }

  // VETTED, NOT YET ACCEPTED. Nothing is cleared here: the handler below can
  // still refuse, and a reset on this line is what made every one of its
  // refusals free. The peer's key rides out with the call so `handleRpc` can
  // settle it once the answer is known -- the peer's own and nothing else's,
  // because resetting the address key would hand a stranger who happens to
  // share it a cleared counter.
  return {
    limiterKey: key,
    raw,
    endpointUrl: origin.url,
    call: {
      grantId,
      localAgentId: authorization.authorized.localAgentId,
      publishedAgentName:
        authorization.authorized.publication.displayName ?? authorization.authorized.publication.hostAgentId,
      peerId: authorization.authorized.peer.peerId,
    },
  };
}

function callContext(sdk: A2aSdk, call: A2aAuthorizedCall): InstanceType<A2aSdk["ServerCallContext"]> {
  return new sdk.ServerCallContext({
    // The authenticated peer, so the SDK's own scoping hooks see an identity
    // rather than an anonymous caller. The GRANT is what anything downstream
    // actually decides on, and it rides the state bag.
    user: { isAuthenticated: true, userName: call.peerId },
    requestedVersion: "1.0",
    state: new Map<string, unknown>([[A2A_CALL_STATE_KEY, call]]),
  });
}

async function handleRpc(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> {
  const vetted = await vetRequest(req, res, agentId);
  if (!vetted) {
    return;
  }
  const sdk = await loadA2aSdk();
  const handler = createPlayerOneA2aRequestHandler({
    ...handlerDeps,
    sdk,
    card: () => buildA2aAgentCard({ endpointUrl: vetted.endpointUrl, requestedAgentId: agentId }),
  });
  // Held in a variable so the receipt branch's marker can be read back off it.
  const context = callContext(sdk, vetted.call);
  const result = await new sdk.JsonRpcTransportHandler(handler).handle(vetted.raw, context);

  if (!(Symbol.asyncIterator in result)) {
    settlePeerLimiter(
      vetted.limiterKey,
      a2aPeerLimiterVerdict({ refused: isRpcErrorAnswer(result), receipt: readA2aReceiptEffect(context) }),
    );
    sendJson(res, 200, result);
    return;
  }
  // The SDK owns the SSE header set; adding a second spelling of
  // `Connection` here would put two of it on the wire.
  res.writeHead(200, { ...sdk.SSE_HEADERS });
  // A CLIENT THAT WENT AWAY IS A CLOSE, NOT AN `end()`. The loop broke on
  // `res.writableEnded`, which node sets only when THIS side has called
  // `end()` -- never when the client destroys the socket. So an abandoned
  // stream kept polling the transcript every 750 ms until the turn settled or
  // the ten-minute deadline expired, which is the whole cost a peer had to pay
  // nothing for. Breaking out of the `for await` returns the generator, which
  // runs its `finally` and releases the grant's streaming slot.
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
  });
  // How the stream ended, for the peer's counter. A stream refuses by throwing,
  // and nearly always before its first frame: the budget, the context and the
  // ingress are all asked before anything is yielded.
  let refused = false;
  let faulted = false;
  try {
    for await (const frame of result) {
      if (clientGone || res.writableEnded) {
        break;
      }
      res.write(sdk.formatSSEEvent(frame));
    }
  } catch (error) {
    // The stream broke after the headers went out, so there is no status left
    // to change: the peer is told on the stream itself, and the line is logged.
    //
    // AND IT IS TOLD THE TOKEN WHEN THERE IS ONE. A refusal decided inside the
    // generator -- the grant's streaming budget, an id a key cannot be built
    // from, an ingress refusal -- is a deliberate `A2AError` carrying
    // `metadata.playerOneReason`, and flattening every one of them to
    // `stream_failed` told a peer that something went wrong and nothing about
    // what. It is the same token the non-streaming channel returns, so no
    // caller learns anything a `SendMessage` would not have told it.
    const token = readPlayerOneRefusalToken(error);
    refused = token !== undefined;
    faulted = token === undefined;
    const reason = token ?? "stream_failed";
    logA2aRefusal({
      stage: "stream",
      reason,
      detail: error instanceof Error ? error.message : String(error),
      fields: { agent: agentId },
    });
    if (!clientGone && !res.writableEnded) {
      res.write(sdk.formatSSEErrorEvent({ code: -32603, message: reason }));
    }
  }
  settlePeerLimiter(
    vetted.limiterKey,
    a2aPeerLimiterVerdict({ refused, faulted, receipt: readA2aReceiptEffect(context) }),
  );
  if (!clientGone) {
    res.end();
  }
}

/**
 * The route handler. Returns true when it owned the request.
 *
 * Registered under a LONGER prefix than 01's pairing handler, which the
 * dispatcher sorts first (`gateway/server/plugins-http/route-match.ts` orders
 * prefix matches by descending path length), so the two never contend. Either
 * order would work -- 01's handler answers false for a path it does not own --
 * but a deterministic one is worth having.
 */
export async function a2aProtocolHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const agentId = parseA2aAgentPath(req.url);
  if (agentId === null) {
    return false;
  }
  const method = (req.method ?? "").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    await handleCard(req, res, agentId);
    return true;
  }
  if (method !== "POST") {
    refuseA2aRequest(res, { status: 405, reason: A2A_ROUTE_REFUSALS.methodNotAllowed, stage: "method" });
    return true;
  }
  await handleRpc(req, res, agentId);
  return true;
}
