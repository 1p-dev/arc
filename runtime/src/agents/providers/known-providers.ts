// KNOWN built-in providers -- THE ONE PLACE that maps a built-in provider id to
// its connection facts (type / api / base URL). It lets the UI
// key-entry path and the agent `providers` tool mint a first-class store
// connection from a KEY ALONE: the operator (or agent) supplies the api key and
// picks the provider; the base URL, api adapter and store type are filled from
// here, never hand-typed.
//
// `curated` is the load-bearing flag for HOW the model list is sourced:
//   - curated:true  -- the provider's models live in curated-models.ts and
//     dispatch via the per-run curated registration (register-curated-
//     providers.ts). It connects with discovery:FALSE: the curated catalogue
//     drives the picker, and a live /models scan would OVERRIDE that curated set
//     (registerDiscoveredProviders runs after registerCuratedProviders). So a
//     curated built-in shows its CURATED list, exactly like xai.
//   - curated:false -- an endpoint with no curated catalogue. It connects with
//     discovery:TRUE so its live /models populate the picker (all of them) --
//     the "regular OpenAI-compatible provider" path.
//
// This is the connection half of the model/provider centralisation: ONE source
// for models (curated-models.ts) and ONE registry for built-in connections
// (here). Do not scatter per-provider endpoint constants across the UI again.

import { bedrockRegionFromBaseUrl, isAwsRegionName } from "../amazon-bedrock-region.js";
import { COPILOT_DEFAULT_API_BASE_URL, COPILOT_TOKEN_PAGE_URL } from "./github-copilot-api.js";
import { getApprovedPlayerOneProxyOrigins, PLAYER_ONE_PROVIDER_BASE_URL } from "./player-one-proxy-hosts.js";

export interface KnownProvider {
  /** Canonical provider id (matches the dispatch + auth-profile provider id). */
  id: string;
  /** Human label for the UI card. */
  displayName: string;
  /** Providers-store `type` (free-form connection tag). */
  type: string;
  /**
   * The API a connection made from this entry is filled in with: the wire of
   * what has no catalogue row to name its own (a live-discovered model, the
   * connection probe). A catalogue row always keeps its own: a connection's
   * API replaces a row's only when it differs from this one, so a connection
   * holding this value made no choice (`row-wire.ts`, #164). Connections
   * already stored hold it, so it is never changed to follow the catalogue;
   * the rows carry the wire. Left out where the catalogue decides it (xAI,
   * #867): a connection made from this entry then stores none.
   */
  api?: string;
  /** Default connection base URL. */
  baseUrl: string;
  /**
   * The base URL for each wire API the provider serves on a path of its own,
   * keyed by the catalogue row's `api` (for example a gateway that serves
   * `openai-responses` rows and `anthropic-messages` rows at different paths).
   * A curated row whose `api` has no entry dispatches at `baseUrl`. Read by
   * the generic curated registration (resolveGenericCuratedProviders).
   */
  baseUrlByApi?: Readonly<Record<string, string>>;
  /**
   * APIs the provider's own service also serves at its own addresses, beyond `api` and the ones its catalogue rows
   * name, so a sign-in may be sent over them (`sign-in-destination.ts`). xAI: Chat Completions, which an operator may
   * pin a connection to (#867).
   */
  otherApis?: readonly string[];
  /** See the file header: true => curated list (discovery off); false => live /models. */
  curated: boolean;
  /**
   * True when this hosted provider has a fixed HTTPS origin: its credentials
   * (including API keys) may only ever be sent over HTTPS to approved
   * `officialProviderEndpoints(id)` URLs, never to an arbitrary proxy,
   * plaintext `http:`, embedded userinfo, or off-origin host.
   */
  fixedOrigin?: true;
  /**
   * Approved HTTPS origins (including the default `baseUrl` origin) when a
   * `fixedOrigin` provider is served across an allowlist of approved hosts
   * (built-in or operator-extended via host-only env). `officialProviderEndpoints(id)`
   * projects `baseUrl` and same-origin `baseUrlByApi` paths onto each origin in
   * this list.
   */
  approvedOrigins?: readonly string[];
  /** Env var(s) that also carry this provider's key (display/help only). */
  envVars?: readonly string[];
  /**
   * Set when this provider connects with an API key and has NO provider plugin
   * to say so. `providers.available` is built from plugin registrations, and the
   * agent `providers` tool refuses any id missing from it, so a runtime-native
   * provider (no extension, no chat models) would be connectable from the
   * Accounts page yet "unknown" to an agent. Declaring the auth kind here is
   * what lists it. A provider that has a plugin leaves this unset: the plugin's
   * own auth methods are the truth.
   */
  agentConnectableAuth?: "api_key";
  /**
   * True when this provider is a runtime-native built-in with NO provider
   * extension of its own (e.g. TypeSafe, Voyage, Brave, Exa, Tavily, Firecrawl,
   * Deepgram, Groq, ElevenLabs). Only `runtimeNative: true` entries remain
   * visible in `providers.available` via `knownProvidersWithoutPlugin`; every
   * plugin-owned provider disappears cleanly when its extension is unmounted.
   */
  runtimeNative?: true;
  /**
   * The provider's key is another service's general credential (a GitHub token for GitHub Copilot), so a Vault item
   * links to it only when it names this provider or was typed for the connection
   * (`vault/provider-credential-destination.ts`).
   */
  attributedKeysOnly?: true;
  /**
   * The generic connect card's copy. Set it and the Accounts page offers this
   * provider under "Add a provider" with an API-key form, built from these
   * fields and `displayName`; leave it out and no generic card is shown. A
   * provider with a hand-written card in the UI never sets it. Caveats about
   * terms or billing do not go here: they are the catalogue's `account` notes,
   * which the same card shows and which ship without a release.
   */
  card?: KnownProviderCard;
}

/** What the generic connect card shows for one provider (see `KnownProvider.card`). */
export interface KnownProviderCard {
  /** How the account connects. Only an API key for now: a sign-in flow needs a hand-written card. */
  auth: "api_key";
  /**
   * Optional display name for the Add an account chooser and connect header when the plugin's
   * short label (used on usage tiles) differs from the provider's full name.
   */
  title?: string;
  /** The one line under the name, e.g. "Pay as you go, billed by the provider". */
  description: string;
  /** The key field's placeholder, showing the key's format ("sk-..."). A hint only, never a validation pattern. */
  keyPlaceholder: string;
  /** Where the operator creates a key: the page, the link's text, and an optional hint read after the link. */
  keyHelp?: { url: string; linkText: string; hint?: string };
  /** The provider's own docs or pricing page, linked under the form. */
  docsUrl?: string;
  /**
   * A square logo file under ui/public/provider-logos/ (e.g. "example.svg"): the file the UI's
   * PROVIDER_LOGOS names for this provider, which the UI's provider-logos test holds it to. Left out,
   * the card shows the UI's own logo for the provider, or initials.
   */
  logo?: string;
  /**
   * Regional endpoints, for a provider whose keys are bound to a region or
   * whose data stays in the region it is sent to. The
   * card then asks which one, and the chosen `baseUrl` is what connects. One of
   * them is the entry's own `baseUrl`, which the card chooses by default.
   * Left out, the card asks nothing and the entry's `baseUrl` connects.
   * `keysUrl` is the page where a key for that region is made, where the
   * regions have separate consoles: the card's key link follows the choice.
   */
  endpoints?: ReadonlyArray<{ label: string; baseUrl: string; keysUrl?: string }>;
  /**
   * Free-text endpoint address field, for a provider whose plugin connects to
   * an operator-supplied server address (for example a self-hosted CLIProxyAPI
   * router). Only providers whose card declares this field accept a
   * caller-supplied `baseUrl` on `providers connect`.
   */
  baseUrlField?: { label?: string; placeholder: string; hint?: string };
  /**
   * Hide this card from the Add an account chooser while keeping its metadata
   * intact for reconnecting/editing existing accounts and agent tool connects.
   */
  hiddenFromAdd?: true;
}

