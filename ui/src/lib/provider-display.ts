/**
 * What the pages call each provider ("Claude", "ChatGPT", "OpenAI"): the
 * provider's name an account falls back to under the one naming rule
 * (`accountDisplayName`, lib/accountName.ts), shared by the Accounts page, the
 * header's provider list and the Add an account dialog. A provider the table
 * does not name is called by its id. The runtime's copy, for the sentences it writes
 * for a page, is runtime/src/canon/provider-page-name.ts, pinned to this by a test there.
 */
export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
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
  "anthropic-vertex": "Claude on Vertex AI",
  // Google's own sign-in, held on a computer by its Antigravity app (plan A-1126-42).
  "google-antigravity": "Google Antigravity",
  // Retired Gemini CLI OAuth sign-in (D-1215): keep a plain label so leftover stored profiles never show a raw id.
  "google-gemini-cli": "Gemini CLI OAuth",
  mistral: "Mistral",
  cohere: "Cohere",
  together: "Together",
  deepseek: "DeepSeek",
  groq: "Groq",
  perplexity: "Perplexity",
  xai: "xAI",
  zai: "Z.AI",
  "z-ai": "Z.AI",
  ollama: "Ollama",
  "cloud-ollama": "Ollama Cloud",
  vllm: "vLLM",
  sglang: "SGLang",
  fal: "fal (image generation)",
  typesafe: "TypeSafe",
  voyage: "Voyage AI (embedding models)",
  kimi: "Kimi Code",
  "kimi-code": "Kimi Code",
  "kimi-coding": "Kimi Code",
  moonshot: "Kimi API",
  "xiaomi-token-plan": "Xiaomi MiMo Token Plan",
  xiaomi: "Xiaomi MiMo API",
  modelstudio: "Model Studio Coding Plan",
  "modelstudio-api": "Model Studio API",
  volcengine: "Volcengine",
  "volcengine-plan": "Volcengine Coding Plan",
  byteplus: "BytePlus",
  "byteplus-plan": "BytePlus Coding Plan",
  "minimax-portal": "MiniMax Token Plan",
  minimax: "MiniMax API",
  qianfan: "Qianfan",
  "qianfan-token-plan": "Qianfan Token Plan",
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode Zen",
  "github-copilot": "GitHub Copilot",
  "copilot-proxy": "Copilot Proxy",
  synthetic: "Synthetic",
  venice: "Venice",
  chutes: "Chutes",
  nvidia: "NVIDIA",
  huggingface: "Hugging Face",
  kilocode: "Kilo Gateway",
  "vercel-ai-gateway": "Vercel AI Gateway",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "amazon-bedrock": "Amazon Bedrock",
  bedrock: "Amazon Bedrock",
  "aws-bedrock": "Amazon Bedrock",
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
  "player-one-trial": "Player One AI",
  "player-one-voice": "Player One Voice",
};

export function providerDisplayName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}

const DATA_TERMS_COMPANIES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Anthropic", ["anthropic"]],
  ["OpenAI", ["openai-codex"]],
  ["Google", ["gemini", "google-vertex", "anthropic-vertex", "google-antigravity", "google-gemini-cli"]],
  ["Ollama", ["cloud-ollama"]],
  ["fal", ["fal"]],
  ["Voyage AI", ["voyage"]],
  ["Moonshot AI", ["kimi", "kimi-code", "kimi-coding", "moonshot"]],
  ["Xiaomi", ["xiaomi", "xiaomi-token-plan"]],
  ["Alibaba Cloud", ["modelstudio", "modelstudio-api"]],
  ["Volcengine", ["volcengine-plan"]],
  ["BytePlus", ["byteplus-plan"]],
  ["MiniMax", ["minimax", "minimax-portal"]],
  ["Baidu", ["qianfan", "qianfan-token-plan"]],
  ["OpenCode", ["opencode", "opencode-go"]],
  ["GitHub", ["github-copilot"]],
  ["Amazon Web Services", ["amazon-bedrock", "bedrock", "aws-bedrock"]],
  ["Brave", ["brave"]],
  ["Vercel", ["vercel-ai-gateway"]],
  ["Cloudflare", ["cloudflare-ai-gateway"]],
];
export function dataTermsCompany(providerId: string, fallback?: string): string {
  const id = providerId.trim().toLowerCase();
  if (id.startsWith("player-one-")) return fallback?.trim() || providerId;
  const company = DATA_TERMS_COMPANIES.find(([, ids]) => ids.includes(id))?.[0];
  return company ?? PROVIDER_NAMES[id] ?? (fallback?.trim() || providerId);
}

/**
 * The name of the provider a fallback landed on, when it is the same model on another provider's account (a plan's
 * Claude Sonnet 5.5 falling through to Player One Provider's), so "running on Claude Sonnet 5.5" does not read as
 * no change; undefined for a different model, or the same provider. Both are `provider/model`. The fallback carries
 * no account, so the account is named as the Accounts page names one with no name of its own: by its provider
 * (T-01ba3cb8b672).
 */
export function sameModelServedVia(selected: string, served: string): string | undefined {
  const cut = (ref: string) => {
    const slash = ref.indexOf("/");
    return slash > 0 ? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) } : undefined;
  };
  const from = cut(selected);
  const to = cut(served);
  if (!from || !to || from.model !== to.model || from.provider === to.provider) return undefined;
  return providerDisplayName(to.provider);
}
