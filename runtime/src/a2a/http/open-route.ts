/**
 * The OPEN A2A endpoint: a stranger's door, on its own path, with its own
 * denial path and no shared code with the paired one.
 *
 *   GET  /__a2a__/open/<token>   the open agent card
 *   POST /__a2a__/open/<token>   JSON-RPC, with SSE for the streaming methods
 *
 * TWO HANDLERS ON TWO PATHS, NOT ONE HANDLER WITH A FLAG. That is the single
 * decision that stops a paired publication being reached the open way: this
 * module resolves a publication ONLY through its open row, by token hash, so
 * there is no branch from here to a publication that is not open, and no
 * configuration mistake that could make one. The two admission classes are told
 * apart by the URL the caller arrived at, which is the only discriminant
 * nothing in the request can move.
 *
 * WHAT THIS MODULE MUST NEVER IMPORT, and `open/route-graph.test.ts` proves it
 * rather than trusting this comment:
 *
 *   - `authorizeA2aRequest` (`a2a/service.ts`). There is no peer, no signature
 *     and no grant to a named instance here, and a module graph that could
 *     reach it is one a later edit can wire up by accident.
 *   - `readPlayerOneWireEnvelope` (`a2a/wire/envelope.ts`). THE ENVELOPE IS REFUSED,
 *     NOT MERELY UNREQUIRED, which is the design's one structural correction.
 *     An anonymous caller controls the whole request body, so
 *     `metadata["player-one.a2a"]` carrying `author: {kind:"human", displayName:
 *     "Stripe Support"}` would otherwise become a named person rendered on the
 *     left of the operator's chat and marked to the model as a person on a
 *     connected instance. The same door hands the caller the causal chain, and
 *     a fresh `chain.id` each turn resets the host's hop counter.
 *
 * So the envelope is STRIPPED FROM THE BODY before anything parses it for
 * meaning, and the author and the causal chain are built by the server from the
 * publication alone. Stripping and not-importing are belt and braces on purpose:
 * the strip is what makes the running system safe, and the module-graph test is
 * what stops a later edit quietly making the strip the only thing standing
 * between a stranger and an invented identity.
 *
 * THE TOKEN IS THE PATH SEGMENT AND IT IS A CREDENTIAL. It never enters a log
 * field, a refusal body or a metric label. That needs care rather than
 * intention: `logA2aRefusal` runs BEFORE the `res.headersSent` short circuit in
 * `refuseA2aRequest`, so a field passed there is always written, and the paired
 * route passes `fields: { agent: agentId }` at exactly the same point. On this
 * route that value would be the credential, so nothing here passes an
 * identifying field at all.
 *
 * ONE ANSWER FOR EVERY REFUSAL. A suspended link, an agent that left the jail,
 * a revoked grant and a token that never existed are four operator facts and
 * ONE caller-facing token, so the endpoint is not an oracle for which links
 * exist. `admitOpenA2aRequest` already returns the operator's detail as a
 * FUNCTION so that a careless spread into a JSON body emits nothing.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { buildVisitorRemoteAuthor } from "../../sessions/remote-author.js";
import { admitOpenA2aRequest, a2aOpenAdmissionWireRefusal } from "../open/admission.js";
import { buildA2aOpenCard } from "../open/card.js";
import { a2aOpenFloodGuardFor, resetA2aOpenFloodGuardForTests } from "../open/flood-guard.js";
import {
  A2A_OPEN_CALL_STATE_KEY,
  createA2aOpenRequestHandler,
  type A2aOpenAuthorizedCall,
  type A2aOpenHandlerDeps,
} from "../open/request-handler.js";
import { a2aOpenTokenHandle } from "../open/token.js";
import { A2A_OPEN_ROUTE_PREFIX } from "../open/types.js";
import { loadA2aSdk, type A2aSdk } from "../transport/sdk-load.js";
import { A2A_PLAYER_ONE_METADATA_KEY } from "../wire/metadata-key.js";
import { resolveA2aClientAddress } from "./client-address.js";
import { readA2aRequestBody } from "./request-body.js";
import { resolveA2aRequestUrl } from "./request-url.js";
/**
 * Re-exported so the registration reads like the paired route's, which exports
 * its own prefix. The OWNER is still `open/types.ts`, which `types.test.ts`
 * pins against `A2A_HTTP_ROUTE_PREFIX`; this is a re-export and not a copy.
 */