export const KNOWN_PROVIDERS: Record<string, KnownProvider> = {
  anthropic: {
    id: "anthropic",
    displayName: "Anthropic",
    type: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    curated: true,
    envVars: ["ANTHROPIC_API_KEY"],
  },
  openai: {
    id: "openai",
    displayName: "OpenAI",
    type: "openai",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    curated: true,
    envVars: ["OPENAI_API_KEY"],
  },
  "openai-codex": {
    id: "openai-codex",
    displayName: "OpenAI Codex",
    type: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    curated: true,
  },
  // GitHub Copilot: a Copilot plan, connected on Accounts with a GitHub
  // fine-grained token that has the Copilot Requests permission (lane O,
  // 22 Nov 2026), kept in the Vault like any key and proved before it is
  // linked (connect-checks.ts). curated:true. The token is the bearer at the
  // host GitHub names for the account, found at each dispatch
  // (agents/providers/github-copilot-request.ts); this is an individual plan's
  // host, the one used until then. Its rows are served on three wires
  // (Anthropic Messages, Responses, Chat Completions), each row naming its
  // own, which it keeps whatever the connection stored (#164). The API is the
  // one connections have held since September, so a stored copy reads as the
  // default (lane O's live check, 22 Nov 2026, found GPT-4.1 sent to Responses
  // when the connection's API replaced every row's).
  "github-copilot": {
    id: "github-copilot",
    displayName: "GitHub Copilot",
    type: "github-copilot",
    api: "openai-responses",
    baseUrl: COPILOT_DEFAULT_API_BASE_URL,
    curated: true,
    envVars: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
    // A GitHub token is GitHub's general credential: one stored for git or an MCP server never becomes a Copilot
    // account (security review of lane O, finding 4).
    attributedKeysOnly: true,
    card: {
      auth: "api_key",
      description: "Subscription, uses your Copilot plan's allowance",
      keyPlaceholder: "github_pat_...",
      keyHelp: {
        url: COPILOT_TOKEN_PAGE_URL,
        linkText: "Create a fine-grained GitHub token",
        hint: "on your personal account, with the Copilot Requests permission (Account permissions). Classic tokens (ghp_...) will not work.",
      },
      docsUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli",
      logo: "github-copilot.svg",
    },
  },
  google: {
    id: "google",
    displayName: "Google Gemini",
    type: "google",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    curated: true,
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
  xai: {
    id: "xai",
    displayName: "xAI (Grok)",
    type: "xai",
    baseUrl: "https://api.x.ai/v1",
    // Its rows are on Responses; api.x.ai serves Chat Completions too, the API an operator may pin (#867).
    otherApis: ["openai-completions"],
    curated: true,
    envVars: ["XAI_API_KEY"],
  },
  "cloud-ollama": {
    id: "cloud-ollama",
    displayName: "Ollama Cloud",
    type: "cloud-ollama",
    api: "ollama",
    baseUrl: "https://ollama.com",
    curated: true,
  },
  zai: {
    id: "zai",
    displayName: "Z.AI",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.z.ai/api/paas/v4",
    curated: true,
    envVars: ["ZAI_API_KEY", "Z_AI_API_KEY"],
  },
  moonshot: {
    id: "moonshot",
    displayName: "Kimi API",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.moonshot.ai/v1",
    curated: true,
    envVars: ["MOONSHOT_API_KEY"],
  },
  // Kimi Code subscription -- Anthropic-Messages endpoint (an OpenAI-compatible
  // /coding/v1 twin exists upstream, but the bundled kimi-coding extension and
  // the curated rows dispatch via anthropic-messages). curated:true keeps
  // discovery off: the coding endpoint enforces a coding-agent client
  // whitelist, so a /models scan is neither needed nor reliable.
  // Kimi Code runs two separate services, with separate accounts and consoles:
  // Overseas (kimi.ai) and China (kimi.com). A key works only on its own
  // region's host (Moonshot's own client keeps a login per region:
  // github.com/MoonshotAI/kimi-code packages/oauth/src/region.ts). A new
  // connection defaults to Overseas (operator ruling, 2026-09-25); a stored
  // connection keeps the host it was made with, and a key with no stored
  // connection (an env var) stays on China, the kimi-coding plugin's default.
  // The card is hand-written in the UI; this entry gives it the regions.
  kimi: {
    id: "kimi",
    displayName: "Kimi Code",
    type: "anthropic_compat",
    api: "anthropic-messages",
    baseUrl: "https://api.kimi.ai/coding/",
    curated: true,
    envVars: ["KIMI_API_KEY", "KIMICODE_API_KEY"],
    card: {
      auth: "api_key",
      description: "Subscription, using your Kimi membership allowance",
      keyPlaceholder: "Kimi Code API key",
      keyHelp: {
        url: "https://www.kimi.ai/code/console",
        linkText: "Create a Kimi Code API key",
        hint: "in the Kimi Code console for your region. Kimi API keys and credit are separate and will not work here.",
      },
      endpoints: [
        { label: "Overseas", baseUrl: "https://api.kimi.ai/coding/", keysUrl: "https://www.kimi.ai/code/console" },
        { label: "China", baseUrl: "https://api.kimi.com/coding/", keysUrl: "https://www.kimi.com/code/console" },
      ],
      logo: "kimi.svg",
    },
  },
  // Xiaomi MiMo, pay as you go: an `sk-` key billed per token. The Token Plan
  // below is a separate product with its own key, so it is its own provider.
  xiaomi: {
    id: "xiaomi",
    displayName: "Xiaomi MiMo API",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.xiaomimimo.com/v1",
    curated: true,
    envVars: ["XIAOMI_API_KEY"],
    // Key help: https://mimo.mi.com/docs/en-US/quick-start/summary/first-api-call ("Go to API Keys to create an API Key").
    card: {
      auth: "api_key",
      description: "Pay as you go, billed per token by the Xiaomi MiMo Open Platform",
      keyPlaceholder: "sk-...",
      keyHelp: {
        url: "https://platform.xiaomimimo.com/#/console/api-keys",
        linkText: "Create a MiMo API key",
        hint: "Token Plan keys (tp-...) are separate and will not work here.",
      },
      docsUrl: "https://mimo.mi.com/docs/en-US/quick-start/summary/first-api-call",
      logo: "xiaomi.png",
    },
  },
  // Xiaomi MiMo Token Plan: a `tp-` (or team `ttp-`) key, billed from the
  // plan's monthly Credits. Each key belongs to one regional host (cn, sgp or
  // ams, shown on the operator's Token Plan page); Singapore is the default.
  "xiaomi-token-plan": {
    id: "xiaomi-token-plan",
    displayName: "Xiaomi MiMo Token Plan",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
    curated: true,
    envVars: ["XIAOMI_TOKEN_PLAN_API_KEY"],
    // Hosts and key format: https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/quick-access.
    card: {
      auth: "api_key",
      description: "Subscription, uses your MiMo Token Plan credits",
      keyPlaceholder: "tp-...",
      keyHelp: {
        url: "https://platform.xiaomimimo.com/#/console/plan-manage",
        linkText: "Open your Token Plan",
        hint: "Use the Token Plan key and the region shown there. Pay-as-you-go keys (sk-...) will not work here.",
      },
      docsUrl: "https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/quick-access",
      logo: "xiaomi.png",
      endpoints: [
        { label: "Singapore", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" },
        { label: "China", baseUrl: "https://token-plan-cn.xiaomimimo.com/v1" },
        { label: "Europe (Amsterdam)", baseUrl: "https://token-plan-ams.xiaomimimo.com/v1" },
      ],
    },
  },
  // MiniMax, pay as you go on the global platform: a pay-as-you-go API key on
  // the recommended Anthropic-compatible endpoint, billed per token. The Token
  // Plan below takes a different key ("cannot" be used here). The China
  // platform prices in CNY, so it waits for the catalogue's currency field.
  // Key help: https://platform.minimax.io/docs/api-reference/text-chat-anthropic
  // ("View it in Account Management > API Keys").
  minimax: {
    id: "minimax",
    displayName: "MiniMax API",
    type: "anthropic_compat",
    api: "anthropic-messages",
    baseUrl: "https://api.minimax.io/anthropic",
    curated: true,
    envVars: ["MINIMAX_API_KEY"],
    card: {
      auth: "api_key",
      description: "Pay as you go, billed per token by MiniMax",
      keyPlaceholder: "MiniMax API key",
      keyHelp: {
        url: "https://platform.minimax.io/user-center/basic-information/interface-key",
        linkText: "Open your MiniMax API keys",
        hint: "Token Plan Subscription Keys (sk-cp-...) will not work here. A Token Plan key connected here before should be reconnected under MiniMax Token Plan.",
      },
      docsUrl: "https://platform.minimax.io/docs/guides/pricing-paygo",
      logo: "minimax.svg",
    },
  },
  // MiniMax Token Plan: a Subscription Key (`sk-cp-`) on the same hosts,
  // billed from the plan and, past its quota, from purchased Credits (the
  // catalogue's billing note). MiniMax's browser sign-in reaches the same
  // provider through the plugin's own flow. Key help:
  // https://platform.minimax.io/docs/token-plan/quickstart ("Visit Billing >
  // Token Plan to view your Subscription Key"); hosts:
  // https://platform.minimax.io/docs/token-plan/claude-code.
  "minimax-portal": {
    id: "minimax-portal",
    displayName: "MiniMax Token Plan",
    type: "anthropic_compat",
    api: "anthropic-messages",
    baseUrl: "https://api.minimax.io/anthropic",
    curated: true,
    envVars: ["MINIMAX_CODE_PLAN_KEY"],
    card: {
      auth: "api_key",
      description: "Subscription, uses your MiniMax Token Plan quota",
      keyPlaceholder: "sk-cp-...",
      keyHelp: {
        url: "https://platform.minimax.io/user-center/payment/token-plan",
        linkText: "Open your Token Plan",
        hint: "Use the Subscription Key shown there. Pay-as-you-go API keys will not work here.",
      },
      docsUrl: "https://platform.minimax.io/docs/guides/pricing-token-plan",
      logo: "minimax.svg",
      endpoints: [
        { label: "Global", baseUrl: "https://api.minimax.io/anthropic" },
        { label: "China", baseUrl: "https://api.minimax.cn/anthropic" },
      ],
    },
  },
  // Baidu Qianfan Token Plan Personal: the plan's dedicated key on its own
  // endpoint, billed from the plan's quota. Its terms and billing notes are the
  // catalogue's. Per-token Qianfan (`qianfan`) has no rows until the catalogue
  // carries CNY prices, so it has no card. Key, endpoint and terms:
  // https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6 ("您可以在 我的订阅 模块获取专属API-KEY").
  "qianfan-token-plan": {
    id: "qianfan-token-plan",
    displayName: "Qianfan Token Plan",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://qianfan.baidubce.com/v2/tokenplan/personal",
    curated: true,
    envVars: ["QIANFAN_TOKEN_PLAN_API_KEY"],
    card: {
      auth: "api_key",
      description: "Subscription, uses your Qianfan Token Plan quota",
      keyPlaceholder: "Token Plan API key",
      keyHelp: {
        url: "https://cloud.baidu.com/product/codingplan.html",
        linkText: "Open Qianfan's Token Plan",
        hint: "Use the plan's dedicated key, shown under My subscription (我的订阅). An ordinary Qianfan key will not work here.",
      },
      docsUrl: "https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6",
      logo: "qianfan.svg",
    },
  },
  // Mistral (La Plateforme), per-token. curated:true: its models are the
  // catalogue's mistral rows (catalog/models/mistral.jsonc), registered by the
  // generic curated gate, so no /models scan runs.
  mistral: {
    id: "mistral",
    displayName: "Mistral",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.mistral.ai/v1",
    curated: true,
    envVars: ["MISTRAL_API_KEY"],
    // Keys are made in Mistral Studio (console.mistral.ai), under API Keys
    // (https://docs.mistral.ai/getting-started/quickstarts/studio/activate-and-generate-api-key).
    card: {
      auth: "api_key",
      description: "Pay as you go, billed by Mistral",
      keyPlaceholder: "Mistral API key",
      keyHelp: {
        url: "https://console.mistral.ai",
        linkText: "Open Mistral Studio",
        hint: "Go to API Keys in the left sidebar, then Create new key.",
      },
      docsUrl: "https://mistral.ai/pricing/api/",
      logo: "mistral.svg",
    },
  },
  // DeepSeek, per-token. curated:true: its models are the catalogue's deepseek
  // rows (catalog/models/deepseek.jsonc), registered by the generic curated
  // gate. Keys are made on the DeepSeek Platform
  // (https://api-docs.deepseek.com/, "apply for an API key").
  deepseek: {
    id: "deepseek",
    displayName: "DeepSeek",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    curated: true,
    envVars: ["DEEPSEEK_API_KEY"],
    card: {
      auth: "api_key",
      description: "Pay as you go, billed by DeepSeek",
      keyPlaceholder: "sk-...",
      keyHelp: { url: "https://platform.deepseek.com/api_keys", linkText: "Create a DeepSeek API key" },
      docsUrl: "https://api-docs.deepseek.com/quick_start/pricing",
      logo: "deepseek.svg",
    },
  },
  // Alibaba Cloud Model Studio Coding Plan: an `sk-sp-` key on the plan's own
  // endpoints (international or China), billed from the plan. It keeps the
  // `modelstudio` id it always had. Its terms note is the catalogue's.
  // Key and endpoints: https://www.alibabacloud.com/help/en/model-studio/coding-plan.
  modelstudio: {
    id: "modelstudio",
    displayName: "Alibaba Model Studio Coding Plan",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
    curated: true,
    envVars: ["MODELSTUDIO_API_KEY"],
    card: {
      auth: "api_key",
      description: "Subscription, uses your Coding Plan request quota",
      keyPlaceholder: "sk-sp-...",
      keyHelp: {
        url: "https://modelstudio.console.aliyuncs.com/ap-southeast-1/subscription/coding-plan",
        linkText: "Get your Coding Plan key",
        hint: "Use the Coding Plan key (sk-sp-...). Pay-as-you-go Model Studio keys will not work here.",
      },
      docsUrl: "https://www.alibabacloud.com/help/en/model-studio/coding-plan",
      logo: "modelstudio.svg",
      endpoints: [
        { label: "International", baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1" },
        { label: "China", baseUrl: "https://coding.dashscope.aliyuncs.com/v1" },
      ],
    },
  },
  // Alibaba Cloud Model Studio, pay as you go, International (Singapore): a
  // general Model Studio key, billed per token at the Singapore list price.
  // Key help: https://www.alibabacloud.com/help/en/model-studio/get-api-key.
  "modelstudio-api": {
    id: "modelstudio-api",
    displayName: "Alibaba Model Studio API",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    curated: true,
    envVars: ["DASHSCOPE_API_KEY"],
    card: {
      auth: "api_key",
      description: "Pay as you go, billed per token by Alibaba Cloud (Singapore)",
      keyPlaceholder: "sk-...",
      keyHelp: {
        url: "https://modelstudio.console.alibabacloud.com/ap-southeast-1/settings/api-key",
        linkText: "Create a Model Studio API key",
        hint: "choose the Singapore region. A pay-as-you-go key connected before this provider existed should be reconnected here. Coding Plan keys (sk-sp-...) will not work here.",
      },
      docsUrl: "https://www.alibabacloud.com/help/en/model-studio/model-pricing",
      logo: "modelstudio.svg",
    },
  },
  // Volcengine Ark Coding Plan: the account's ordinary Ark API key on the plan's
  // own endpoint, billed from the plan's quota. Its terms note is the
  // catalogue's. Per-token Ark (`volcengine`) has no rows until the catalogue
  // carries CNY prices, so it has no card.
  // Endpoint and key: https://www.volcengine.com/docs/82379/1928261.
  "volcengine-plan": {
    id: "volcengine-plan",
    displayName: "Volcengine Coding Plan",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
    curated: true,
    envVars: ["VOLCANO_ENGINE_API_KEY"],
    card: {
      auth: "api_key",
      description: "Subscription, uses your Ark Coding Plan quota",
      keyPlaceholder: "Ark API key",
      keyHelp: {
        url: "https://ark.volcengine.com/region:cn-beijing/apikey",
        linkText: "Get your Ark API key",
        hint: "Use the Ark API key of the account that holds the Coding Plan.",
      },
      docsUrl: "https://www.volcengine.com/docs/82379/1925114",
      logo: "volcengine.svg",
    },
  },
  // NVIDIA (build.nvidia.com), a free trial API. curated:true: its models are
  // the catalogue's nvidia rows (catalog/models/nvidia.jsonc), registered by the
  // generic curated gate; the trial caveat is the catalogue's billingNote. A key
  // comes from any model page's Get API Key button
  // (https://docs.api.nvidia.com/nim/docs/api-quickstart).
  nvidia: {
    id: "nvidia",
    displayName: "NVIDIA",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    curated: true,
    envVars: ["NVIDIA_API_KEY"],
    card: {
      auth: "api_key",
      description: "Hosted open models on NVIDIA's API",
      keyPlaceholder: "nvapi-...",
      keyHelp: {
        url: "https://build.nvidia.com",
        linkText: "Get an NVIDIA API key",
        hint: "Open any model page and click Get API Key.",
      },
      docsUrl: "https://docs.api.nvidia.com/",
      logo: "nvidia.svg",
    },
  },
  // OpenRouter: a router over many model providers. Its models are the curated
  // catalogue's openrouter rows (curated:true keeps the live /models scan off,
  // including for a connection stored while it was discovered). The UI has its
  // own hand-written card for it, so this entry carries none.
  openrouter: {
    id: "openrouter",
    displayName: "OpenRouter",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    curated: true,
    envVars: ["OPENROUTER_API_KEY"],
  },
  // Vercel AI Gateway: one key for many model makers, billed per token from AI
  // Gateway Credits at each provider's list price
  // (https://vercel.com/docs/ai-gateway/pricing). curated:true: its models are
  // the catalogue's vercel-ai-gateway rows, registered by the generic curated
  // gate. It serves one catalogue over several APIs
  // (https://vercel.com/docs/ai-gateway/sdks-and-apis): the Claude rows speak
  // the Anthropic Messages API at the root, and every other row Chat
  // Completions under /v1. Key help:
  // https://vercel.com/docs/ai-gateway/authentication-and-byok ("Go to the AI
  // Gateway API Keys page ... Click Create key").
  "vercel-ai-gateway": {
    id: "vercel-ai-gateway",
    displayName: "Vercel AI Gateway",
    type: "anthropic_compat",
    api: "anthropic-messages",
    baseUrl: "https://ai-gateway.vercel.sh",
    baseUrlByApi: { "openai-completions": "https://ai-gateway.vercel.sh/v1" },
    curated: true,
    envVars: ["AI_GATEWAY_API_KEY"],
    card: {
      auth: "api_key",
      description: "Pay as you go, billed per token by Vercel at each provider's list price",
      keyPlaceholder: "AI Gateway API key",
      keyHelp: {
        url: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
        linkText: "Create an AI Gateway API key",
        hint: "Click Create key. Usage is deducted from your team's AI Gateway Credits.",
      },
      docsUrl: "https://vercel.com/docs/ai-gateway/pricing",
      logo: "vercel-ai-gateway.svg",
    },
  },
  // OpenCode Zen: per token from a prepaid Zen balance, at the makers' list
  // prices (https://opencode.ai/docs/zen/). curated:true: its models are the
  // catalogue's opencode rows, registered by the generic curated gate. Each
  // model speaks its maker's API: Chat Completions, Responses and Gemini under
  // /zen/v1, Messages at /zen/v1/messages, so the Messages rows dispatch at
  // /zen. One OpenCode key serves Zen and Go.
  opencode: {
    id: "opencode",
    displayName: "OpenCode Zen",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://opencode.ai/zen/v1",
    baseUrlByApi: { "anthropic-messages": "https://opencode.ai/zen" },
    curated: true,
    envVars: ["OPENCODE_API_KEY", "OPENCODE_ZEN_API_KEY"],
    card: {
      auth: "api_key",
      description: "Pay as you go, billed per token from your OpenCode Zen balance",
      keyPlaceholder: "OpenCode API key",
      keyHelp: {
        url: "https://opencode.ai/auth",
        linkText: "Get an OpenCode API key",
        hint: "The same key serves OpenCode Go.",
      },
      docsUrl: "https://opencode.ai/docs/zen/",
      logo: "opencode.svg",
    },
  },
  // OpenCode Go: a monthly subscription (https://opencode.ai/docs/go/), so its
  // rows cost 0 and the catalogue's account notes carry the plan's terms and
  // limits. curated:true, registered by the generic curated gate. Chat
  // Completions and Responses under /zen/go/v1, Messages at
  // /zen/go/v1/messages.
  "opencode-go": {
    id: "opencode-go",
    displayName: "OpenCode Go",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://opencode.ai/zen/go/v1",
    baseUrlByApi: { "anthropic-messages": "https://opencode.ai/zen/go" },
    curated: true,
    envVars: ["OPENCODE_API_KEY", "OPENCODE_ZEN_API_KEY"],
    card: {
      auth: "api_key",
      description: "Subscription, uses your OpenCode Go plan's limits",
      keyPlaceholder: "OpenCode API key",
      keyHelp: {
        url: "https://opencode.ai/auth",
        linkText: "Get your OpenCode API key",
        hint: "Subscribe to Go first. One OpenCode key serves Zen and Go, but Go's models answer only with a Go subscription.",
      },
      docsUrl: "https://opencode.ai/docs/go/",
      logo: "opencode.svg",
    },
  },
  // Hugging Face Inference Providers: an OpenAI-compatible router over many
  // inference providers, billed per token on the Hugging Face account at each
  // provider's own rate ("the same rates as the provider, with no additional
  // fees": https://huggingface.co/docs/inference-providers/pricing).
  // curated:true: its models are the catalogue's huggingface rows, each pinned
  // to one provider, registered by the generic curated gate. The token needs
  // the "Make calls to Inference Providers" permission
  // (https://huggingface.co/docs/inference-providers/index, Authentication).
  huggingface: {
    id: "huggingface",
    displayName: "Hugging Face",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://router.huggingface.co/v1",
    curated: true,
    envVars: ["HUGGINGFACE_HUB_TOKEN", "HF_TOKEN"],
    card: {
      auth: "api_key",
      description: "Pay as you go, billed per token by Hugging Face at each provider's rate",
      keyPlaceholder: "Hugging Face access token",
      keyHelp: {
        url: "https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained",
        linkText: "Create a Hugging Face access token",
        hint: "A fine-grained token with Make calls to Inference Providers.",
      },
      docsUrl: "https://huggingface.co/docs/inference-providers/pricing",
      logo: "huggingface.svg",
    },
  },
  // fal -- IMAGE GENERATION only (FLUX). fal has no chat models, so it connects
  // via the centralised store path purely to (a) store a `fal:default`
  // auth-profile -- which is what lights fal up in the Admin → Image Models
  // selector (hasAuthForProvider("fal")) -- and (b) appear in the Providers
  // list. curated:true forces discovery:FALSE so connect never runs a /models
  // scan (fal is not OpenAI-compatible). baseUrl MUST equal the image adapter's
  // default host: image generation calls the connection's endpoint (the store
  // row the connect path fills from here, else this entry; provider access
  // seam), so a wrong host would silently redirect it. `type`/`api` are inert -- dispatch is via the
  // bundled image-generation adapter, and fal's one catalogue row is
  // chat:"unsupported", so nothing dispatches chat through this connection.
  fal: {
    id: "fal",
    displayName: "fal",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://fal.run",
    curated: true,
    envVars: ["FAL_KEY"],
  },
  // TypeSafe -- JUDGMENT models only (Jev). Like fal it has no chat models, so
  // it connects as a curated built-in (discovery off: its GET /v1/models lists
  // moving aliases only, never the pinned version the catalogue names) and
  // never appears in the chat model picker. `type`/`api` follow fal's
  // convention for a non-chat provider: they are the store's connection tags,
  // and nothing chat-dispatches a row that carries no `api` of its own. The
  // judge service's TypeSafe adapter owns the real wire format. No `envVars`:
  // the key arrives through the vault (Accounts page or the `providers` tool),
  // and naming an env var the runtime does not resolve would be a false hint.
  typesafe: {
    id: "typesafe",
    displayName: "TypeSafe",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.typesafe.ai/v1",
    curated: true,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
  },
  // Voyage AI -- EMBEDDING models only (catalog/models/voyage.jsonc, its
  // `embedding` block). Like TypeSafe it has no chat models and no plugin, so
  // `agentConnectableAuth` lists it for an agent's `providers` tool, and the
  // card lists it on the Accounts page. curated:true keeps discovery off (its
  // GET /v1/models answers 404). `type`/`api` are the store's connection tags
  // only: memory search's Voyage adapter owns the wire format and reaches the
  // key through the provider access seam (provider-access.ts).
  voyage: {
    id: "voyage",
    displayName: "Voyage AI",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.voyageai.com/v1",
    curated: true,
    envVars: ["VOYAGE_API_KEY"],
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "Embedding models that turn text into vectors for searching by meaning, billed per token",
      keyPlaceholder: "pa-...",
      keyHelp: {
        url: "https://dashboard.voyageai.com/organization/api-keys",
        linkText: "Create a Voyage API key",
      },
      docsUrl: "https://docs.voyageai.com/docs/embeddings",
      logo: "voyage.svg",
    },
  },
  // The search providers: each a web search API that runs no chat model, with
  // no chat rows (their catalogue files hold a `search` block only), so no
  // plugin connects them and `agentConnectableAuth` lists them for an agent's
  // `providers` tool, as for Voyage. Web search (and Tavily's and Firecrawl's
  // own tools, and web fetch's Firecrawl step) runs on the connection's key and
  // endpoint through the provider access seam (plan one-provider-connection,
  // phase 4). No `envVars`: a key in the environment is never used to call a
  // provider. Each card names its logo (PROVIDER_LOGOS in the UI).
  brave: {
    id: "brave",
    displayName: "Brave Search",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.search.brave.com/res/v1",
    curated: true,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "Web search from Brave's own index, billed per request",
      keyPlaceholder: "BSA...",
      keyHelp: {
        url: "https://api-dashboard.search.brave.com/app/keys",
        linkText: "Create a Brave Search API key",
      },
      docsUrl: "https://brave.com/search/api/",
      logo: "brave.svg",
    },
  },
  exa: {
    id: "exa",
    displayName: "Exa",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.exa.ai",
    curated: true,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "Neural web search with page contents, billed per request",
      keyPlaceholder: "Exa API key",
      keyHelp: {
        url: "https://dashboard.exa.ai/api-keys",
        linkText: "Create an Exa API key",
      },
      docsUrl: "https://exa.ai/pricing",
      logo: "exa.svg",
    },
  },
  tavily: {
    id: "tavily",
    displayName: "Tavily",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.tavily.com",
    curated: true,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "Web search and page extraction for agents, billed in credits",
      keyPlaceholder: "tvly-...",
      keyHelp: {
        url: "https://app.tavily.com/home",
        linkText: "Create a Tavily API key",
      },
      docsUrl: "https://docs.tavily.com/documentation/api-credits",
      logo: "tavily.svg",
    },
  },
  firecrawl: {
    id: "firecrawl",
    displayName: "Firecrawl",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.firecrawl.dev",
    curated: true,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "Web search, scraping and page fetching, billed in credits",
      keyPlaceholder: "fc-...",
      keyHelp: {
        url: "https://www.firecrawl.dev/app/api-keys",
        linkText: "Create a Firecrawl API key",
      },
      docsUrl: "https://www.firecrawl.dev/pricing",
      logo: "firecrawl.svg",
    },
  },
  // The transcription providers: speech to text for voice notes and audio
  // files, with no chat rows (their catalogue files hold a `transcription`
  // block only), so `agentConnectableAuth` lists them for an agent's
  // `providers` tool, as for Voyage. Media understanding transcribes on the
  // connection's key and endpoint through the provider access seam (plan
  // one-provider-connection, phase 5). Deepgram is curated:true (discovery
  // off), since it serves no chat model. Groq is curated:false: its chat models
  // are not curated and come from its live /models, as they did when Groq was
  // connected as an OpenAI-compatible endpoint, so connecting it once serves
  // chat and transcription alike. No `envVars`: a key in the
  // environment is never used to call a provider, and GROQ_API_KEY is the
  // platform's own key for Player One Voice (vault/platform-credential-env.ts),
  // never an operator's Groq account. The key links are the catalogue files'
  // `links.keys`.
  //
  // Deepgram's card asks for the region its audio is processed in: the global
  // endpoint (the default) or one of its regional ones, which keep the audio in
  // that region and take the same keys from the same console
  // (https://developers.deepgram.com/reference/regional-endpoints, read
  // 2026-11-13: "replace api.deepgram.com with the regional hostname. No new
  // credentials are needed"; each host answered `/v1/models` that day). The
  // chosen endpoint is the connection's, so voice-note transcription goes there
  // (media-understanding/provider-connection.ts). The transcriber treats these
  // hosts as Deepgram's own (extensions/deepgram/audio.ts
  // `DEEPGRAM_AUDIO_BASE_URLS`, pinned to this list by known-providers.test.ts).
  deepgram: {
    id: "deepgram",
    displayName: "Deepgram",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.deepgram.com/v1",
    curated: true,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "Speech to text for voice notes and audio files, billed per minute of audio",
      keyPlaceholder: "Deepgram API key",
      keyHelp: {
        url: "https://console.deepgram.com/signup?jump=keys",
        linkText: "Create a Deepgram API key",
      },
      docsUrl: "https://developers.deepgram.com/docs/models-languages-overview",
      logo: "deepgram.svg",
      endpoints: [
        { label: "Global", baseUrl: "https://api.deepgram.com/v1" },
        { label: "EU", baseUrl: "https://api.eu.deepgram.com/v1" },
        { label: "Australia", baseUrl: "https://api.au.deepgram.com/v1" },
        { label: "India", baseUrl: "https://api.in.deepgram.com/v1" },
      ],
    },
  },
  groq: {
    id: "groq",
    displayName: "Groq",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.groq.com/openai/v1",
    curated: false,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "Fast open models for chat, and Whisper speech to text for voice notes, billed per use",
      keyPlaceholder: "gsk_...",
      keyHelp: {
        url: "https://console.groq.com/keys",
        linkText: "Create a Groq API key",
      },
      docsUrl: "https://console.groq.com/docs/models",
      logo: "groq.svg",
    },
  },
  // ElevenLabs: speech, live-call listening and transcription, with no chat
  // rows (its catalogue file holds `speech`, `transcription` and their
  // live-call rows only). Its plugin registers a speech provider and no auth
  // method, so `agentConnectableAuth` lists it for an agent's `providers` tool,
  // as for Voyage. Live calls, audio_say, spoken replies and voice-note
  // transcription run on the connection's key and endpoint through the
  // provider access seam (plan one-provider-connection, phase 6), which
  // replaced the voice key store. The endpoint is a host root: every
  // ElevenLabs path names its own version (`/v1/...`). No `envVars`: a key in
  // the environment is never used to call a provider. The key link is the
  // catalogue file's `links.keys`.
  elevenlabs: {
    id: "elevenlabs",
    displayName: "ElevenLabs",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.elevenlabs.io",
    curated: true,
    agentConnectableAuth: "api_key",
    runtimeNative: true,
    card: {
      auth: "api_key",
      description:
        "Voices for live calls and spoken replies, and speech to text, billed per character and per hour of audio",
      keyPlaceholder: "sk_...",
      keyHelp: {
        url: "https://elevenlabs.io/app/developers/api-keys",
        linkText: "Create an ElevenLabs API key",
      },
      docsUrl: "https://elevenlabs.io/docs/overview/models",
      logo: "elevenlabs.svg",
    },
  },
  // Venice: an OpenAI-compatible aggregator. Its models are the curated
  // catalogue's venice rows (curated:true keeps the live /models scan off).
  // Key help: https://docs.venice.ai/overview/guides/generating-api-key.
  venice: {
    id: "venice",
    displayName: "Venice",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.venice.ai/api/v1",
    curated: true,
    envVars: ["VENICE_API_KEY"],
    card: {
      auth: "api_key",
      description: "Private and anonymized models, billed per token",
      keyPlaceholder: "Venice API key",
      keyHelp: {
        url: "https://venice.ai/settings/api",
        linkText: "Create a Venice API key",
        hint: "choose the Inference Only type, and copy the key at once: Venice shows it only once.",
      },
      docsUrl: "https://docs.venice.ai",
      logo: "venice.svg",
    },
  },
  // Together AI: an OpenAI-compatible host for open-weight models. Its models
  // are the curated catalogue's together rows (curated:true keeps the live
  // /models scan off). Key help: https://docs.together.ai/docs/quickstart.
  together: {
    id: "together",
    displayName: "Together AI",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.together.xyz/v1",
    curated: true,
    envVars: ["TOGETHER_API_KEY"],
    card: {
      auth: "api_key",
      description: "Open-weight models, billed per token",
      keyPlaceholder: "Together API key",
      keyHelp: {
        url: "https://api.together.ai/settings/projects/~current/api-keys",
        linkText: "Create a Together API key",
        hint: "keys belong to a project; create one on your project's API keys page.",
      },
      docsUrl: "https://docs.together.ai/docs/serverless-models",
      logo: "together.svg",
    },
  },
  // Chutes: an OpenAI-compatible host for open-weight models run in trusted
  // execution environments. Its models are the curated catalogue's chutes
  // rows (curated:true keeps the live /models scan off). Keys carry the prefix
  // cpk_ (https://chutes.ai/llms.txt); the plugin also offers an OAuth sign-in.
  chutes: {
    id: "chutes",
    displayName: "Chutes",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://llm.chutes.ai/v1",
    curated: true,
    envVars: ["CHUTES_API_KEY", "CHUTES_OAUTH_TOKEN"],
    card: {
      auth: "api_key",
      description: "Open-weight models in confidential enclaves, billed per token",
      keyPlaceholder: "cpk_...",
      keyHelp: {
        url: "https://chutes.ai/app",
        linkText: "Open the Chutes app",
        hint: "sign in and create an API key there; it starts with cpk_.",
      },
      docsUrl: "https://chutes.ai/pricing",
      logo: "chutes.svg",
    },
  },
  // Synthetic: an OpenAI-compatible host for open-weight models, billed per
  // token or covered by a Subscription Pack. Its models are the curated
  // catalogue's synthetic rows (curated:true keeps the live /models scan off),
  // and the card asks whether the account is on a pack (the catalogue's
  // account.accountPlan). The API key shows only once signed in
  // (https://dev.synthetic.new/docs/api/getting-started, "Log in to see your API key").
  synthetic: {
    id: "synthetic",
    displayName: "Synthetic",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://api.synthetic.new/openai/v1",
    curated: true,
    envVars: ["SYNTHETIC_API_KEY"],
    card: {
      auth: "api_key",
      description: "Open-weight models, billed per token or covered by a Subscription Pack",
      keyPlaceholder: "Synthetic API key",
      keyHelp: {
        url: "https://dev.synthetic.new/docs/api/getting-started",
        linkText: "Find your Synthetic API key",
        hint: "sign in to Synthetic first; the page then shows your key.",
      },
      docsUrl: "https://synthetic.new/pricing",
      logo: "synthetic.svg",
    },
  },
  // Perplexity: its Agent API, which speaks OpenAI's Responses format at
  // /v1/responses. Its models are the curated catalogue's perplexity rows
  // (curated:true keeps the live /models scan off), billed per token. Its web
  // search, the Search API at /search on the same host, runs on this connection
  // and no other: an OpenRouter connection searches as OpenRouter's own search
  // provider and never serves Perplexity. The Orchestrator API (Chat
  // Completions) is in private preview and not used.
  perplexity: {
    id: "perplexity",
    displayName: "Perplexity",
    type: "openai_compat",
    api: "openai-responses",
    baseUrl: "https://api.perplexity.ai/v1",
    curated: true,
    envVars: ["PERPLEXITY_API_KEY"],
    card: {
      auth: "api_key",
      description: "Kimi K3, GLM 5.3, DeepSeek V4 Pro and Sonar, billed per token",
      keyPlaceholder: "pplx-...",
      keyHelp: {
        url: "https://console.perplexity.ai/project/keys",
        linkText: "Create a Perplexity API key",
        hint: "copy the key at once: Perplexity shows it only once.",
      },
      docsUrl: "https://docs.perplexity.ai/docs/agent-api/models",
      logo: "perplexity.svg",
    },
  },
  // Amazon Bedrock with a long-term Bedrock API key, kept in the vault and sent
  // as a bearer token. A key works only in the region it was created in, so the
  // card asks which, and every request on the connection is pinned to it
  // (pi-embedded-runner/bedrock-request-shape.ts). The regions are the three
  // where every catalogue row exists at the price it states
  // (catalog/models/amazon-bedrock.jsonc). A host's own AWS credentials need no
  // card. No `api`: the catalogue's rows name Converse. No `logo`: AWS's marks
  // are not used in the product (ui/src/test/provider-logos.test.tsx, NO_LOGO).
  // curated:true keeps discovery off; Bedrock registers through models.json,
  // never the generic gate (register-curated-providers.ts).
  "amazon-bedrock": {
    id: "amazon-bedrock",
    displayName: "Amazon Bedrock",
    type: "amazon-bedrock",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
    curated: true,
    envVars: ["AWS_BEARER_TOKEN_BEDROCK"],
    card: {
      auth: "api_key",
      description: "Pay as you go, billed by AWS at Bedrock's prices",
      keyPlaceholder: "ABSK...",
      keyHelp: {
        url: "https://console.aws.amazon.com/bedrock/home#/api-keys/long-term/create",
        linkText: "Create a long-term Bedrock API key",
        hint: "It works only in the region you create it in.",
      },
      docsUrl: "https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html",
      endpoints: [
        { label: "US East (N. Virginia)", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" },
        { label: "US East (Ohio)", baseUrl: "https://bedrock-runtime.us-east-2.amazonaws.com" },
        { label: "US West (Oregon)", baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com" },
      ],
    },
  },
  // Player One Provider (providers.1p.dev): Player One's hosted CLIProxyAPI router
  // (chat now; voice, judgement and embeddings attach later). curated:true keeps
  // live /models discovery off so the curated catalogue (player-one-provider.jsonc)
  // drives dispatch and the picker. Each row keeps its native wire (`row-wire.ts`):
  // Claude on Anthropic Messages at the root (`/v1/messages`), OpenAI & xAI on
  // Responses under `/v1`, Gemini on native REST under `/v1beta` — all Caddy-safe
  // paths on `providers.1p.dev`. `api: "openai-completions"` matches the plugin's
  // onboarding default so stored connections let each row keep its own wire.
  // No `envVars` (client key lives in Vault). UI logo is `/icon-192.png` via
  // PROVIDER_LOGOS["player-one-provider"] (at root, not under `/provider-logos/`).
  "player-one-provider": {
    id: "player-one-provider",
    displayName: "Player One Provider",
    type: "player-one-provider",
    api: "openai-completions",
    baseUrl: PLAYER_ONE_PROVIDER_BASE_URL,
    baseUrlByApi: {
      "anthropic-messages": PLAYER_ONE_PROVIDER_BASE_URL,
      "openai-responses": `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`,
      "openai-completions": `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`,
      "google-generative-ai": `${PLAYER_ONE_PROVIDER_BASE_URL}/v1beta`,
    },
    curated: true,
    fixedOrigin: true,
    get approvedOrigins(): readonly string[] {
      return getApprovedPlayerOneProxyOrigins();
    },
    card: {
      auth: "api_key",
      title: "Player One Provider",
      description: "AI that comes with your Player One plan.",
      keyPlaceholder: "Player One Provider client key",
      keyHelp: {
        url: "https://providers.1p.dev/v0/resource/plugins/cpa-key-billing/ui#account",
        linkText: "Open your Player One Provider account",
        hint: "— paste your client key here.",
      },
    },
  },
  // Player One Trial: the hidden "Player One AI" a free-trial plan gives (D-1207 two extensions), on the same approved
  // proxy origins and wires as Player One Provider. No card: nothing adds or reconnects it by hand, since its
  // accounts come only from the plan check (its manifest's `providerAccounts.managed`). curated:true, as its one row
  // is the plan's (`agents/providers/player-one-plan-models.ts`), never a discovered list.
  "player-one-trial": {
    id: "player-one-trial",
    displayName: "Player One AI",
    type: "player-one-trial",
    api: "openai-completions",
    baseUrl: PLAYER_ONE_PROVIDER_BASE_URL,
    baseUrlByApi: {
      "anthropic-messages": PLAYER_ONE_PROVIDER_BASE_URL,
      "openai-responses": `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`,
      "openai-completions": `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`,
      "google-generative-ai": `${PLAYER_ONE_PROVIDER_BASE_URL}/v1beta`,
    },
    curated: true,
    fixedOrigin: true,
    get approvedOrigins(): readonly string[] {
      return getApprovedPlayerOneProxyOrigins();
    },
  },
};

/**
 * Connect cards for plugin-owned providers whose endpoint address is supplied
 * by the operator at connect time (not a fixed host in `KNOWN_PROVIDERS`).
 * Kept separate from `KNOWN_PROVIDERS` so `getKnownProvider(id)` stays
 * `undefined` and `providerCredentialDestination` enforces the custom-endpoint
 * destination guard on whatever router address the caller names.
 */
export const USER_ADDRESS_PROVIDER_CARDS: Readonly<Record<string, KnownProviderCard>> = {
  cliproxy: {
    auth: "api_key",
    description: "Connect your own CLIProxyAPI router with its address and client key",
    keyPlaceholder: "CLIProxyAPI client key",
    logo: "cliproxy.png",
    baseUrlField: {
      label: "Router address",
      placeholder: "https://router.example.com",
      hint: "Your CLIProxyAPI router URL (with or without /v1).",
    },
  },
};

/** Connect card for a plugin-owned provider that takes a user-set endpoint address. */
export function getUserAddressProviderCard(id: string): KnownProviderCard | undefined {
  const normalized = id.toLowerCase().trim();
  return Object.hasOwn(USER_ADDRESS_PROVIDER_CARDS, normalized) ? USER_ADDRESS_PROVIDER_CARDS[normalized] : undefined;
}

/** True only for plugin-owned providers whose connect card declares a user-set endpoint address. */
export function isUserAddressProvider(id: string): boolean {
  return getUserAddressProviderCard(id)?.baseUrlField !== undefined;
}

/**
 * The `providers.available` rows for runtime-native built-in providers that
 * have no provider plugin (`runtimeNative: true`, e.g. TypeSafe, Voyage, web
 * search, and voice-only speech/STT keys). Plugin-owned providers that declare
 * a generic `card` are NEVER re-injected here, so unmounting a provider
 * extension hides it completely from `providers.available` and Add Account.
 */
export function knownProvidersWithoutPlugin(seen: ReadonlySet<string>): Array<{
  id: string;
  label: string;
  authKinds: string[];
  connectableByAgent: boolean;
  baseUrl: string;
}> {
  return Object.values(KNOWN_PROVIDERS)
    .filter((known) => known.runtimeNative === true && !seen.has(known.id))
    .map((known) => ({
      id: known.id,
      label: known.displayName,
      authKinds: [known.agentConnectableAuth ?? known.card?.auth ?? "api_key"],
      connectableByAgent: true,
      baseUrl: known.baseUrl,
    }));
}

/**
 * What is wrong with an entry's connect card, as sentences; empty when nothing
 * is. A card's endpoints must include the entry's own `baseUrl` (the card
 * chooses it by default), every endpoint must be https, and no two may share
 * a label, since the label is all the operator chooses by.
 */
export function knownProviderCardProblems(known: KnownProvider): string[] {
  const endpoints = known.card?.endpoints;
  if (!endpoints) {
    return [];
  }
  const problems: string[] = [];
  if (!endpoints.some((endpoint) => endpoint.baseUrl === known.baseUrl)) {
    problems.push(`${known.id}: card.endpoints does not include the entry's own baseUrl ${known.baseUrl}`);
  }
  for (const endpoint of endpoints) {
    if (!endpoint.baseUrl.startsWith("https://")) {
      problems.push(`${known.id}: endpoint "${endpoint.label}" is not https (${endpoint.baseUrl})`);
    }
    if (endpoint.keysUrl !== undefined && !endpoint.keysUrl.startsWith("https://")) {
      problems.push(`${known.id}: endpoint "${endpoint.label}" key page is not https (${endpoint.keysUrl})`);
    }
  }
  const labels = endpoints.map((endpoint) => endpoint.label.trim().toLowerCase());
  const repeated = labels.filter((label, index) => labels.indexOf(label) !== index);
  for (const label of new Set(repeated)) {
    problems.push(`${known.id}: two endpoints are labelled "${label}"`);
  }
  return problems;
}

/**
 * Whether a built-in provider's models come from the model catalogue
 * (`curated: true`). A providers-store record for such a provider is never
 * live-discovered, whatever its stored `discovery` flag says: a record
 * connected while the provider was uncurated still carries `discovery: true`,
 * and discovered models would replace the catalogue's rows in the registry.
 */
export function isCuratedKnownProvider(id: string): boolean {
  return getKnownProvider(id)?.curated === true;
}

/** Look up a known built-in provider by id (case-insensitive). */
export function getKnownProvider(id: string): KnownProvider | undefined {
  return KNOWN_PROVIDERS[id.toLowerCase().trim()];
}

/**
 * The addresses a known provider's own service answers on: its default base URL, the path of each wire it serves
 * apart (`baseUrlByApi`) and each region its connect card offers. A sign-in is sent nowhere else
 * (`sign-in-destination.ts`). Empty for a provider with no entry.
 */
export function officialProviderEndpoints(id: string): string[] {
  const known = getKnownProvider(id);
  if (!known) {
    return [];
  }
  const baseEndpoints = [
    known.baseUrl,
    ...Object.values(known.baseUrlByApi ?? {}),
    ...(known.card?.endpoints ?? []).map((endpoint) => endpoint.baseUrl),
  ];
  if (!known.approvedOrigins || known.approvedOrigins.length === 0) {
    return [...new Set(baseEndpoints)];
  }
  let defaultOrigin: string | undefined;
  try {
    defaultOrigin = new URL(known.baseUrl).origin;
  } catch {
    defaultOrigin = undefined;
  }
  const sameOriginPaths = new Set<string>([""]);
  if (defaultOrigin) {
    for (const candidate of [known.baseUrl, ...Object.values(known.baseUrlByApi ?? {})]) {
      try {
        const parsed = new URL(candidate);
        if (parsed.origin === defaultOrigin) {
          sameOriginPaths.add(parsed.pathname.replace(/\/+$/, ""));
        }
      } catch {
        // Ignore unparseable entries.
      }
    }
  }
  const projected: string[] = [];
  for (const approvedOrigin of known.approvedOrigins) {
    const cleanOrigin = approvedOrigin.replace(/\/+$/, "");
    for (const pathname of sameOriginPaths) {
      projected.push(`${cleanOrigin}${pathname}`);
    }
  }
  return [...new Set([...baseEndpoints, ...projected])];
}

/**
 * The endpoint a known provider's card offers for a region, matched exactly on
 * the card's label, its base URL, or the AWS region name its Bedrock runtime
 * host serves (`bedrock-runtime.<region>.amazonaws.com`). Never a substring:
 * "amazonaws" names no region. Only the card's own endpoints are ever
 * returned, so an agent can never point a key at another host.
 */
export function resolveKnownProviderRegion(
  providerId: string,
  region: string,
): { baseUrl: string } | { error: string } {
  const endpoints = getKnownProvider(providerId)?.card?.endpoints ?? [];
  if (endpoints.length === 0) {
    return { error: `${providerId} has no regional endpoints to choose from; leave region out.` };
  }
  const wanted = region.trim().toLowerCase().replace(/\/+$/, "");
  const match = endpoints.find((endpoint) => {
    const baseUrl = endpoint.baseUrl.toLowerCase().replace(/\/+$/, "");
    return (
      endpoint.label.toLowerCase() === wanted ||
      baseUrl === wanted ||
      (isAwsRegionName(wanted) && bedrockRegionFromBaseUrl(endpoint.baseUrl) === wanted)
    );
  });
  if (!match) {
    return {
      error: `${providerId} offers ${endpoints.map((endpoint) => `${endpoint.label} (${endpoint.baseUrl})`).join(", ")}; "${region}" is not one of them.`,
    };
  }
  return { baseUrl: match.baseUrl };
}
