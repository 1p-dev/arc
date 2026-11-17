import type { IncomingMessage } from "node:http";
import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import { deriveCodexAccountId } from "../agents/codex-account-id.js";
import { stripReasoningEffort, takesNoReasoningEffort } from "../agents/reasoning-effort-contract.js";
import { OPENAI_REGISTRY_PROVIDER } from "../catalog/register-curated-providers.js";
import { isChatGptSubscriptionConnection } from "./protocol-proxy-carried-credentials.js";
import { parsePromptCacheKey, scopePromptCacheKey } from "./protocol-proxy-responses-compat.js";
import { isObject, type JsonObject, ProtocolRequestError, type ProxyUsageKey } from "./protocol-proxy-shared.js";
import { emptyPromptSummary, summarisePrompt, type PromptPart, type PromptSummary } from "./usage-db/prompt-summary.js";

/**
 * The wire half of the Responses forward (protocol-proxy-responses-forward.ts):
 * which rows are forwarded, what is edited in the body, which headers go and
 * come back, and how a forwarded reply is measured without being read.
 */

/**
 * Whether a Responses request is forwarded to the upstream untouched, instead
 * of being translated through the provider layer.
 *
 * Two connections, both OpenAI's own: the API (`openai`, key) and the ChatGPT
 * subscription's. A request to either is the wire these models speak, so what
 * Codex sends (`custom`, `namespace`, `tool_search`, `local_shell` and
 * whatever it sends next) reaches the model, and what the model answers
 * (their call items, reasoning with its encrypted content) reaches Codex, with
 * no list in between that the next Codex release outgrows. Every other family
 * is translated, because it has no such wire to carry them on.
 *
 * The ChatGPT backend answers a streaming call only (`stream: true`), so a
 * request that does not ask for one is translated, as it was before: the
 * provider layer streams upstream and gathers the answer.
 */
export function forwardsResponsesUntouched(model: Model<Api>, body: JsonObject): boolean {
  if (isChatGptSubscriptionConnection(model)) {
    return body.stream === true;
  }
  return model.provider === OPENAI_REGISTRY_PROVIDER.id && model.api === OPENAI_REGISTRY_PROVIDER.api;
}

/** What the ChatGPT backend needs on every call and a client may leave out. */
const CHATGPT_DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";

/** The identity the endpoint's Codex client has always sent to the ChatGPT backend when the caller names none. */
const CHATGPT_DEFAULT_ORIGINATOR = "pi";

/**
 * The upstream URL of the Responses route, for the row's own base URL.
 *
 * The ChatGPT backend's is `<base>/codex/responses`, tolerant of a base that
 * already names the suffix, as the Codex client reads it.
 */
export function responsesUrl(model: Model<Api>): string {
  const base = model.baseUrl.replace(/\/+$/, "");
  if (isChatGptSubscriptionConnection(model)) {
    if (base.endsWith("/codex/responses")) {
      return base;
    }
    return base.endsWith("/codex") ? `${base}/responses` : `${base}/codex/responses`;
  }
  return base.endsWith("/responses") ? base : `${base}/responses`;
}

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
 * The body that goes upstream: the caller's, with only what the endpoint owns
 * changed.
 *
 * - `model` becomes the id the upstream knows (the caller sent `provider/id`).
 * - `prompt_cache_key` is the session scoped to the calling key
 *   (`scopedResponsesSession`), or left out.
 * - `store` is `false`, whatever was sent (a `true` was refused before this).
 * - `reasoning.effort` is left out for a row whose catalogue says it takes
 *   none, as every other request to such a row is (reasoning-effort-contract.ts).
 * - On the ChatGPT backend, `stream: true` and an `instructions` string, which
 *   the backend refuses a call without; `input` as a list, not a bare string;
 *   and no `max_output_tokens`, which it does not take (named in `dropped`, as
 *   on the translating route). Codex sends all of these in the form the backend
 *   wants, so for Codex this changes nothing.
 *
 * Everything else, the tools above all, is the caller's own JSON.
 */
export function upstreamResponsesBody(
  body: JsonObject,
  model: Model<Api>,
  callingKey: ProxyUsageKey | undefined,
): { json: string; cacheKey: string | undefined; dropped: string[] } {
  const edited: JsonObject = { ...body, model: model.id, store: false };
  const cacheKey = scopedResponsesSession(body, callingKey);
  if (cacheKey) {
    edited.prompt_cache_key = cacheKey;
  } else {
    delete edited.prompt_cache_key;
  }
  if (takesNoReasoningEffort(model)) {
    stripReasoningEffort(edited);
  }
  const dropped: string[] = [];
  if (isChatGptSubscriptionConnection(model)) {
    edited.stream = true;
    if (typeof edited.instructions !== "string" || edited.instructions.length === 0) {
      edited.instructions = CHATGPT_DEFAULT_INSTRUCTIONS;
    }
    if (typeof edited.input === "string") {
      edited.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: edited.input }] }];
    }
    if (edited.max_output_tokens !== undefined) {
      delete edited.max_output_tokens;
      dropped.push("max-output-tokens");
    }
  }
  return { json: JSON.stringify(edited), cacheKey, dropped };
}