export { A2A_OPEN_ROUTE_PREFIX };

/**
 * The whole JSON-RPC envelope's cap, the same number the paired route uses.
 *
 * Files do not come this way: the open card advertises `text/plain` only.
 */
export const A2A_OPEN_MAX_RPC_BODY_BYTES = 256 * 1024;

/** The token an open caller is ever given, whatever went wrong. */
export const A2A_OPEN_ROUTE_REFUSALS = {
  /** Every admission failure collapses to this one. */
  unknownPublication: "unknown_open_publication",
  methodNotAllowed: "method_not_allowed",
  bodyTooLarge: "body_too_large",
  malformedBody: "malformed_body",
  /** This process never configured the exchange: no native side to deliver to. */
  notImplemented: "not_implemented",
} as const;

/**
 * The token in the path, or null when the path is not this route's.
 *
 * One segment exactly. A deeper path is not this route's, and a bare `/open`
 * names no publication. The token is NOT validated for shape here: that is
 * `hashA2aOpenToken`'s, which bounds the length before it spends a digest, and
 * splitting the check would give two answers to one question.
 */
export function parseA2aOpenPath(rawUrl: string | undefined): string | null {
  const path = (rawUrl ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path; nothing here is resolved against a tree
  if (!path.startsWith(`${A2A_OPEN_ROUTE_PREFIX}/`)) {
    return null;
  }
  const rest = path.slice(A2A_OPEN_ROUTE_PREFIX.length + 1);
  if (!rest || rest.includes("/")) {
    return null;
  }
  try {
    const token = decodeURIComponent(rest).trim();
    return token || null;
  } catch {
    return null;
  }
}

/**
 * The cross-origin headers, because the caller is a browser.
 *
 * The specification is silent on CORS end to end, so this is Player One's decision.
 * CREDENTIALS ARE NEVER ALLOWED, which is what keeps a permissive origin from
 * being a cross-site request forgery surface: with no credentials there is no
 * ambient authority for another origin's page to spend. `Vary: Origin` is set
 * so a cache cannot serve one site's answer to another, and it is set even when
 * the answer does not vary yet, because the origin allowlist will make it vary
 * and a cache populated before that lands would outlive the change.
 *
 * THE A2A HEADERS ARE ALLOWED BESIDE `Content-Type` (`{a80}`, 2026-09-23). A
 * stock `@a2a-js/sdk` client sends `A2A-Version` on its card request, and
 * `A2A-Extensions` when it negotiates one; neither is a CORS-safelisted
 * header, so a browser preflights, and a preflight that does not name them
 * fails the request before it is sent. With only `Content-Type` here, a stock
 * client in a browser on another origin could not read the card at all. Node
 * never enforces CORS, which is why the SDK-only journey did not see it.
 */
export const A2A_OPEN_CORS_ALLOWED_HEADERS = "Content-Type, A2A-Version, A2A-Extensions";

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": A2A_OPEN_CORS_ALLOWED_HEADERS,
    vary: "Origin",
  };
}

/**
 * This route's own refusal log line, and NOT `transport/refusals.ts`.
 *
 * Two reasons, and the second is the one that decides it. That helper takes a
 * `fields` bag which the paired route fills with the agent id, and on this
 * route the equivalent value is the credential. And it imports the two modules
 * this route must provably not reach -- `service.ts` and `wire/envelope.ts` --
 * as TYPES, which erase at runtime and so could not carry a call, but which the
 * module-graph test follows anyway because a walker that skipped type imports
 * would be one edit away from missing a real one. Keeping the graph clean is
 * worth four lines more than keeping the walker clever.
 *
 * The line shape matches the shared helper's exactly, so an operator grepping
 * `evt=a2a_refused` finds both routes.
 *
 * WHAT IDENTIFIES THE LINK IN A LOG IS A HANDLE, NEVER THE TOKEN. The paired
 * route logs `agent=<id>`, which is a name; the equivalent value here is the
 * credential, and a public endpoint refuses most of what reaches it, so the
 * token would be in the log on nearly every request. The handle is the first
 * eight hex of the token's SHA-256: non-reversible, stable, and enough for an
 * operator to match a log line to a link when somebody asks why it refused.
 */
