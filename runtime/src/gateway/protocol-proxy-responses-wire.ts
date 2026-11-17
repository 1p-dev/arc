import type { IncomingMessage } from "node:http";
import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import { deriveCodexAccountId } from "../agents/codex-account-id.js";
import { OPENAI_REGISTRY_PROVIDER } from "../catalog/register-curated-providers.js";
import { isChatGptSubscriptionConnection } from "./protocol-proxy-carried-credentials.js";
import { parsePromptCacheKey, scopePromptCacheKey } from "./protocol-proxy-responses-compat.js";
import { isObject, type JsonObject, type ProxyUsageKey } from "./protocol-proxy-shared.js";
import {
  emptyPromptSummary,
  summarisePrompt,
  type PromptPart,
  type PromptSummary,
} from "./usage-db/prompt-summary.js";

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
 * The body that goes upstream: the caller's, with only what the endpoint owns
 * changed.
 *
 * - `model` becomes the id the upstream knows (the caller sent `provider/id`).
 * - `prompt_cache_key` is the caller's value scoped to the calling key, and
 *   dropped when there is nothing to scope it to or it is not a plain
 *   identifier: two keys must never share cache routing or session state
 *   (`scopePromptCacheKey`).
 * - On the ChatGPT backend, `store: false`, `stream: true` and `instructions`,
 *   which the backend refuses a call without and which every proxied request
 *   must carry whoever sent it. Codex sends all three already.
 *
 * Everything else, the tools above all, is the caller's own JSON.
 */
export function upstreamResponsesBody(
  body: JsonObject,
  model: Model<Api>,
  callingKey: ProxyUsageKey | undefined,
): { json: string; cacheKey: string | undefined } {
  const edited: JsonObject = { ...body, model: model.id };
  const callerKey = parsePromptCacheKey(body.prompt_cache_key);
  const cacheKey = callerKey && callingKey ? scopePromptCacheKey(callingKey.id, callerKey) : undefined;
  if (cacheKey) {
    edited.prompt_cache_key = cacheKey;
  } else {
    delete edited.prompt_cache_key;
  }
  if (isChatGptSubscriptionConnection(model)) {
    edited.store = false;
    edited.stream = true;
    if (typeof edited.instructions !== "string" || edited.instructions.length === 0) {
      edited.instructions = CHATGPT_DEFAULT_INSTRUCTIONS;
    }
  }
  return { json: JSON.stringify(edited), cacheKey };
}

/**
 * The request headers a caller names that go upstream with it: the client's
 * own identity and what it declares about the call (its Codex session state,
 * its subagent marker, its beta opt-ins). Never an account steer
 * (`openai-organization`, `openai-project`), never an id that must be scoped
 * (`session_id`, `x-client-request-id`: set from the scoped cache key), never a
 * credential.
 */
const CALLER_HEADERS = new Set(["openai-beta", "originator", "version", "user-agent"]);
const CALLER_HEADER_PREFIXES = ["x-codex-", "x-openai-", "x-oai-"];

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
    headers["openai-beta"] ??= "responses=experimental";
    headers.originator ??= CHATGPT_DEFAULT_ORIGINATOR;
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

export function summariseResponsesPrompt(body: JsonObject, apiKey: ProxyUsageKey | undefined): PromptSummary { // secret-scan-ok: the key's identity record, not a credential
  try {
    return summarisePrompt(promptParts(body), { preview: apiKey?.storePreview !== false });
  } catch {
    return emptyPromptSummary();
  }
}
