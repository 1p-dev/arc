/**
 * The model picker gallery's stand-in for the model catalogue and the router (`models.list`, `models.get`,
 * `routing.test`, `models.purposes`), over the shell gallery's fake gateway, so the composer's real picker opens on a
 * list as an instance with three providers shows it. `?pin=<provider/id>` starts the chat pinned to a model through
 * the gallery's own page, not here. `?autopick=1` makes the route an Auto pick and `?noauto=1` says no model is used
 * automatically, so the bar's Auto lines can be shot. Nothing here ships; it sits outside the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import liveRouterAnswer from "../src/test/fixtures/cliproxy-models-list-2026-11-30.json";

const EFFORT_BAR = { levels: ["low", "medium", "high", "xhigh"], native: "high", default: "high", toggles: { fast: true } };
const EFFORT_ASTRA = { levels: ["low", "medium", "high", "xhigh", "max"], native: "medium", default: "high", toggles: { fast: true } };
const EFFORT_SWITCH = { levels: ["off", "high"], native: "off", default: "high" };

function row(provider: string, id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    provider,
    id,
    name,
    connected: true,
    contextWindow: 1_000_000,
    reasoning: true,
    input: ["text", "image"],
    releasedAt: "2026-09-01",
    capabilities: { agentic: "native", coding: "native" },
    effort: EFFORT_BAR,
    ...extra,
  };
}

export const MODELS = [
  row("anthropic", "claude-opus-5", "Claude Opus 5", { tagline: "The most capable model for long, careful work", recommended: true }),
  row("anthropic", "claude-sonnet-5", "Claude Sonnet 5", { tagline: "Fast and strong for everyday agent work", releasedAt: "2026-08-01" }),
  row("anthropic", "claude-fable-5-2", "Claude Fable 5.2", { tagline: "Top-tier Claude for demanding reasoning and long-horizon agentic work", releasedAt: "2026-09-10" }),
  row("anthropic", "claude-haiku-5", "Claude Haiku 5", { tagline: "The quick, light tier", releasedAt: "2026-07-01", effort: EFFORT_SWITCH }),
  row("anthropic", "claude-opus-5-5", "Claude Opus 5.5", { tagline: "Claude Opus for long-running agentic coding and knowledge work", releasedAt: "2026-06-10" }),
  row("openai", "gpt-6.2-astra", "GPT-6.2 Astra", { tagline: "OpenAI's GPT-6.2 frontier tier, at 4x GPT-6.2 Sol's price", effort: EFFORT_ASTRA, releasedAt: "2026-11-17" }),
  row("openai-codex", "gpt-6-sol", "GPT-6 Sol", { tagline: "OpenAI's flagship, on your ChatGPT plan", recommended: true }),
  row("openai-codex", "gpt-6-mini", "GPT-6 Mini", { tagline: "Cheaper and quicker", effort: EFFORT_SWITCH, releasedAt: "2026-08-10" }),
  row("ollama", "nemotron-3-super", "Nemotron 3 Super", { tagline: "Runs on your own server", contextWindow: 262_144, capabilities: { agentic: "limited" }, effort: EFFORT_SWITCH, releasedAt: "2026-06-01" }),
];

/**
 * `?router=1`: a CLIProxyAPI router as models.list sends it, a sample answer (src/test/fixtures/, with its `routers` block), every row connected, beside
 * Arc's own direct Antigravity sign-in, so the router's Antigravity group and the direct one show apart.
 */
const LIVE_ROUTER = liveRouterAnswer as { models: Record<string, unknown>[]; routers: unknown[] };
export const ROUTER_MODELS = [
  ...LIVE_ROUTER.models.map((m) => ({ ...m, connected: true })),
  row("google-antigravity", "claude-opus-5-5", "Claude Opus 5.5", { tagline: "On your own Antigravity sign-in", releasedAt: "2026-06-10" }),
];
export const ROUTERS = LIVE_ROUTER.routers;

/** `?router=1` also lists a provider the catalogue has no rows for, so a group of only unknown models can be shot. */
export const UNKNOWN_ONLY_MODELS = [
  row("lan-box", "local-coder-7b", "local-coder-7b", { capabilities: undefined, contextWindow: undefined, reasoning: false, releasedAt: undefined }),
  row("lan-box", "local-chat-3b", "local-chat-3b", { capabilities: undefined, contextWindow: undefined, reasoning: false, releasedAt: undefined }),
];

