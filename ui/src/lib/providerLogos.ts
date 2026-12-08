/**
 * Each provider's brand logo, by provider id: the one map from a provider to
 * its mark. `ProviderLogo` draws from it, and the model families and the
 * connect cards name the same files.
 *
 * The files live in `ui/public`: the first few marks at the top level, the
 * rest under `/provider-logos/`. Every file is square (an SVG with a square
 * viewBox, or a square PNG), because each surface that shows a logo trims,
 * rounds and rings it itself. Two products of one maker share its mark.
 *
 * `backgroundClassName` is the plate behind a mark that cannot be seen on the
 * default white one, such as a white mark.
 *
 * `src/test/provider-logos.test.tsx` holds every curated provider, connect
 * card, model family and provider plugin to a file here that exists and is
 * square, so a provider added without a logo fails CI.
 */
export interface ProviderLogoAsset {
  src: string;
  backgroundClassName?: string;
}

const CLAUDE = { src: "/claude-logo.png" };
const CHATGPT = { src: "/chatgpt-logo.png" };
const GOOGLE = { src: "/google-logo.png" };
const OLLAMA = { src: "/ollama-logo.png" };
const GROK = { src: "/grok-logo.png", backgroundClassName: "bg-neutral-950" };
const ZAI = { src: "/zai-logo.svg" };
const PLAYER_ONE = { src: "/icon-192.png" };

/** A file under `/provider-logos/`. */
const file = (name: string): ProviderLogoAsset => ({ src: `/provider-logos/${name}` });

const KIMI = file("kimi.svg");
const XIAOMI = file("xiaomi.png");
const MODEL_STUDIO = file("modelstudio.svg");
const MINIMAX = file("minimax.svg");
const OPENCODE = file("opencode.svg");
const VOLCENGINE = file("volcengine.svg");
const QIANFAN = file("qianfan.svg");
const BYTEPLUS = file("byteplus.svg");

/**
 * Providers that show initials on purpose, each with the reason. The UI's logo
 * test and the platform's cross-check of the runtime's connect cards both read
 * this one list, so the two cannot disagree about which cards go without.
 */
export const PROVIDERS_WITHOUT_LOGO: Readonly<Record<string, string>> = {
  // AWS allows its Architecture Icons "to create architecture diagrams" and in
  // materials such as whitepapers and presentations, not in a product's
  // interface, and its trademark guidelines need written permission for any
  // other use of the AWS Marks.
  "amazon-bedrock": "AWS's terms do not cover its marks in a product interface",
  "copilot-proxy": "the operator's own local proxy, with no brand of its own",
  "player-one-dev-fake": "a development fixture",
};

export const PROVIDER_LOGOS: Record<string, ProviderLogoAsset> = {
  anthropic: CLAUDE,
  "anthropic-api": CLAUDE,
  "claude-code": CLAUDE,
  // Claude on Vertex AI shows Claude's mark, as Gemini on Vertex shows Google's.
  "anthropic-vertex": CLAUDE,
  codex: CHATGPT,
  openai: CHATGPT,
  "openai-api": CHATGPT,
  "openai-codex": CHATGPT,
  gemini: GOOGLE,
  google: GOOGLE,
  "google-api": GOOGLE,
  "google-vertex": GOOGLE,
  "google-gemini-cli": GOOGLE,
  "google-antigravity": GOOGLE,
  ollama: OLLAMA,
  "cloud-ollama": OLLAMA,
  xai: GROK,
  "xai-api": GROK,
  zai: ZAI,
  "z-ai": ZAI,
  fal: { src: "/fal-logo.svg" },
  kimi: KIMI,
  "kimi-code": KIMI,
  "kimi-coding": KIMI,
  moonshot: KIMI,
  typesafe: file("typesafe.png"),
  // CLIProxyAPI's mark (Router-For.ME org avatar), from its official desktop
  // client repo router-for-me/EasyCLIProxyAPI, path
  // src-tauri/icons/128x128@2x.png at commit
  // 015407c6f2853a0068ddb2a547ee945178050f6c (256x256 PNG, MIT licence).
  cliproxy: file("cliproxy.png"),
  // Player One Provider (including the 1p-provider / 1p-provider-openai
  // account ids) and Player One Voice: Player One's own approved mark.
  "player-one-provider": PLAYER_ONE,
  "player-one-trial": PLAYER_ONE,
  "1p-provider": PLAYER_ONE,
  "1p-provider-openai": PLAYER_ONE,
  "player-one-voice": PLAYER_ONE,
  venice: file("venice.svg"),
  perplexity: file("perplexity.svg"),
  xiaomi: XIAOMI,
  "xiaomi-token-plan": XIAOMI,
  together: file("together.svg"),
  chutes: file("chutes.svg"),
  mistral: file("mistral.svg"),
  deepseek: file("deepseek.svg"),
  modelstudio: MODEL_STUDIO,
  "modelstudio-api": MODEL_STUDIO,
  nvidia: file("nvidia.svg"),
  openrouter: file("openrouter.svg"),
  volcengine: VOLCENGINE,
  "volcengine-plan": VOLCENGINE,
  "vercel-ai-gateway": file("vercel-ai-gateway.svg"),
  minimax: MINIMAX,
  "minimax-portal": MINIMAX,
  qianfan: QIANFAN,
  "qianfan-token-plan": QIANFAN,
  opencode: OPENCODE,
  "opencode-go": OPENCODE,
  huggingface: file("huggingface.svg"),
  "github-copilot": file("github-copilot.svg"),
  "cloudflare-ai-gateway": file("cloudflare-ai-gateway.svg"),
  synthetic: file("synthetic.svg"),
  byteplus: BYTEPLUS,
  "byteplus-plan": BYTEPLUS,
  kilocode: file("kilocode.svg"),
  groq: file("groq.svg"),
  vllm: file("vllm.svg"),
  sglang: file("sglang.png"),
  // Voice and embedding providers: no chat rows, but they show on the Accounts page.
  deepgram: file("deepgram.svg"),
  elevenlabs: file("elevenlabs.svg"),
  voyage: file("voyage.svg"),
  // The web search providers. Brave, Exa, Firecrawl and Tavily are the marks of
  // @lobehub/icons-static-svg 1.102.0 (MIT, the colour files); DuckDuckGo's is
  // simple-icons 16.37.0 (CC0), filled with its brand orange #DE5833. The
  // brands' own trademarks are theirs. Perplexity's is above.
  brave: file("brave.svg"),
  exa: file("exa.svg"),
  tavily: file("tavily.svg"),
  firecrawl: file("firecrawl.svg"),
  duckduckgo: file("duckduckgo.svg"),
};

/**
 * The plate the chat model menu draws behind a family's logo, by family id.
 * The menu draws a logo bare on its rows, so a mark that vanishes there gets
 * one: a dark plate for a light-on-transparent mark (the Grok hex vanished on
 * idle light rows), a white plate for a dark mark, which vanishes on the dark
 * theme's rows. `src/test/provider-logos.test.tsx` lists the dark marks, so a
 * new one is a conscious choice.
 */
export const MENU_LOGO_PLATES: Record<string, string> = {
  xai: "bg-neutral-950",
  openai: "bg-white",
  "openai-codex": "bg-white",
  "github-copilot": "bg-white",
  opencode: "bg-white",
  "opencode-go": "bg-white",
  venice: "bg-white",
  perplexity: "bg-white",
  chutes: "bg-white",
  "vercel-ai-gateway": "bg-white",
  synthetic: "bg-white",
  sglang: "bg-white",
  deepgram: "bg-white",
  elevenlabs: "bg-white",
  voyage: "bg-white",
};