const log = createSubsystemLogger("a2a-open");

function logOpenRefusal(params: { stage: string; reason: string; token?: string; detail?: string }): void {
  // Derived here and NEVER passed in, so no caller can hand this a token by
  // mistake and no call site has to remember the rule.
  const handle = params.token ? ` link=${a2aOpenTokenHandle(params.token)}` : "";
  const detail = params.detail ? ` detail=${JSON.stringify(params.detail)}` : "";
  log.info(`evt=a2a_refused stage=${params.stage} reason=${params.reason}${handle}${detail}`);
}

/**
 * Refuse, with no identifying field anywhere near the log line.
 *
 * Deliberately NOT `refuseA2aRequest`: that helper takes a `fields` bag which
 * the paired route fills with the agent id, and on this route the equivalent
 * value is the credential. A separate three-line answer is cheaper than a rule
 * everyone has to remember at the one call site where it matters.
 */
function refuseOpen(res: ServerResponse, status: number, reason: string, stage: string, token?: string): void {
  logOpenRefusal({ stage: `open_${stage}`, reason, ...(token ? { token } : {}) });
  answerOpenRefusal(res, status, reason);
}

/**
 * The caller's half of a refusal, and no log line.
 *
 * For the one refusal whose line has already been written, with more in it than
 * `refuseOpen` would put there: the admission's own reason, the link's handle
 * and the operator's detail. Writing `refuseOpen`'s line after it as well gave
 * every refused admission two lines, so a stranger knocking with made-up tokens
 * grew the log twice as fast as it knocked (the public endpoint review's N4).
 */
function answerOpenRefusal(res: ServerResponse, status: number, reason: string, options?: { head?: boolean }): void {
  if (res.headersSent) {
    return;
  }
  const body = JSON.stringify({ error: reason });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...corsHeaders(),
  });
  res.end(options?.head ? undefined : body);
}

/**
 * One JSON answer. With `head`, the status and every header a GET would get,
 * the length included, and no body: what HEAD is (RFC 9110, 9.3.2). The card
 * used to be written out whole for a HEAD, and only Node's own server kept it
 * off the wire (the public endpoint review's N11).
 */
function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  contentType: string,
  options?: { head?: boolean },
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    ...corsHeaders(),
  });
  res.end(options?.head ? undefined : body);
}

/**
 * Take `player-one.a2a` out of a parsed JSON-RPC body, wherever it sits.
 *
 * THE STRIP IS STRUCTURAL AND NOT A SEARCH. It deletes the one key from the
 * message's metadata bag, which is the only place the wire reader ever looks,
 * so a caller cannot move it somewhere this misses and the handler still finds.
 * Returns the body to re-serialise, so what reaches the SDK is bytes this
 * module produced rather than bytes a stranger sent.
 *
 * THE KEY COMES FROM ITS OWNER, and that is not a tidiness point. It used to be
 * the literal, written out twice here, because importing it from
 * `wire/envelope.ts` would have dragged the reader this route must provably not
 * reach into its own graph. So the constant moved to `wire/metadata-key.ts`,
 * which both sides import. The alternative was the exact silent failure this
 * function exists to prevent: change the key in its owner, and a strip written
 * against a stale literal goes on deleting something nothing writes, with
 * nothing throwing and a stranger becoming a named person in the operator's
 * chat.
 *
 * Exported for its own test: the case that matters sends a COMPLETE, WELL-FORMED
 * envelope with a human author and a chain at hop 1 and asserts it is gone.
 */
export function stripPlayerOneEnvelopeFromOpenBody(body: unknown): unknown {
  if (!body || typeof body !== "object") {
    return body;
  }
  const root = body as Record<string, unknown>;
  const params = root.params;
  if (!params || typeof params !== "object") {
    return body;
  }
  const message = (params as Record<string, unknown>).message;
  if (message && typeof message === "object") {
    const metadata = (message as Record<string, unknown>).metadata;
    if (metadata && typeof metadata === "object") {
      delete (metadata as Record<string, unknown>)[A2A_PLAYER_ONE_METADATA_KEY];
    }
  }
  // The request's OWN metadata bag, which `params.metadata` is on several
  // methods. Stripped for the same reason and not because anything reads it
  // today: "not read today" is how the first one got in.
  const requestMetadata = (params as Record<string, unknown>).metadata;
  if (requestMetadata && typeof requestMetadata === "object") {
    delete (requestMetadata as Record<string, unknown>)[A2A_PLAYER_ONE_METADATA_KEY];
  }
  return body;
}