/**
 * `?fellback=1`: Claude Sonnet 5.5 on the Anthropic plan and through Player One Provider, as models.list sends them
 * with their billing phrases, for the chat whose plan accounts are all out and whose turn fell through to Player One
 * Provider (T-01ba3cb8b672).
 */
export const FELL_BACK_MODELS = [
  row("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", { tagline: "Fast and strong for everyday agent work", billing: "in_your_plan" }),
  row("player-one-provider", "claude-sonnet-5-5", "Claude Sonnet 5.5", { tagline: "Claude Sonnet 5.5 through Player One Provider", billing: "pay_per_use" }),
  row("player-one-provider", "gemini-3-1-pro-customtools", "Gemini 3.1 Pro (Custom Tools)", { tagline: "A long name, through Player One Provider", billing: "pay_per_use" }),
];

/**
 * `?p1provider=1`: stubbed picker data shaped like a plan's `/v1/models` (Anthropic, OpenAI, Google;
 * no Grok), beside a direct Anthropic plan, an unpinned key-only CLIProxyAPI connection, and a synced Google
 * Antigravity virtual account (T-1207 step 5). Used for before/after gallery shots on a runner, never on mai.
 */
export const P1_PROVIDER_MODELS = [
  row("anthropic", "claude-opus-5-5", "Claude Opus 5.5", {
    tagline: "Direct Anthropic plan flagship",
    recommended: true,
    releasedAt: "2026-11-15",
    billing: "in_your_plan",
  }),
  row("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", {
    tagline: "Direct Anthropic plan everyday work",
    releasedAt: "2026-10-10",
    billing: "in_your_plan",
  }),
  row("player-one-provider", "claude-opus-5-5", "Claude Opus 5.5", {
    canonicalRef: "anthropic/claude-opus-5-5",
    tagline: "Claude Opus 5.5 through Player One Provider",
    releasedAt: "2026-11-15",
    billing: "pay_per_use",
  }),
  row("player-one-provider", "claude-sonnet-5-5", "Claude Sonnet 5.5", {
    canonicalRef: "anthropic/claude-sonnet-5-5",
    tagline: "Claude Sonnet 5.5 through Player One Provider",
    releasedAt: "2026-10-10",
    billing: "pay_per_use",
  }),
  row("player-one-provider", "claude-haiku-5-5", "Claude Haiku 5.5", {
    canonicalRef: "anthropic/claude-haiku-5-5",
    tagline: "Claude Haiku 5.5 through Player One Provider",
    releasedAt: "2026-09-20",
    effort: EFFORT_SWITCH,
    billing: "pay_per_use",
  }),
  row("player-one-provider", "gpt-6.2-sol", "GPT-6.2 Sol", {
    canonicalRef: "openai/gpt-6.2-sol",
    tagline: "GPT-6.2 Sol through Player One Provider",
    releasedAt: "2026-11-10",
    billing: "pay_per_use",
  }),
  row("player-one-provider", "gpt-6.2-astra", "GPT-6.2 Astra", {
    canonicalRef: "openai/gpt-6.2-astra",
    tagline: "GPT-6.2 Astra through Player One Provider",
    effort: EFFORT_ASTRA,
    releasedAt: "2026-11-17",
    billing: "pay_per_use",
  }),
  row("player-one-provider", "gemini-4-neon", "Gemini 4 Neon", {
    canonicalRef: "google/gemini-4-neon",
    tagline: "Gemini 4 Neon through Player One Provider",
    releasedAt: "2026-11-05",
    billing: "pay_per_use",
  }),
  row("player-one-provider", "gemini-4-hydrogen", "Gemini 4 Hydrogen", {
    canonicalRef: "google/gemini-4-hydrogen",
    tagline: "Gemini 4 Hydrogen through Player One Provider",
    releasedAt: "2026-10-25",
    billing: "pay_per_use",
  }),
  row("cliproxy", "claude-opus-5-5", "Claude Opus 5.5", {
    canonicalRef: "anthropic/claude-opus-5-5",
    tagline: "Claude Opus 5.5 through CLIProxyAPI",
    releasedAt: "2026-11-15",
    billing: "pay_per_use",
  }),
  row("google-antigravity", "claude-opus-5-5", "Claude Opus 5.5", {
    canonicalRef: "anthropic/claude-opus-5-5",
    tagline: "Served via Google Antigravity virtual account",
    releasedAt: "2026-11-15",
    billing: "in_your_plan",
  }),
  row("google-antigravity", "gemini-4-neon", "Gemini 4 Neon", {
    canonicalRef: "google/gemini-4-neon",
    tagline: "Served via Google Antigravity virtual account",
    releasedAt: "2026-11-05",
    billing: "in_your_plan",
  }),
];

