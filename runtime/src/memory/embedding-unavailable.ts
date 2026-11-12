import { getKnownProvider } from "../agents/providers/known-providers.js";
import type { ProviderAccessReason } from "../agents/providers/provider-access.js";
import { MEMORY_EMBEDDING_ADAPTERS } from "./embedding-catalogue.js";

/**
 * Why memory search has no embedding provider, as a value: `no-provider` when
 * "auto" found no connected provider that embeds, `does-not-embed` when the
 * setting names a built-in provider that has no embedding models, otherwise
 * the provider access seam's reason for the provider the setting names (by
 * its catalogue id). Memory search then matches by text only, and its status, the
 * `memory_search` result and Admin > Embedding Models read this, never the
 * sentence below.
 */
export type EmbeddingUnavailable =
  | { reason: "no-provider" }
  /** The setting names a built-in provider with no embedding models (a chat-only provider, Player One Provider). */
  | { reason: "does-not-embed"; provider: string }
  | { reason: ProviderAccessReason; provider: string };

/** The provider's name on the Providers page, else its id. */
function providerName(provider: string): string {
  return getKnownProvider(provider)?.displayName ?? provider;
}

/** The providers memory search can embed with, by name, for the sentence that says none is connected. */
function embeddingProviderNames(): string {
  const names = MEMORY_EMBEDDING_ADAPTERS.map((adapter) => providerName(adapter.provider));
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : (names[0] ?? "");
}

/** The plain sentence for an operator or an agent: what is missing and where to fix it. */
export function describeEmbeddingUnavailable(unavailable: EmbeddingUnavailable): string {
  const textOnly = "so memory search matches by text only";
  if (unavailable.reason === "no-provider") {
    return `No embedding provider is connected, ${textOnly}. Connect a provider that embeds (${embeddingProviderNames()}) on the Providers page.`;
  }
  const name = providerName(unavailable.provider);
  switch (unavailable.reason) {
    case "does-not-embed":
      return `${name} offers no embedding models, ${textOnly}. Choose a provider that embeds on Admin > Embedding Models.`;
    case "not-connected":
      return `${name} is not connected, ${textOnly}. Connect ${name} on the Providers page, or choose another embedding model.`;
    case "switched-off":
      return `${name} is switched off on the Providers page, ${textOnly}. Switch it on there, or choose another embedding model.`;
    case "unavailable":
      return `${name} has no account that can serve right now, ${textOnly}. Check its accounts on the Providers page.`;
    case "needs-api-key":
      return `${name} is connected by a sign-in, and embeddings need an API key, ${textOnly}. Add an API key to ${name} on the Providers page.`;
  }
}