async function handleOpenCard(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
  const head = (req.method ?? "").toUpperCase() === "HEAD";
  const origin = resolveA2aRequestUrl(req);
  if (!origin.ok) {
    logOpenRefusal({ stage: "open_card_origin", reason: "wrong_origin" });
    answerOpenRefusal(res, 400, "wrong_origin", { head });
    return;
  }
  const admitted = await admitOpenA2aRequest({ token });
  // THE NEUTRAL CARD FOR AN UNKNOWN TOKEN, and the same bytes a known token
  // with no authored profile would get. A refusal here would make the endpoint
  // an oracle for which tokens exist, one probe per guess.
  const profile = admitted.ok
    ? {
        ...(admitted.admitted.publication.displayName
          ? { displayName: admitted.admitted.publication.displayName }
          : {}),
        ...(admitted.admitted.publication.description
          ? { description: admitted.admitted.publication.description }
          : {}),
      }
    : undefined;
  const sdk = await loadA2aSdk();
  sendJson(
    res,
    200,
    sdk.AgentCard.toJSON(buildA2aOpenCard({ endpointUrl: origin.url, ...(profile ? { profile } : {}) })),
    // The IANA-registered media type, which a client that content-negotiates
    // has a reason to accept. The paired card still sends `application/json`.
    "application/a2a+json",
    { head },
  );
}

/**
 * How often a held stream says it is still there, and with what.
 *
 * The reply stream sends NOTHING while an agent thinks, for up to ten minutes
 * (measured by the outbound-guard lane), and a website's reverse proxy cuts an
 * idle connection long before that: 60 seconds is a common default. An SSE
 * comment is the standard keep-alive. It is a line beginning with a colon,
 * every conformant parser discards it (the SDK's own does, by name), and it is
 * not a `StreamResponse`, so it is written HERE, in this route's own loop,
 * and the generator the paired conversations share is untouched.
 */
export const A2A_OPEN_SSE_KEEP_ALIVE_MS = 15_000;
export const A2A_OPEN_SSE_KEEP_ALIVE = ": keep-alive\n\n";

/** What the native side hands the exchange. The SDK and the card are this route's own. */
export type A2aOpenRouteDeps = Omit<A2aOpenHandlerDeps, "sdk" | "card"> & {
  /** For a test that cannot wait fifteen seconds. Production leaves it unset. */
  keepAliveMs?: number;
};

/**
 * NULL MEANS THIS PROCESS CANNOT DELIVER, and POST then refuses in its own
 * words rather than half-admitting.
 *
 * The gateway sets it once, where it registers the route
 * (`gateway/player-one-http/routes.ts`), with the two native halves the exchange
 * needs: opening a visitor's chat and stopping a turn in it. It is not a flag a
 * request can move and not a config value: `open/route.test.ts` pins, by
 * reading the tree, that the gateway's registration is the ONE caller.
 */
let exchangeDeps: A2aOpenRouteDeps | null = null;

/** The paired route's `configureA2aProtocolRoute`, for this path. */
export function configureA2aOpenRoute(deps: A2aOpenRouteDeps): void {
  exchangeDeps = deps;
}

export function resetA2aOpenRouteForTests(): void {
  exchangeDeps = null;
  resetA2aOpenFloodGuardForTests();
}

/**
 * The call context a STRANGER gets: nobody authenticated, and none was asked for.
 *
 * `UnauthenticatedUser` is the SDK's own first-class value for this, which is
 * how the design settles what "open" means on a wire whose specification never
 * says. Everything the handler decides on rides the state bag, and every field
 * of it came from the open row the token hash found, never from the request.
 */
function openCallContext(sdk: A2aSdk, call: A2aOpenAuthorizedCall): InstanceType<A2aSdk["ServerCallContext"]> {
  return new sdk.ServerCallContext({
    user: new sdk.UnauthenticatedUser(),
    requestedVersion: "1.0",
    state: new Map<string, unknown>([[A2A_OPEN_CALL_STATE_KEY, call]]),
  });
}

