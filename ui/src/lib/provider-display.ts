/**
 * What the pages call each provider ("Claude", "ChatGPT", "OpenAI"): the
 * provider's name an account falls back to under the one naming rule
 * (`accountDisplayName`, lib/accountName.ts), shared by the Accounts page, the
 * header's provider list and the Add an account dialog. A provider the table
 * does not name is called by its id.
 */
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  // Names only: whether an account is an API key or a subscription is its own
  // fact, shown beside the name by AccountKindLabel. "Claude Subscription"
  // named an Anthropic API-key account a subscription.
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  gemini: "Google Gemini",
  google: "Google",
  "google-vertex": "Google Vertex",
  // Google's own sign-in, held on a computer by its Antigravity app (plan A-1126-42).
  "google-antigravity": "Google Antigravity",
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
  // Transcription-only (no chat models): voice notes and audio files are transcribed on its connection.
  deepgram: "Deepgram",
  // Voice-only (no chat models): live calls, spoken replies and voice notes run on its connection.
  elevenlabs: "ElevenLabs",
  // Search-only (no chat models): web search runs on their connection.
  brave: "Brave Search",
  exa: "Exa",
  tavily: "Tavily",
  firecrawl: "Firecrawl",
  // Router providers.
  cliproxy: "CLIProxyAPI",
  "player-one-provider": "Player One Provider",
};

export function providerDisplayName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}