const P1_PROVIDER_ACCOUNTS = [
  { id: "anthropic:default", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription" },
  { id: "player-one-provider:default", provider: "player-one-provider", source: "profile", type: "api_key", accountKind: "api" },
  { id: "cliproxy:default", provider: "cliproxy", source: "profile", type: "api_key", accountKind: "api" },
  {
    id: "google-antigravity:via:cliproxy:a4",
    provider: "google-antigravity",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a4", ref: "a4", label: "CLIProxyAPI" },
  },
];

/**
 * `?honest=1`: Unified Routing Phase 2 showcase — honest verdict badges
 * (In your plan, Included, Free, Pay per use, Plan can cost extra, Only when
 * picked, Cooling until ...), Google Antigravity separate from Claude/Gemini,
 * and collapsed "Switched off (2)" models with exact explanations.
 */
const HONEST_COOLING_UNTIL = new Date("2026-12-04T03:30:00Z").getTime();
export const HONEST_MODELS = [
  row("anthropic", "claude-opus-5-5", "Claude Opus 5.5", {
    tagline: "Most capable Claude for long-running agentic work",
    recommended: true,
    releasedAt: "2026-11-15",
    verdict: {
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "ready",
      explanation: "Ready on Claude Max plan.",
    },
  }),
  row("anthropic", "claude-sonnet-5", "Claude Sonnet 5", {
    tagline: "Fast and strong for everyday work",
    releasedAt: "2026-10-10",
    verdict: {
      automatic: false,
      pickable: true,
      enabled: true,
      canBill: true,
      billingPhrase: "plan_can_cost_extra",
      reason: "only_when_picked_model",
      explanation: "Only used when you pick it (may draw on paid extra usage).",
    },
  }),
  row("anthropic", "claude-haiku-5", "Claude Haiku 5", {
    tagline: "Quick, lightweight tier",
    releasedAt: "2026-09-01",
    effort: EFFORT_SWITCH,
    verdict: {
      automatic: false,
      pickable: true,
      enabled: true,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "cooldown_account_model",
      explanation: "Rate limited on Claude account until window resets.",
      retryAt: HONEST_COOLING_UNTIL,
    },
  }),
  row("anthropic", "claude-legacy-off", "Claude 3.7 Legacy", {
    tagline: "Older generation",
    releasedAt: "2026-03-01",
    off: true,
    verdict: {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "disabled_model_for_kind",
      explanation: "Switched off for chat",
    },
  }),
  row("anthropic", "claude-studio-off", "Claude Opus 4.7", {
    tagline: "Disabled for this pool",
    releasedAt: "2026-05-01",
    verdict: {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "disabled_capability_for_pool",
      explanation: "Disabled in Studio Pool",
    },
  }),
  row("google-antigravity", "claude-opus-5-5", "Claude Opus 5.5", {
    tagline: "Served via Google Antigravity quota",
    releasedAt: "2026-11-15",
    verdict: {
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: false,
      billingPhrase: "included",
      reason: "ready",
      explanation: "Included on Google Antigravity.",
    },
  }),
  row("google", "gemini-3-pro", "Gemini 3 Pro", {
    tagline: "Google API pay-per-use flagship",
    releasedAt: "2026-11-01",
    verdict: {
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "ready",
      explanation: "Billed per token on Google API.",
    },
  }),
  row("ollama", "nemotron-3-super", "Nemotron 3 Super", {
    tagline: "Runs locally on your own server",
    contextWindow: 262_144,
    capabilities: { agentic: "limited" },
    effort: EFFORT_SWITCH,
    releasedAt: "2026-06-01",
    verdict: {
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: false,
      billingPhrase: "free",
      reason: "ready",
      explanation: "Free local model.",
    },
  }),
];

export const T1207_MODELS = [
  row("xai", "grok-4.7", "Grok 4.7", {
    tagline: "xAI flagship model",
    releasedAt: "2026-11-20",
    billing: "pay_per_use",
    servingRefusal: {
      code: "only_when_picked",
      placedLabel: "xAI (me@)",
      keptOutLabel: "xAI (API key)",
      message: "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    },
    verdict: {
      automatic: false,
      pickable: false,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "only_when_picked_account",
      explanation: "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    },
  }),
  row("anthropic", "claude-opus-5-5", "Claude Opus 5.5", {
    tagline: "Most capable Claude for long-running agentic work",
    recommended: true,
    releasedAt: "2026-11-15",
    billing: "in_your_plan",
    servedBy: {
      profileId: "anthropic:default",
      label: "Claude (Max)",
      billing: "in_your_plan",
    },
    verdict: {
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "ready",
      explanation: "Claude Opus 5.5 is ready for chat.",
    },
  }),
  row("anthropic", "claude-legacy-off", "Claude 3.7 Legacy", {
    tagline: "Older generation",
    releasedAt: "2026-03-01",
    off: true,
    billing: "in_your_plan",
    verdict: {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "disabled_model_for_kind",
      explanation: "Claude 3.7 Legacy is switched off for chat.",
    },
  }),
  row("openrouter", "deepseek-v3", "DeepSeek V3", {
    tagline: "Served through OpenRouter pay-per-use API key",
    releasedAt: "2026-11-01",
    billing: "pay_per_use",
    servedBy: {
      profileId: "openrouter:api",
      label: "OpenRouter (Work key)",
      billing: "pay_per_use",
    },
    verdict: {
      automatic: false,
      pickable: true,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "only_when_picked_account",
      explanation: "DeepSeek V3 is set to only when picked for chat on this account.",
    },
  }),
  row("openai", "gpt-6.2-astra", "GPT-6.2 Astra", {
    tagline: "OpenAI frontier tier on your API key",
    effort: EFFORT_ASTRA,
    releasedAt: "2026-11-17",
    billing: "pay_per_use",
    servedBy: {
      profileId: "openai:api",
      label: "OpenAI (API key)",
      billing: "pay_per_use",
    },
    verdict: {
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "ready",
      explanation: "GPT-6.2 Astra is ready for chat.",
    },
  }),
];

export const T1207_EMPTY_MODELS = [
  row("xai", "grok-4.7", "Grok 4.7", {
    off: true,
    verdict: {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "not_used_in_arc",
      explanation: "xAI (me@) is not used in Arc. Turn it on in its account window.",
    },
  }),
];

/**
 * The chat model chip's states (`?chosen=`): what the router says chose a chat that follows routing, sent on
 * routing.test as the runtime sends it. The pinned states are restored by the page (gallery-model-picker.tsx).
 */
export const ROUTED_CHOSEN_BY: Record<string, unknown> = {
  rule: { by: "rule", ruleId: "coding", when: [{ provider: "scope", value: "coding" }] },
  "agent-models": { by: "agent-models" },
  "default-order": { by: "default-order" },
};

/** The pinned states: the chat's own record, as chat.activity carries it. */
export const PINNED_CHOSEN_BY: Record<string, unknown> = {
  you: { by: "you" },
  agent: { by: "agent" },
  auto: { by: "auto", model: "openai-codex/gpt-6-sol", route: "coding" },
  plan: { by: "plan", from: "openai/gpt-6-sol" },
  fallback: { by: "fallback", from: "anthropic/claude-opus-5" },
};

export function installModelsRuntime(gateway: GatewayClient, routed = "openai-codex/gpt-6-sol"): void {
  const query = new URLSearchParams(window.location.search);
  const chosen = query.get("chosen") ?? "";
  const autoPick = query.get("autopick") === "1";
  const noAuto = query.get("noauto") === "1";
  const honest = query.get("honest") === "1";
  const t1207 = query.get("t1207") ?? "";
  const p1Provider = query.get("p1provider") === "1";
  const refusePatch = query.get("refuse") === "1";
  const poolsMode = query.get("pools") ?? "";
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const [provider, model] = (honest || t1207 === "1" || p1Provider || poolsMode ? "anthropic/claude-opus-5-5" : routed).split("/");
  const defaultPool = {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:default"],
    strategy: { kind: "inherit" },
    accountCount: 19,
    readyCount: 19,
    payerSummary: "Default Pool (instance default accounts)",
  };
  const g1Pool = {
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:g1"],
    strategy: { kind: "inherit" },
    accountCount: 1,
    readyCount: 1,
    payerSummary: "G1 (g1)",
  };
  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    const fellBack = query.get("fellback") === "1" || query.get("peruse") === "1" ? FELL_BACK_MODELS : [];
    const activeModels =
      t1207 === "empty"
        ? T1207_EMPTY_MODELS
        : t1207 === "1"
          ? T1207_MODELS
          : p1Provider
            ? P1_PROVIDER_MODELS
            : honest
              ? HONEST_MODELS
              : [...MODELS, ...fellBack];
    if (method === "onboard.status" && p1Provider) {
      return reply(method, { providers: P1_PROVIDER_ACCOUNTS });
    }
    if (method === "models.list") {
      return reply(
        method,
        query.get("router") === "1"
          ? { models: [...MODELS, ...fellBack, ...ROUTER_MODELS, ...UNKNOWN_ONLY_MODELS], routers: ROUTERS }
          : { models: activeModels },
      );
    }
    if (method === "models.get") {
      const found = activeModels.find((m) => m.provider === params.provider && m.id === params.id);
      return reply(method, { model: found ?? null });
    }
    if (method === "sessions.patch" && honest) {
      if (refusePatch) {
        return reply(method, {
          entry: { providerOverride: "anthropic", modelOverride: "claude-opus-5-5" },
          modelRefused: {
            kind: "disabled_model_for_kind",
            reason: "disabled_model_for_kind",
            canBill: false,
            message: "Claude Sonnet 5 is switched off for chat.",
          },
        });
      }
      const ref = typeof params.model === "string" ? params.model : "";
      const [p, m] = ref.split("/");
      return reply(method, {
        entry: p && m ? { providerOverride: p, modelOverride: m } : {},
      });
    }
    // `?call=1`: voice is on, so the composer has its call button, as a real chat on a phone does.
    if (method === "voice.config.get" && query.get("call") === "1") return reply(method, { config: {}, voiceEnabled: true });
    if (method === "pools.list" && poolsMode) {
      return reply(method, {
        defaultPoolId: "default",
        pools: poolsMode === "1" ? [defaultPool] : [defaultPool, g1Pool],
        agentPools: {},
      });
    }
    if (method === "routing.test") {
      const poolContext = poolsMode
        ? poolsMode === "2-g1"
          ? {
              activePool: {
                id: "g1",
                name: "G1",
                source: "session_explicit",
                exists: true,
                payerSummary: g1Pool.payerSummary,
                inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
              },
              sessionPool: { poolId: "g1", assignedBy: "operator", coversChildren: true },
              projectPoolPolicy: {
                projectId: "p1",
                projectName: "Example Org",
                defaultPoolId: null,
                allowedPools: ["default"],
                effectiveAllowedPools: ["default"],
              },
            }
          : {
              activePool: {
                id: "default",
                name: "Default Pool",
                source: "default",
                exists: true,
                payerSummary: defaultPool.payerSummary,
                inheritedFallback: null,
              },
              sessionPool: null,
              projectPoolPolicy: {
                projectId: "p1",
                projectName: "Example Org",
                defaultPoolId: null,
                allowedPools: ["default"],
                effectiveAllowedPools: ["default"],
              },
            }
        : {};
      return reply(method, {
        route: { primary: { provider, model }, ...(autoPick ? { autoPick: true } : {}) },
        effort: [{ model: `${provider}/${model}`, level: "high", source: "model-default" }],
        chosenBy: ROUTED_CHOSEN_BY[chosen] ?? null,
        ...poolContext,
        ...(poolsMode && chosen === "default-order"
          ? {
              routeDecision: {
                source: "default_pool",
                label: "Default Pool order",
                effectiveModel: {
                  provider,
                  model,
                  label: "Claude Opus 5.5",
                  effort: "high",
                },
              },
            }
          : {}),
        ...(honest
          ? {
              routeDecision: {
                source: "rule",
                label: "Rule: Lead chats",
                effectiveModel: {
                  provider,
                  model,
                  label: "Claude Opus 5.5",
                  effort: "high",
                },
              },
            }
          : {}),
      });
    }
    if (method === "models.purposes") {
      return reply(method, {
        purposes: { judgement: { providers: [{ usable: true, default: "anthropic/claude-haiku-5" }] } },
        ...(noAuto ? { auto: { routable: false } } : {}),
      });
    }
    return original(method, params);
  };
}