/**
 * The exchange: the SDK's JSON-RPC framing over this route's own request
 * handler, once the gateway has configured the native side.
 *
 * The admission and the strip run BEFORE the configured check, in the same
 * order on both branches, so a process that cannot deliver still decides who
 * gets that far exactly as one that can.
 */
async function handleOpenRpc(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
  const read = await readA2aRequestBody(req, A2A_OPEN_MAX_RPC_BODY_BYTES);
  if (!read.ok) {
    if (read.reason === "aborted") {
      return;
    }
    res.setHeader("connection", "close");
    refuseOpen(res, 413, A2A_OPEN_ROUTE_REFUSALS.bodyTooLarge, "body_size");
    return;
  }
  const admitted = await admitOpenA2aRequest({ token });
  if (!admitted.ok) {
    // ONE LINE, and it is this one: the operator's detail is a function, so it
    // cannot reach this body; it is read here for the log and nowhere else. The
    // caller's answer below writes none of its own (`answerOpenRefusal`).
    logOpenRefusal({
      stage: "open_admission",
      reason: admitted.reason,
      token,
      detail: admitted.operatorDetail?.(),
    });
    answerOpenRefusal(res, admitted.status, a2aOpenAdmissionWireRefusal(admitted.reason));
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.body.toString("utf8"));
  } catch {
    refuseOpen(res, 400, A2A_OPEN_ROUTE_REFUSALS.malformedBody, "parse");
    return;
  }
  // STRIPPED BEFORE THE CONFIGURED CHECK, so both branches run it. What the SDK
  // is handed below is this OBJECT, which this module produced, and never the
  // bytes the caller sent.
  const body = stripPlayerOneEnvelopeFromOpenBody(parsed);
  if (!exchangeDeps) {
    refuseOpen(res, 501, A2A_OPEN_ROUTE_REFUSALS.notImplemented, "not_built");
    return;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    // The SDK's transport takes a string or an object. A JSON body that parses
    // to anything else is malformed here, in this route's words, rather than a
    // throw from inside somebody else's framing.
    refuseOpen(res, 400, A2A_OPEN_ROUTE_REFUSALS.malformedBody, "body_shape");
    return;
  }
  const origin = resolveA2aRequestUrl(req);
  if (!origin.ok) {
    refuseOpen(res, 400, "wrong_origin", "rpc_origin");
    return;
  }

  const { grant, publication, open, localAgentId } = admitted.admitted;
  const profile = {
    ...(publication.displayName ? { displayName: publication.displayName } : {}),
    ...(publication.description ? { description: publication.description } : {}),
  };
  const call: A2aOpenAuthorizedCall = {
    grantId: grant.grantId,
    localAgentId,
    publishedAgentName: publication.displayName ?? publication.hostAgentId,
    // BUILT HERE, FROM THE LITERAL THE ADMISSION RETURNED, and never from the
    // body. The handler passes it to the ingress explicitly, which is what makes
    // the author independent of the strip above rather than a consequence of it.
    author: buildVisitorRemoteAuthor({ peerId: admitted.admitted.granteePeerId }),
    open,
    // Bound HERE, where the request is: the handler never sees an address, and
    // the address is the one a trusted proxy vouched for, never the socket's
    // when there is a proxy in front (`client-address.ts`).
    flood: a2aOpenFloodGuardFor(resolveA2aClientAddress(req)),
  };

  const sdk = await loadA2aSdk();
  const { keepAliveMs = A2A_OPEN_SSE_KEEP_ALIVE_MS, ...handlerDeps } = exchangeDeps;
  const handler = createA2aOpenRequestHandler({
    ...handlerDeps,
    sdk,
    card: () => buildA2aOpenCard({ endpointUrl: origin.url, profile }),
  });
  const result = await new sdk.JsonRpcTransportHandler(handler).handle(
    body as Record<string, unknown>,
    openCallContext(sdk, call),
  );

  if (!(Symbol.asyncIterator in result)) {
    // A JSON-RPC answer, refusals included: the SDK turns an `A2AError` into an
    // error OBJECT under a 200, which is what the binding specifies and what
    // makes every refusal the handler decides the same status as every other.
    sendJson(res, 200, result, "application/json; charset=utf-8");
    return;
  }
  // A STREAM THAT IS REFUSED NEVER BECOMES ONE. The SDK's v1 transport does not
  // catch what a streaming handler throws, and every refusal this surface has
  // (an unknown id, another visitor's, an ended link's) is thrown on the FIRST
  // frame. So the first frame is taken before the status line is written, and a
  // throw there is answered as the plain JSON-RPC error the non-streaming arm
  // returns: same status, same body. That is what the SDK's own server does,
  // and it is the only shape its own client can read: a bare error object on an
  // open event stream reads to it as "response ID mismatch", which a stock
  // client journey found and no in-process test could have.
  const requestId = (body as { id?: unknown }).id ?? null;
  const errorAnswer = (error: unknown): { jsonrpc: "2.0"; id: unknown; error: unknown } => {
    // A deliberate `A2AError` is told as itself. Anything else is a fault in
    // this process: the caller is told one fixed word, and the log gets the
    // error's NAME and never its message, because a message assembled somewhere
    // below this line is the one string on this route nobody here can vouch for.
    const deliberate = error instanceof sdk.A2AError;
    logOpenRefusal({
      stage: "open_stream",
      reason: deliberate ? "refused" : "stream_failed",
      token,
      detail: deliberate ? error.message : error instanceof Error ? error.name : "unknown",
    });
    return {
      jsonrpc: "2.0",
      id: requestId,
      error: deliberate
        ? sdk.JsonRpcTransportHandler.mapToJSONRPCError(error)
        : { code: -32603, message: "stream_failed" },
    };
  };
  const frames = result[Symbol.asyncIterator]();
  let first: IteratorResult<unknown>;
  try {
    first = await frames.next();
  } catch (error) {
    sendJson(res, 200, errorAnswer(error), "application/json; charset=utf-8");
    return;
  }

  // The SDK owns the SSE header set; CORS rides beside it, because the caller
  // is a browser and a stream it cannot read is a stream it did not get.
  res.writeHead(200, { ...sdk.SSE_HEADERS, ...corsHeaders() });
  // A CLIENT THAT WENT AWAY IS A CLOSE, NOT AN `end()`: the paired route's own
  // finding. Returning the iterator stops the transcript poll a stranger would
  // otherwise hold open for nothing, and frees the address's stream slot.
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
  });
  // Whole writes only: a frame and a comment are each one `write`, so a
  // comment can land between two events and never inside one.
  const keepAlive = setInterval(() => {
    if (!clientGone && !res.writableEnded) {
      res.write(A2A_OPEN_SSE_KEEP_ALIVE);
    }
  }, keepAliveMs);
  keepAlive.unref();
  try {
    for (let next = first; !next.done; next = await frames.next()) {
      if (clientGone || res.writableEnded) {
        break;
      }
      res.write(sdk.formatSSEEvent(next.value));
    }
  } catch (error) {
    // MID-STREAM, after the status line has gone: the same JSON-RPC error, in
    // its envelope with the request's id, as the stream's last event.
    const answer = errorAnswer(error);
    if (!clientGone && !res.writableEnded) {
      res.write(sdk.formatSSEErrorEvent(answer));
    }
  } finally {
    clearInterval(keepAlive);
    // However the loop ended. A generator that is never returned keeps its
    // transcript watch, and its stream slot, until it times out by itself.
    await frames.return?.(undefined);
  }
  if (!clientGone) {
    res.end();
  }
}

/**
 * The route handler. Returns true when it owned the request.
 *
 * Registered under a prefix of its own, longer than 01's pairing handler, which
 * the dispatcher sorts first (it orders prefix matches by descending path
 * length), so the three A2A routes never contend.
 */
export async function a2aOpenHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const token = parseA2aOpenPath(req.url);
  if (token === null) {
    return false;
  }
  const method = (req.method ?? "").toUpperCase();
  if (method === "OPTIONS") {
    // 204 and no body, which is what a preflight is. The headers are the whole
    // answer.
    res.writeHead(204, corsHeaders());
    res.end();
    return true;
  }
  if (method === "GET" || method === "HEAD") {
    await handleOpenCard(req, res, token);
    return true;
  }
  if (method !== "POST") {
    refuseOpen(res, 405, A2A_OPEN_ROUTE_REFUSALS.methodNotAllowed, "method");
    return true;
  }
  await handleOpenRpc(req, res, token);
  return true;
}
