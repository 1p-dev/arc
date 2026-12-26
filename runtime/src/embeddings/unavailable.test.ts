import { describe, expect, it } from "vitest";
import { describeEmbeddingUnavailable } from "./unavailable.js";

describe("embedding unavailable sentences", () => {
  it("say the cause and then the fix, for each reason", () => {
    expect(describeEmbeddingUnavailable({ reason: "not-connected", provider: "openai" })).toBe(
      "OpenAI is not connected. Connect OpenAI on the Accounts page, or choose another embedding model.",
    );
    expect(describeEmbeddingUnavailable({ reason: "switched-off", provider: "openai" })).toBe(
      "OpenAI is switched off on the Accounts page. Switch it on there, or choose another embedding model.",
    );
    expect(describeEmbeddingUnavailable({ reason: "unavailable", provider: "openai" })).toBe(
      "OpenAI has no account that can serve right now. Check its accounts on the Accounts page.",
    );
    expect(describeEmbeddingUnavailable({ reason: "needs-api-key", provider: "openai" })).toBe(
      "OpenAI is connected by a sign-in, and embeddings need an API key. Add an API key to OpenAI on the Accounts page.",
    );
    expect(describeEmbeddingUnavailable({ reason: "kept-out", provider: "openai" })).toBe(
      "OpenAI's account is not used automatically for embeddings. Choose another embedding model, or switch Memory search on in the account's Used for panel on the Accounts page.",
    );
    expect(describeEmbeddingUnavailable({ reason: "does-not-embed", provider: "anthropic" })).toBe(
      "Anthropic offers no embedding models. Choose a provider that embeds on Admin > Routing & Models > Other Uses > Memory search.",
    );
    expect(describeEmbeddingUnavailable({ reason: "no-provider" })).toMatch(
      /^No embedding provider is connected\. Connect a provider that embeds \(.+\) on the Accounts page\.$/,
    );
  });

  it("names Ollama as the Accounts page does", () => {
    expect(describeEmbeddingUnavailable({ reason: "switched-off", provider: "ollama" })).toBe(
      "Ollama is switched off on the Accounts page. Switch it on there, or choose another embedding model.",
    );
  });

  it("says an index bound to a model that cannot serve is never moved by itself", () => {
    expect(
      describeEmbeddingUnavailable({
        reason: "index-bound",
        provider: "openai",
        model: "text-embedding-3-small",
        cause: "not-connected",
      }),
    ).toBe(
      "The index is built on text-embedding-3-small, and OpenAI is not connected. Fix that on the Accounts page. An index is never moved to another model by itself.",
    );
    expect(
      describeEmbeddingUnavailable({ reason: "index-bound", provider: "google", model: "old", cause: "model-changed" }),
    ).toContain("Google Gemini now serves it under another id");
  });
});
