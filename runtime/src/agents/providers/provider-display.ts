/**
 * Friendly provider display names for agent-facing surfaces (whoami /
 * providers_info), so an agent can say "Claude" instead of the raw id
 * "anthropic" and pick the register it wants.
 *
 * `name` (the brand / family label) MIRRORS the model pickers' single source of
 * truth, ui/src/components/modelProviders.ts (`PROVIDER_FAMILIES`), and
 * `productTitle` mirrors the providers settings rows
 * (ui/src/components/settings/ProvidersSection.tsx `PROVIDER_DISPLAY`). The UI
 * and the runtime are separate builds and cannot share the module, so keep
 * these in sync when either list changes. `vendor` (the company behind the
 * brand) is extra context the UI doesn't carry.
 *
 * Unknown providers fall back to a prettified id (same rule as the UI's
 * `prettifyProviderId`) so a new/dev provider is never shown as a raw slug.
 */

export interface ProviderDisplay {
  /** Raw provider id, e.g. "anthropic", "openai-codex". */
  provider: string;
  /** Brand / family label as shown in the model pickers, e.g. "Claude", "ChatGPT". */
  name: string;
  /** Company behind the brand, e.g. "Anthropic", "OpenAI". */
  vendor?: string;
  /** Product / subscription title as shown on the providers settings page,
   *  e.g. "Claude Code", "ChatGPT Subscription". */
  productTitle?: string;
  /** An account is named by `productTitle`: another provider has the same `name` (Ollama on the operator's computer). */
  accountsByTitle?: true;
}

const DISPLAY: Record<string, Omit<ProviderDisplay, "provider">> = {
  anthropic: { name: "Claude", vendor: "Anthropic", productTitle: "Claude Code" },
  "openai-codex": { name: "ChatGPT", vendor: "OpenAI", productTitle: "ChatGPT Subscription" },
  openai: { name: "ChatGPT", vendor: "OpenAI", productTitle: "OpenAI API" },
  google: { name: "Gemini", vendor: "Google", productTitle: "Google Gemini" },
  gemini: { name: "Gemini", vendor: "Google", productTitle: "Google Gemini" },
  "google-vertex": { name: "Gemini", vendor: "Google", productTitle: "Google Vertex" },
  "google-antigravity": { name: "Google Antigravity", vendor: "Google", productTitle: "Google Antigravity" },
  xai: { name: "Grok", vendor: "xAI", productTitle: "Grok (xAI)" },
  ollama: { name: "Ollama", vendor: "Ollama" },
  "cloud-ollama": { name: "Ollama", vendor: "Ollama", productTitle: "Ollama Cloud", accountsByTitle: true },
  openrouter: { name: "OpenRouter", vendor: "OpenRouter" },
  deepseek: { name: "DeepSeek", vendor: "DeepSeek" },
  groq: { name: "Groq", vendor: "Groq" },
  mistral: { name: "Mistral", vendor: "Mistral" },
  cohere: { name: "Cohere", vendor: "Cohere" },
  together: { name: "Together", vendor: "Together" },
  "amazon-bedrock": { name: "Amazon Bedrock", vendor: "Amazon Web Services" },
  cliproxy: { name: "CLIProxyAPI" },
  "player-one-provider": { name: "Player One", vendor: "Player One", productTitle: "Player One Provider" },
  // Dev fixture (only present when PLAYER_ONE_DEV_FAKE_PROVIDER=1).
  "player-one-dev-fake": { name: "Player One Development", vendor: "Player One" },
};

/** Prettify a raw provider id: "player-one-dev-fake" -> "Player One Dev Fake". Mirrors the
 *  UI's prettifyProviderId so unknown providers read the same on both sides. */
function prettifyProviderId(id: string): string {
  return (
    id
      .split(/[-_/]/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ") || id
  );
}

/** Resolve any provider id to its display names. Known providers use the
 *  curated brand/vendor/title; unknown ones get a prettified label so they are
 *  never shown as a raw slug. */
export function resolveProviderDisplay(provider: string): ProviderDisplay {
  const known = DISPLAY[provider];
  if (known) {
    return { provider, ...known };
  }
  return { provider, name: prettifyProviderId(provider) };
}
