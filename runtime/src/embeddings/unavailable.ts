import { getKnownProvider } from "../agents/providers/known-providers.js";
import type { ProviderAccessReason } from "../agents/providers/provider-access.js";
import { EMBEDDING_ADAPTERS } from "./catalogue.js";

/**
 * Why there is no embedding provider, as a value: `no-provider` when "auto"
 * found no connected provider that embeds, `does-not-embed` when the caller
 * names a built-in provider that has no embedding models, otherwise the
 * provider access seam's reason for the provider named (by its catalogue id).
 * A caller decides on this, never on the sentence below.
 */
export type EmbeddingUnavailable =
  | { reason: "no-provider" }
  /** The caller names a built-in provider with no embedding models (a chat-only provider, Player One Voice). */
  | { reason: "does-not-embed"; provider: string }
  /**
   * The seam's reason; for a turn refusal (T-1207) also its own sentence (`message`), which names the refused account
   * and its switch rather than the provider alone.
   */
  | { reason: ProviderAccessReason; provider: string; message?: string }
  /**
   * The index is built on `model` and that model cannot serve now (`cause`, in the
   * words of the other reasons). The index is never moved to another model by
   * itself (binding.ts).
   */
  | { reason: "index-bound"; provider: string; model: string; cause: BoundCause };

/**
 * Why the model an index is bound to cannot serve: a reason a provider gives, that the catalogue now serves the model
 * under another id, or `needs-ok`: its account bills and is not allowed for embeddings, so searches by meaning wait for
 * the operator's OK (Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes).
 */
export type BoundCause = ProviderAccessReason | "does-not-embed" | "model-changed" | "needs-ok";

/** The provider's name on the Accounts page, else its id. */
function providerName(provider: string): string {
  return getKnownProvider(provider)?.displayName ?? provider;
}

/** The providers that can embed, by name, for the sentence that says none is connected. */
function embeddingProviderNames(): string {
  const names = EMBEDDING_ADAPTERS.map((adapter) => providerName(adapter.provider));
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : (names[0] ?? "");
}

/** What is missing and where to fix it, as two clauses: the cause (no full stop) and the fix (a full sentence). */
function unavailableParts(unavailable: EmbeddingUnavailable): { cause: string; fix: string } {
  if (unavailable.reason === "no-provider") {
    return {
      cause: "No embedding provider is connected",
      fix: `Connect a provider that embeds (${embeddingProviderNames()}) on the Accounts page.`,
    };
  }
  if (unavailable.reason === "index-bound") {
    const name = providerName(unavailable.provider);
    const why: Record<BoundCause, string> = {
      "not-connected": `${name} is not connected`,
      "switched-off": `${name} is switched off on the Accounts page`,
      unavailable: `${name} has no account that can serve right now`,
      "needs-api-key": `${name} is connected by a sign-in, and embeddings need an API key`,
      "kept-out": `${name}'s account is not used automatically for embeddings`,
      "not-for-others": `${name}'s account is not used for other people's work`,
      "not-for-unattended": `${name}'s account is not used for unattended work`,
      "only-when-picked": `${name}'s account for embeddings can't serve, and its others are used only when picked`,
      "not-in-pool": `${name} is not in this chat's account pool`,
      "does-not-embed": `${name} offers no embedding models`,
      "model-changed": `${name} now serves it under another id`,
      "needs-ok": `${name}'s account bills and is not allowed for embeddings, so searching by meaning waits for your OK`,
    };
    return {
      cause: `The index is built on ${unavailable.model}, and ${why[unavailable.cause]}`,
      fix:
        unavailable.cause === "needs-ok"
          ? "Allow Memory search in the account's Used for panel on the Accounts page. Keyword search keeps working, and nothing is re-embedded."
          : "Fix that on the Accounts page. An index is never moved to another model by itself.",
    };
  }
  const name = providerName(unavailable.provider);
  switch (unavailable.reason) {
    case "does-not-embed":
      return {
        cause: `${name} offers no embedding models`,
        fix: "Choose a provider that embeds on Admin > Embedding Models.",
      };
    case "not-connected":
      return {
        cause: `${name} is not connected`,
        fix: `Connect ${name} on the Accounts page, or choose another embedding model.`,
      };
    case "switched-off":
      return {
        cause: `${name} is switched off on the Accounts page`,
        fix: "Switch it on there, or choose another embedding model.",
      };
    case "unavailable":
      return {
        cause: `${name} has no account that can serve right now`,
        fix: "Check its accounts on the Accounts page.",
      };
    case "needs-api-key":
      return {
        cause: `${name} is connected by a sign-in, and embeddings need an API key`,
        fix: `Add an API key to ${name} on the Accounts page.`,
      };
    case "kept-out":
      return {
        cause: `${name}'s account is not used automatically for embeddings`,
        fix: "Choose another embedding model, or switch Memory search on in the account's Used for panel on the Accounts page.",
      };
    case "not-for-others":
      return {
        cause: `${name}'s account is not used for other people's work`,
        fix: "Turn it on in its account window. Keyword search keeps working.",
      };
    case "not-for-unattended":
      return {
        cause: `${name}'s account is not used for unattended work`,
        fix: "Turn it on in its account window. Keyword search keeps working.",
      };
    case "not-in-pool":
      return {
        cause: `${name} is not in this chat's account pool`,
        fix: "Add it to that pool on the Accounts page (Admin → Accounts). Keyword search keeps working.",
      };
    case "only-when-picked":
      return {
        cause: `${name}'s account for embeddings can't serve, and its others are used only when picked`,
        fix: "Turn that account back on, or switch Embeddings on in another account's Used for panel on the Accounts page. Keyword search keeps working.",
      };
  }
}

/** The plain sentence for an operator or an agent: what is missing, then where to fix it. */
export function describeEmbeddingUnavailable(unavailable: EmbeddingUnavailable): string {
  if ("message" in unavailable && unavailable.message) {
    return `${unavailable.message} Keyword search keeps working.`;
  }
  const { cause, fix } = unavailableParts(unavailable);
  return `${cause}. ${fix}`;
}
