import type { IncomingMessage } from "node:http";
import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import { holdRequestForModel } from "../agents/request-contract.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import { parsePromptCacheKey, scopePromptCacheKey } from "./protocol-proxy-responses-compat.js";
import { isObject, type JsonObject, ProtocolRequestError, type ProxyUsageKey } from "./protocol-proxy-shared.js";
import { emptyPromptSummary, summarisePrompt, type PromptPart, type PromptSummary } from "./usage-db/prompt-summary.js";

/**
 * The route's half of the Responses forward (protocol-proxy-responses-forward.ts):
 * what the endpoint edits in the body, the headers every forwarded call carries,
 * and how a forwarded reply is measured and its refusals cleaned without being
 * read. Everything that names a provider is the provider's own hook
 * (`ProviderResponsesForward`, plugins/types.ts), called from here and never
 * restated here.
 */

/**
 * The caller's session on this endpoint: its `prompt_cache_key` scoped to the
 * calling key, or undefined when it names none, is not a plain identifier, or
 * there is no key to scope it to. Two keys must never share cache routing or
 * session state, so the caller's value never goes upstream alone
 * (`scopePromptCacheKey`), and it also names the session for the account pin
 * (protocol-proxy-session-pin.ts).
 */
export function scopedResponsesSession(body: JsonObject, callingKey: ProxyUsageKey | undefined): string | undefined {
  const callerKey = parsePromptCacheKey(body.prompt_cache_key);
  return callerKey && callingKey ? scopePromptCacheKey(callingKey.id, callerKey) : undefined;
}

/**
 * The state the endpoint does not hold for a caller, refused as before: a
 * stored response, a response to continue from, a conversation. The upstream
 * would keep the caller's prompts on the operator's own project, and an id
 * from one call is not the caller's to chain from another. Every request is
 * sent `store: false` (`upstreamResponsesBody`), so a caller who sends
 * nothing about it keeps nothing upstream either.
 */
export function refuseStatefulResponsesRequest(body: JsonObject): void {
  if (body.store === true) {
    throw new ProtocolRequestError(400, "Stored Responses state is not supported.");
  }
  // A `null` is "none" to the SDKs that send every field.
  if (body.previous_response_id != null) {
    throw new ProtocolRequestError(400, "previous_response_id is not supported; send the full input history.");
  }
  if (body.conversation != null) {
    throw new ProtocolRequestError(400, "conversation is not supported; send the full input history.");
  }
}

/**
 * The body that goes upstream: the caller's, with what the provider's upstream
 * requires (`prepareBody`) and then, last, what the route owns, so no hook can
 * undo it.
 *
 * - `model` becomes the id the upstream knows (the caller sent `provider/id`).
 * - `prompt_cache_key` is the session scoped to the calling key
 *   (`scopedResponsesSession`), or left out.
 * - `store` is `false`, whatever was sent (a `true` was refused before this).
 * - the body is held to the row's request contract, as every other request
 *   to the row is (agents/request-contract.ts): `reasoning.effort` left out
 *   for a row that takes none and put on the row's ladder otherwise ("none"
 *   to a row that cannot switch thinking off is its lowest rung), a parameter
 *   the row refuses left out, `max_output_tokens` no more than the row's
 *   `maxTokens`, and a forced `tool_choice` sent as auto where the row
 *   refuses one.
 *
 * Everything else, the tools above all, is the caller's own JSON. `streaming`
 * is read from what goes upstream, because that is what the reply will be.
 */
export function upstreamResponsesBody(
  body: JsonObject,
  model: Model<Api>,
  callingKey: ProxyUsageKey | undefined,
  forward: ProviderResponsesForward,
  /** Optional wire-level model override applied last (e.g. `aN/<model>` for a derived router account). */
  modelOverride?: string,
): { json: string; cacheKey: string | undefined; dropped: string[]; streaming: boolean } {
  const edited: JsonObject = { ...body };
  const dropped = forward.prepareBody?.({ model, body: edited })?.dropped ?? [];
  edited.model = model.id;
  edited.store = false;
  const cacheKey = scopedResponsesSession(body, callingKey);
  if (cacheKey) {
    edited.prompt_cache_key = cacheKey;
  } else {
    delete edited.prompt_cache_key;
  }
  holdRequestForModel(model, edited);
  if (modelOverride) {
    edited.model = modelOverride;
  }
  return { json: JSON.stringify(edited), cacheKey, dropped, streaming: edited.stream === true };
}

