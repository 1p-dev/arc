import { createHash } from "node:crypto";
import { isObject } from "./protocol-proxy-shared.js";

/**
 * What a Responses client sends that this endpoint takes in without carrying.
 *
 * Codex CLI (and the OpenAI SDKs) put a few things in every request that the
 * engine behind this endpoint has no equivalent for. Refusing them would end
 * the client's first call, so they are accepted and left out, and each one that
 * changes what the caller asked for is named in the `x-player-one-proxy-unsupported`
 * response header, the way the Anthropic surfaces name theirs. The names:
 *
 * - `web-search`, `image-generation`: a hosted tool, which runs on the
 *   provider's own servers and which this endpoint cannot execute.
 * - `reasoning-items`: a `reasoning` item replayed in `input`. It is opaque
 *   (encrypted) provider state, and the endpoint holds none.
 * - `text-format`: a `text.format` structured-output request.
 */

const HOSTED_TOOLS: ReadonlyMap<string, string> = new Map([
  ["web_search", "web-search"],
  ["web_search_preview", "web-search"],
  ["image_generation", "image-generation"],
]);

/** The names of everything accepted and left out of one request. */
export type DroppedResponsesFeatures = Set<string>;

/** `tools` without its hosted entries; what was removed is added to `dropped`. */
export function withoutHostedTools(tools: unknown, dropped: DroppedResponsesFeatures): unknown {
  if (!Array.isArray(tools)) {
    return tools;
  }
  return tools.filter((tool) => {
    const name = isObject(tool) && typeof tool.type === "string" ? HOSTED_TOOLS.get(tool.type) : undefined;
    if (name) {
      dropped.add(name);
    }
    return !name;
  });
}

/** Notes a `text.format` the engine cannot enforce. A plain-text format asks for nothing. */
export function noteTextFormat(text: unknown, dropped: DroppedResponsesFeatures): void {
  if (isObject(text) && isObject(text.format) && text.format.type !== "text") {
    dropped.add("text-format");
  }
}

const PROMPT_CACHE_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The caller's `prompt_cache_key`, when it is a plain identifier.
 *
 * It only steers the provider's prompt cache, so a value that is not one
 * (wrong type, odd characters, too long) is ignored rather than refused; it
 * also reaches upstream headers on some transports, which is why it is narrow.
 */
export function parsePromptCacheKey(value: unknown): string | undefined {
  return typeof value === "string" && PROMPT_CACHE_KEY.test(value) ? value : undefined;
}

/**
 * What goes upstream as a caller's cache key and session id: derived from the
 * calling API key's id and the caller's value, never the value alone.
 *
 * Provider cache routing and session headers are keyed by it, and two API
 * keys can send the same value (Codex CLI's session ids are guessable, and a
 * shared fixture is common). Scoped, the same caller keeps its cache affinity
 * (the same key and value always give the same id) and two callers can never
 * collide, or reach another caller's cached state. A hash, so it is also a
 * fixed 43 characters of lowercase hex and hyphen: inside the 64 characters
 * and the plain characters every wire and header takes, whatever the caller
 * sent.
 */
export function scopePromptCacheKey(apiKeyId: string, callerKey: string): string {
  const digest = createHash("sha256").update(apiKeyId).update("\0").update(callerKey).digest("hex");
  return `p1-${digest.slice(0, 40)}`;
}

/** A tool or item type as a short identifier, or undefined: the refusals below name it, and never echo anything else the caller sent. */
function plainType(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(value) ? value : undefined;
}

const OWN_TYPES_NOTE =
  "A client's own tool types (custom, namespace, tool_search, local_shell and the rest) and the call, output and reasoning items they produce are carried only on the Responses route (/responses) to a model whose provider forwards that wire to its upstream untouched, where they go upstream as sent; some of those providers take only a streaming request (stream: true). For any other model send function tools and messages, or leave them out; Chat Completions (/chat/completions) also takes a custom tool for any model.";

/** The refusal for a tool that is not a function tool, on the route that translates (every family but OpenAI's own). */
export function nonFunctionToolRefusal(index: number, tool: unknown): string {
  const type = isObject(tool) ? plainType(tool.type) : undefined;
  return `tools[${index}] is ${type ? `a \`${type}\` tool` : "not a function tool"}, and this model takes function tools only. ${OWN_TYPES_NOTE}`;
}

/** The refusal for an input item the translating route cannot carry. */
export function unsupportedInputItemRefusal(index: number, item: unknown): string {
  const type = isObject(item) ? plainType(item.type) : undefined;
  return `input[${index}] is ${type ? `a \`${type}\` item` : "an item"} this model cannot take: it takes messages, function calls and their outputs only. ${OWN_TYPES_NOTE}`;
}
