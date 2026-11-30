/**
 * The model picker gallery's stand-in for the model catalogue and the router (`models.list`, `models.get`,
 * `routing.test`, `models.purposes`), over the shell gallery's fake gateway, so the composer's real picker opens on a
 * list as an instance with three providers shows it. `?pin=<provider/id>` starts the chat pinned to a model through
 * the gallery's own page, not here. `?autopick=1` makes the route an Auto pick and `?noauto=1` says no model is used
 * automatically, so the bar's Auto lines can be shot. Nothing here ships; it sits outside the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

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

const EFFORT_CLAUDE_FULL = { levels: ["low", "medium", "high", "xhigh", "max", "adaptive"], native: "adaptive", default: "high", adaptive: true };
const EFFORT_CLAUDE_TO_HIGH = { levels: ["low", "medium", "high"], native: "high", default: "high" };
const EFFORT_GEMINI = { levels: ["low", "medium", "high"], native: "high", default: "high" };
const EFFORT_OFF = { levels: ["off"], native: "off", default: "off" };
const ANTIGRAVITY = { kind: "antigravity", label: "Antigravity" };

/**
 * `?router=1`: a CLIProxyAPI router's rows as models.list sends them after the router fix, from a sample list: the same model from the
 * maker's own pool and through Antigravity, an older id shown as itself, an Antigravity variant and an unknown id.
 */
export const ROUTER_MODELS = [
  row("cliproxy", "claude-opus-5-5", "Claude Opus 5.5", { canonicalRef: "anthropic/claude-opus-5-5", effort: EFFORT_CLAUDE_FULL, releasedAt: "2026-06-10" }),
  row("cliproxy", "claude-opus-5-5-high", "Claude Opus 5.5", { canonicalRef: "anthropic/claude-opus-5-5", upstream: ANTIGRAVITY, effort: EFFORT_CLAUDE_TO_HIGH, releasedAt: "2026-06-10" }),
  row("cliproxy", "claude-sonnet-5-5", "Claude Sonnet 5.5", { canonicalRef: "anthropic/claude-sonnet-5-5", effort: EFFORT_CLAUDE_FULL, releasedAt: "2026-06-01" }),
  row("cliproxy", "claude-sonnet-5-5-high", "Claude Sonnet 5.5", { canonicalRef: "anthropic/claude-sonnet-5-5", upstream: ANTIGRAVITY, effort: EFFORT_CLAUDE_TO_HIGH, releasedAt: "2026-06-01" }),
  row("cliproxy", "gemini-4-neon-xhigh", "Gemini 4 Neon", { canonicalRef: "google/gemini-4-neon", upstream: ANTIGRAVITY, effort: EFFORT_GEMINI, releasedAt: "2026-10-01" }),
  row("cliproxy", "gemini-3.8-flash-tiered", "Gemini 3.8 Flash (Tiered)", { canonicalRef: "google/gemini-3.8-flash", upstream: ANTIGRAVITY, effort: EFFORT_GEMINI, releasedAt: "2026-09-20" }),
  row("cliproxy", "claude-opus-4-7", "claude-opus-4-7", { contextWindow: undefined, capabilities: undefined, reasoning: false, effort: EFFORT_OFF, releasedAt: undefined }),
  row("cliproxy", "gpt-oss-120b-medium", "gpt-oss-120b-medium", { upstream: ANTIGRAVITY, contextWindow: undefined, capabilities: undefined, reasoning: false, effort: EFFORT_OFF, releasedAt: undefined }),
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
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const [provider, model] = routed.split("/");
  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "models.list") return reply(method, { models: query.get("router") === "1" ? [...MODELS, ...ROUTER_MODELS] : MODELS });
    if (method === "models.get") {
      const found = MODELS.find((m) => m.provider === params.provider && m.id === params.id);
      return reply(method, { model: found ?? null });
    }
    if (method === "routing.test") {
      return reply(method, {
        route: { primary: { provider, model }, ...(autoPick ? { autoPick: true } : {}) },
        effort: [{ model: routed, level: "high", source: "model-default" }],
        chosenBy: ROUTED_CHOSEN_BY[chosen] ?? null,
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
