import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

// Which transports the compaction call is sent on, and how
// (private-repo/1p/plans/session-compaction-strategies/sections/01-every-provider.md#each-transport).
//
// The call is the turn's own request with the instruction last, so the provider
// reads it from its prompt cache only when the request goes out whole. A stream
// function is handed the whole context on every call (pi-ai's StreamFunction:
// the system prompt, every message and the tools), so a request goes out whole
// unless the stream keeps state of its own between requests and sends only
// what is new. Every model API is therefore admitted, and a stream that keeps
// state says how it is asked for a whole request instead. Player One's OpenAI
// WebSocket stream is the one that does: it chains each request to the
// previous response, and a cut request sent on the chain would land on top of
// the conversation the server holds.
//
// The APIs read for state, all of which send a whole request each time:
// anthropic-messages, bedrock-converse-stream, openai-responses,
// azure-openai-responses (store: false, no previous response), openai-completions,
// google-generative-ai, google-vertex (the same request through @google/genai's
// Vertex client), mistral-conversations (despite its name, Mistral's chat
// completions endpoint, the whole message list each time), pi-messages (one
// POST of the model, the context and the options), and the runtime's own ollama
// stream. Codex keeps a chain inside pi-ai, but sends only a difference when the
// new input extends the last request and its reply; a cut request is not one, so
// it goes out whole and the chain is forgotten.
//
// Why an API nobody has read is admitted too: a stream that keeps state already
// meets requests that do not extend its last one, after a retry, a model
// fallback and every compaction, whose next turn starts from the summary. The
// call is no new shape for it: the start of its last request and one message
// more. A stream that mistakes such a request for a continuation is already
// wrong after every compaction, as the WebSocket stream was until 5914d81354,
// and is fixed in the stream. Refusing the call would leave that API with no
// compaction at all once the separate compactor is gone.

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
 * The transport a turn's requests go out on, as the call needs it.
 * `turnTransport` is the one the attempt installed in place of the model's API,
 * when it installed one that keeps state between requests; otherwise the
 * model's API sends each request whole.
 */
export function resolveCompactionCacheCallTransport(params: {
  api: string;
  turnTransport?: CompactionCacheCallTransport;
}): CompactionCacheCallTransport {
  return params.turnTransport ?? { name: params.api };
}
