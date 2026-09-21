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
 *   - `readEasyWireEnvelope` (`a2a/wire/envelope.ts`). THE ENVELOPE IS REFUSED,
 *     NOT MERELY UNREQUIRED, which is the design's one structural correction.
 *     An anonymous caller controls the whole request body, so
 *     `metadata["easy.a2a"]` carrying `author: {kind:"human", displayName:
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
import { A2A_OPEN_ROUTE_PREFIX } from "../open/types.js";

import { admitOpenA2aRequest, a2aOpenAdmissionWireRefusal } from "../open/admission.js";
import { a2aOpenTokenHandle } from "../open/token.js";
import { buildA2aOpenCard } from "../open/card.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { loadA2aSdk } from "../transport/sdk-load.js";
import { resolveA2aRequestUrl } from "./request-url.js";
import { readA2aRequestBody } from "./request-body.js";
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
  /** The exchange surface is not built on this branch yet. */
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
 * The specification is silent on CORS end to end, so this is Easy's decision.
 * CREDENTIALS ARE NEVER ALLOWED, which is what keeps a permissive origin from
 * being a cross-site request forgery surface: with no credentials there is no
 * ambient authority for another origin's page to spend. `Vary: Origin` is set
 * so a cache cannot serve one site's answer to another, and it is set even when
 * the answer does not vary yet, because the origin allowlist will make it vary
 * and a cache populated before that lands would outlive the change.
 */
function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": "Content-Type",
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
  if (res.headersSent) {
    return;
  }
  const body = JSON.stringify({ error: reason });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...corsHeaders(),
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, payload: unknown, contentType: string): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    ...corsHeaders(),
  });
  res.end(body);
}

/**
 * Take `easy.a2a` out of a parsed JSON-RPC body, wherever it sits.
 *
 * THE STRIP IS STRUCTURAL AND NOT A SEARCH. It deletes the one key from the
 * message's metadata bag, which is the only place the wire reader ever looks
 * (`wire/envelope.ts` reads `metadata["easy.a2a"]`), so a caller cannot move it
 * somewhere this misses and the handler still finds. Returns the body to
 * re-serialise, so what reaches the SDK is bytes this module produced rather
 * than bytes a stranger sent.
 *
 * Exported for its own test: the case that matters sends a COMPLETE, WELL-FORMED
 * envelope with a human author and a chain at hop 1 and asserts it is gone.
 */
export function stripEasyEnvelopeFromOpenBody(body: unknown): unknown {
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
      delete (metadata as Record<string, unknown>)["easy.a2a"];
    }
  }
  // The request's OWN metadata bag, which `params.metadata` is on several
  // methods. Stripped for the same reason and not because anything reads it
  // today: "not read today" is how the first one got in.
  const requestMetadata = (params as Record<string, unknown>).metadata;
  if (requestMetadata && typeof requestMetadata === "object") {
    delete (requestMetadata as Record<string, unknown>)["easy.a2a"];
  }
  return body;
}

async function handleOpenCard(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
  const origin = resolveA2aRequestUrl(req);
  if (!origin.ok) {
    refuseOpen(res, 400, "wrong_origin", "card_origin");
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
  );
}

/**
 * The exchange, which is NOT BUILT ON THIS BRANCH and refuses in its own words.
 *
 * Merged dark deliberately (`planning/a2a-agent-sharing/ORCHESTRATOR.md`: "a
 * surface that is not built refuses in its own words rather than falling back
 * to a local path, and the refusal is pinned"). What IS built and load-bearing
 * already: the admission, so a token that names nothing is refused here exactly
 * as it will be later; and the strip, so the increment that wires the handler
 * inherits a body with no envelope in it rather than having to remember.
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
    // The operator's detail is a function, so it cannot reach this body; it is
    // read here for the log and nowhere else.
    logOpenRefusal({
      stage: "open_admission",
      reason: admitted.reason,
      token,
      detail: admitted.operatorDetail?.(),
    });
    refuseOpen(res, admitted.status, a2aOpenAdmissionWireRefusal(admitted.reason), "admission");
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.body.toString("utf8"));
  } catch {
    refuseOpen(res, 400, A2A_OPEN_ROUTE_REFUSALS.malformedBody, "parse");
    return;
  }
  // STRIPPED HERE, on the branch that does not yet dispatch, so the next
  // increment cannot land a handler that reads an envelope this route forgot to
  // remove. The value is deliberately unused until then.
  void stripEasyEnvelopeFromOpenBody(parsed);
  refuseOpen(res, 501, A2A_OPEN_ROUTE_REFUSALS.notImplemented, "not_built");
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
