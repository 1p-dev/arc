/**
 * Canon fact: what the web app's pages call each provider, the name an account with no name and no email falls back to
 * on the Accounts page. A sentence the runtime writes for one of those pages takes it from here, so its text and the
 * page around it agree. The UI's copy is `PROVIDER_NAMES` in ui/src/lib/provider-display.ts, pinned to this by
 * provider-page-name.ui-parity.test.ts. An operator notice has its own labels (`provider-account-subject.ts`).
 */
export const PROVIDER_PAGE_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  gemini: "Google Gemini",
  google: "Google",
  "google-vertex": "Google Vertex",
  "google-antigravity": "Google Antigravity",
  "google-gemini-cli": "Gemini CLI OAuth",
  mistral: "Mistral",
  cohere: "Cohere",
  together: "Together",
  deepseek: "DeepSeek",
  groq: "Groq",
  perplexity: "Perplexity",
  xai: "xAI",
  "cloud-ollama": "Ollama Cloud",
  fal: "fal (image generation)",
  typesafe: "TypeSafe",
  voyage: "Voyage AI (embedding models)",
  kimi: "Kimi Code",
  "kimi-code": "Kimi Code",
  "kimi-coding": "Kimi Code",
  moonshot: "Kimi API",
  "amazon-bedrock": "Amazon Bedrock",
  deepgram: "Deepgram",
  elevenlabs: "ElevenLabs",
  brave: "Brave Search",
  exa: "Exa",
  tavily: "Tavily",
  firecrawl: "Firecrawl",
  cliproxy: "CLIProxyAPI",
  "player-one-provider": "Player One Provider",
  "player-one-trial": "Player One AI",
};

/** The provider as the pages call it. One the table does not name is called by its id, as there. */
export function providerPageName(provider: string): string {
  return PROVIDER_PAGE_NAMES[provider] ?? provider;
}