/** What a caller sends that is its own credential or the framing of its own connection: never handed to a provider's hook. */
const NEVER_FORWARDED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "cookie",
  "proxy-authorization",
  "host",
  "connection",
  "keep-alive",
  "te",
  "upgrade",
  "transfer-encoding",
  "content-length",
  "content-encoding",
]);

/**
 * The headers of a forwarded call: the type and what the row itself carries,
 * then the provider's (`requestHeaders`, which names which of the caller's go
 * with it), then the credential, last, so nothing can displace it. May throw
 * when the provider cannot make the call.
 */
export function upstreamResponsesHeaders(params: {
  req: IncomingMessage;
  model: Model<Api>;
  apiKey: string;
  streaming: boolean;
  cacheKey: string | undefined;
  forward: ProviderResponsesForward;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: params.streaming ? "text/event-stream" : "application/json",
  };
  for (const [name, value] of Object.entries(params.model.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  const callerHeaders: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(params.req.headers)) {
    const lower = name.toLowerCase();
    // The caller's credentials and its connection's own framing are never handed to a provider.
    if (!NEVER_FORWARDED_HEADERS.has(lower)) {
      callerHeaders[lower] = value;
    }
  }
  const own = params.forward.requestHeaders?.({
    model: params.model,
    credential: params.apiKey, // secret-scan-ok: handed to the provider hook, never logged
    streaming: params.streaming,
    sessionId: params.cacheKey,
    callerHeaders,
  });
  for (const [name, value] of Object.entries(own ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  headers.authorization = `Bearer ${params.apiKey}`;
  return headers;
}

/**
 * Whether a reply header goes back to the caller: the type, the retry time a
 * client waits on and the request's identity always, anything else only when the
 * provider says so (`relaysReplyHeader`). Never the length or encoding of a body
 * this endpoint streams on itself.
 */
const RELAYED_HEADERS = new Set(["content-type", "retry-after", "request-id", "x-request-id"]);
/** Whatever a provider says: a cookie, or the framing of a body this endpoint streams on itself. */
const NEVER_RELAYED_HEADERS = new Set([
  "set-cookie",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

export function isRelayedResponseHeader(name: string, forward: ProviderResponsesForward): boolean {
  const lower = name.toLowerCase();
  if (NEVER_RELAYED_HEADERS.has(lower)) {
    return false;
  }
  return RELAYED_HEADERS.has(lower) || forward.relaysReplyHeader?.(lower) === true;
}

/**
 * Token counts and the end of the call, read off a reply that is being
 * forwarded, not consumed. Nothing here changes a byte: it is handed the text
 * that has already gone out, and a line that is not a terminal event is
 * skipped without being parsed.
 *
 * The Responses wire reports usage on `response.completed`; some upstreams
 * leave that event's `output` empty and send the items as
 * `response.output_item.done`, so this reads the usage and the status only.
 */
export class ResponsesReplyScanner {
  #pending = "";
  #usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  /** How the call ended, when the reply said: a `response.completed` or `incomplete` is a model answer; a `failed` is not. */
  ended: "answered" | "failed" | undefined;

  #take(response: unknown): void {
    if (!isObject(response)) {
      return;
    }
    if (response.status === "completed" || response.status === "incomplete") {
      this.ended = "answered";
    } else if (response.status === "failed") {
      this.ended = "failed";
    }
    const usage = response.usage;
    if (!isObject(usage)) {
      return;
    }
    const read = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const details = isObject(usage.input_tokens_details) ? usage.input_tokens_details : {};
    const cached = read(details.cached_tokens);
    this.#usage.input = Math.max(0, read(usage.input_tokens) - cached);
    this.#usage.cacheRead = cached;
    this.#usage.output = read(usage.output_tokens);
  }

  /** One JSON document: the whole body of a non-streaming reply. */
  json(text: string): void {
    try {
      this.#take(JSON.parse(text) as unknown);
    } catch {
      // The reply reached the caller intact; only the numbers are lost.
    }
  }

  /** A chunk of an SSE stream, in arrival order. */
  sse(chunk: string): void {
    this.#pending += chunk;
    let newline = this.#pending.indexOf("\n");
    while (newline >= 0) {
      const line = this.#pending.slice(0, newline);
      this.#pending = this.#pending.slice(newline + 1);
      newline = this.#pending.indexOf("\n");
      if (!line.startsWith("data:")) {
        continue;
      }
      if (
        !line.includes('"response.completed"') &&
        !line.includes('"response.incomplete"') &&
        !line.includes('"response.failed"')
      ) {
        continue;
      }
      try {
        const event = JSON.parse(line.slice(5).trim()) as unknown;
        if (isObject(event)) {
          this.#take(event.response);
        }
      } catch {
        continue;
      }
    }
  }

  /** The totals, priced with the row's own rates (a plan account's are zero). */
  usage(model: Model<Api>): Usage {
    this.#usage.totalTokens = this.#usage.input + this.#usage.output + this.#usage.cacheRead; // secret-scan-ok: token counts
    try {
      this.#usage.cost = calculateCost(model, this.#usage);
    } catch {
      // A row without rates prices at zero rather than failing the call.
    }
    return this.#usage;
  }
}

/** The prompt text of a Responses body, for the call log's recognisable row, without copying it. */
function* promptParts(body: JsonObject): Generator<PromptPart> {
  let index = 0;
  if (typeof body.instructions === "string" && body.instructions) {
    yield { message: index++, role: "system", text: body.instructions };
  }
  if (typeof body.input === "string") {
    yield { message: index++, role: "user", text: body.input };
    return;
  }
  if (!Array.isArray(body.input)) {
    return;
  }
  for (const item of body.input) {
    const current = index++;
    if (!isObject(item) || (item.type !== undefined && item.type !== "message")) {
      continue;
    }
    const role = typeof item.role === "string" ? item.role : "user";
    if (typeof item.content === "string") {
      yield { message: current, role, text: item.content };
    } else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (isObject(part) && typeof part.text === "string") {
          yield { message: current, role, text: part.text };
        }
      }
    }
  }
}

export function summariseResponsesPrompt(body: JsonObject, callingKey: ProxyUsageKey | undefined): PromptSummary {
  try {
    return summarisePrompt(promptParts(body), { preview: callingKey?.storePreview !== false });
  } catch {
    return emptyPromptSummary();
  }
}

/** Cuts what is the operator's own out of every string of a parsed refusal, at any depth. */
function redactStrings(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((inner) => redactStrings(inner, redact));
  }
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactStrings(inner, redact)]));
  }
  return value;
}

