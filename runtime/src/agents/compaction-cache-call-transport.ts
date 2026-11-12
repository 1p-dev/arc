import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

// Which transports the compaction call is sent on, and how
// (private-repo/1p/plans/session-compaction-strategies/sections/01-every-provider.md#each-transport).
//
// The call is the turn's own request with the instruction last, so the provider
// reads it from its prompt cache only when the request goes out whole. Every
// transport below sends a whole request each time but one: Player One's OpenAI
// WebSocket stream sends only what is new, chained to the previous response,
// and a cut request would land on top of the conversation the server holds.
// That transport says how it is asked for a whole request instead.

/** What the call needs to know about the transport a turn's requests go out on. */
export type CompactionCacheCallTransport = {
  /** The transport's name, for the log. */
  name: string;
  /**
   * What the call adds to its stream options so that its request goes out
   * whole, with no link to an earlier one. Absent where every request does.
   */
  wholeRequestOptions?: Pick<SimpleStreamOptions, "transport">;
};

/**
 * The model APIs whose stream function sends the whole request each time.
 *
 * Codex keeps a chain inside pi-ai, but sends only a difference when the new
 * input extends the last request and its reply; a cut request is not one, so it
 * goes out whole and the chain is forgotten. Ollama is the runtime's own
 * stream, which keeps nothing between requests. An API not listed here has not
 * been read for state between requests, and keeps the separate compactor.
 */
const WHOLE_REQUEST_APIS: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "bedrock-converse-stream",
  "openai-responses",
  "openai-codex-responses",
  "openai-completions",
  "google-generative-ai",
  "ollama",
]);

/**
 * The transport a turn's requests go out on, as the call needs it, or
 * undefined where the call is not sent. `turnTransport` is the one the attempt
 * installed in place of the model's API, when it installed one that keeps
 * state between requests.
 */
export function resolveCompactionCacheCallTransport(params: {
  api: string;
  turnTransport?: CompactionCacheCallTransport;
}): CompactionCacheCallTransport | undefined {
  if (params.turnTransport) {
    return params.turnTransport;
  }
  return WHOLE_REQUEST_APIS.has(params.api) ? { name: params.api } : undefined;
}