/**
 * The request headers a caller names that go upstream with it: the client's
 * own identity (`originator`, `version`, `user-agent`), what it declares about
 * the call (`openai-beta`, its subagent and memory-generation markers), and
 * Codex's own `x-codex-*` namespace (turn state, metadata, window and thread
 * ids), by prefix because it grows with each Codex release. A named list for
 * the rest, so an OpenAI header added later is dropped harmlessly rather than
 * passed on as something the upstream might read as an account or routing
 * instruction. Never an account steer
 * (`openai-organization`, `openai-project`, `chatgpt-account-id`), never an id
 * that must be scoped (`session_id`, `x-client-request-id`: set from the scoped
 * session), never a credential.
 */
const CALLER_HEADERS = new Set([
  "openai-beta",
  "originator",
  "version",
  "user-agent",
  "x-openai-subagent",
  "x-openai-memgen-request",
  "x-responsesapi-include-timing-metrics",
]);
const CALLER_HEADER_PREFIXES = ["x-codex-"];

function isCallerHeader(name: string): boolean {
  return CALLER_HEADERS.has(name) || CALLER_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** Throws when the ChatGPT sign-in names no account: the backend cannot be called without one. */
export function upstreamResponsesHeaders(params: {
  req: IncomingMessage;
  model: Model<Api>;
  apiKey: string;
  streaming: boolean;
  cacheKey: string | undefined;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: typeof params.req.headers.accept === "string" ? params.req.headers.accept : "application/json",
  };
  if (params.streaming) {
    headers.accept = "text/event-stream";
  }
  for (const [name, value] of Object.entries(params.model.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  for (const [name, value] of Object.entries(params.req.headers)) {
    const lower = name.toLowerCase();
    if (value !== undefined && isCallerHeader(lower)) {
      headers[lower] = Array.isArray(value) ? value.join(",") : value;
    }
  }
  if (params.cacheKey) {
    headers["session-id"] = params.cacheKey;
    headers["x-client-request-id"] = params.cacheKey;
  }
  if (isChatGptSubscriptionConnection(params.model)) {
    const accountId = deriveCodexAccountId(params.apiKey);
    if (!accountId) {
      throw new Error("the ChatGPT sign-in names no account");
    }
    headers["chatgpt-account-id"] = accountId;
    // Unioned, as the Anthropic route unions its betas: the backend's own beta stays on whatever the client declared.
    headers["openai-beta"] = [
      ...new Set(["responses=experimental", ...(headers["openai-beta"] ?? "").split(",").map((beta) => beta.trim())]),
    ]
      .filter(Boolean)
      .join(",");
    headers.originator ??= CHATGPT_DEFAULT_ORIGINATOR;
    headers["user-agent"] ??= CHATGPT_DEFAULT_ORIGINATOR;
  }
  headers.authorization = `Bearer ${params.apiKey}`;
  return headers;
}

/**
 * The reply headers worth relaying: the type, the limit state a client waits
 * on (`retry-after`, the rate-limit and Codex plan headers), and the request's
 * identity. Not the operator's organisation or project, and not the length or
 * encoding of a body this endpoint streams on itself.
 */
const RELAYED_HEADERS = new Set([
  "content-type",
  "retry-after",
  "request-id",
  "x-request-id",
  "x-reasoning-included",
  "x-models-etag",
  "openai-model",
  "openai-processing-ms",
  "openai-version",
]);
const RELAYED_HEADER_PREFIXES = ["x-ratelimit-", "x-codex-"];

export function isRelayedResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return RELAYED_HEADERS.has(lower) || RELAYED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Token counts and the end of the call, read off a reply that is being
 * forwarded, not consumed. Nothing here changes a byte: it is handed the text
 * that has already gone out, and a line that is not a terminal event is
 * skipped without being parsed.
 *
 * The ChatGPT backend reports usage only on `response.completed`, whose
 * `output` is empty (the items come as `response.output_item.done`); that is
 * all this reads.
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

/** Cuts the operator's own identifiers out of every string of a parsed refusal, at any depth. */
function redactIdentifiers(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/(?<![A-Za-z0-9])org-[A-Za-z0-9]+/g, "org-[redacted]")
      .replace(/(?<![A-Za-z0-9])proj_[A-Za-z0-9]+/g, "proj_[redacted]")
      .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-*.]{4,}/g, "sk-[redacted]");
  }
  if (Array.isArray(value)) {
    return value.map(redactIdentifiers);
  }
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactIdentifiers(inner)]));
  }
  return value;
}

/**
 * An upstream refusal as the caller may read it.
 *
 * Relayed as the upstream wrote it, because a client reads its wording and codes
 * (a context that is too long, a plan's usage limit with its reset time), with
 * two exceptions: the operator's own identifiers in it (an organisation, a
 * project, the tail of a key, which a rate-limit message quotes) are cut out of
 * every string, and an upstream 401 or 403, which is the operator's credential
 * failing and not the caller's, reaches the caller as the generic 502 it always
 * did, so a client does not go and re-authenticate a key that is fine. A reply
 * that is not a JSON object whatever its content type says (a gateway's HTML
 * error page, a body cut at the cap) is replaced by the generic error with the
 * same status.
 */
export function refusalForCaller(params: { status: number; text: string }): {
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
    return isObject(parsed)
      ? { status, text: JSON.stringify(redactIdentifiers(parsed)), replaced: false }
      : generic();
  } catch {
    return generic();
  }
}