/**
 * An upstream refusal as the caller may read it.
 *
 * Relayed as the upstream wrote it, because a client reads its wording and codes
 * (a context that is too long, a plan's usage limit with its reset time), with
 * two exceptions: what is the operator's own in it (the provider says what, in
 * `redactRefusalText`, applied to every string) is cut out, and an upstream 401
 * or 403, which is the operator's credential failing and not the caller's,
 * reaches the caller as the generic 502 it always did, so a client does not go
 * and re-authenticate a key that is fine. A reply that is not a JSON object
 * whatever its content type says (a gateway's HTML error page, a body cut at
 * the cap) is replaced by the generic error with the same status.
 */
export function refusalForCaller(params: { status: number; text: string; redact?: (text: string) => string }): {
  status: number;
  text: string;
  replaced: boolean;
} {
  const status = params.status === 401 || params.status === 403 ? 502 : params.status;
  const generic = () => {
    const message = status === 429 ? "Upstream provider rate limited the request." : "Upstream inference failed.";
    const type = status === 429 ? "rate_limit_error" : "api_error";
    return { status, text: JSON.stringify({ error: { message, type } }), replaced: true };
  };
  if (status !== params.status) {
    return generic();
  }
  try {
    const parsed = JSON.parse(params.text) as unknown;
    if (!isObject(parsed)) {
      return generic();
    }
    const cleaned = params.redact ? redactStrings(parsed, params.redact) : parsed;
    return { status, text: JSON.stringify(cleaned), replaced: false };
  } catch {
    return generic();
  }
}
