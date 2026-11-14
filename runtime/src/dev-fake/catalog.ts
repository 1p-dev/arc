// Canonical definition of the dev fake-provider's models + agent.
//
// Single source of truth shared by:
//   1. server.ts  -- enforces each model's context window on the fake HTTP
//                     endpoint (overflow -> 400).
//   2. index.ts   -- injects models.providers.player-one-dev-fake into 1p.json
//                     (dispatchable + visible in models.list) and provisions a
//                     dedicated dev-fake agent preconfigured to the fake models.
//
// IMPORTANT -- the 16k floor. Player One blocks any model whose context window is
// below CONTEXT_WINDOW_HARD_MIN_TOKENS (16_000, see
// player-one/src/agents/context-window-guard.ts). A blocked model is never
// dispatched; the runner falls back to a real model instead. So every fake
// window MUST be >= 16_000 to be selectable. (A 4_000-token "echo-tiny" was the
// original plan, but it is unusable: it is always blocked and falls back to
// Claude.) The smallest usable window, 16_000, still overflows almost any real
// session, which is all the overflow/compaction tests need. A selectable model
// that returns our 400 goes through overflow -> compaction (the desired path);
// only a BLOCKED model triggers fallback.

import { DEV_FAKE_PROVIDER_ID } from "../canon/fixture-providers.js";
import { FAULT_INJECTION_MODEL_FLAG } from "../canon/test-model.js";

export { DEV_FAKE_PROVIDER_ID };
// NOT 18790: that is Player One's own internal bridge port (runtime uses
// 18789 main + 18790 bridge, see dev-skills/setup/SKILL.md), so defaulting there collides with
// the runtime. Override with PLAYER_ONE_DEV_FAKE_PROVIDER_PORT if 19790 is taken.
export const DEV_FAKE_DEFAULT_PORT = 19790;

// No key: the loopback server ignores Authorization, and a provider's inline
// key in the config is retired (config/retired-provider-keys.ts). Chat's
// dispatch gives a keyless local endpoint (a loopback base URL, an API and its
// models) the synthetic local marker and sends no Authorization header
// (model-auth.ts, applyLocalNoAuthHeaderOverride). This placeholder is only
// for a caller that sends a request to the loopback server itself.
export const DEV_FAKE_API_KEY = "sk-player-one-dev-fake-local"; // secret-scan-ok: loopback placeholder
export const DEV_FAKE_TOOL_MODEL_ID = "tool-128k";

/**
 * Any tool-emitting fake model. Tool capability used to be pinned to the single
 * 128k id, which left no way to overflow a window from inside ONE turn: the
 * base prompt of a dev-fake agent is ~24k tokens, so 128k cannot be crossed by
 * a tool loop that fits in a 30KB message. Compaction bugs that only bite
 * mid-turn -- a single-turn background thread, an oversized unit -- were
 * therefore unreproducible.
 */
export function isDevFakeToolModel(modelId: string): boolean {
  return modelId.trim().startsWith("tool-");
}

export interface DevFakeModel {
  id: string;
  contextWindow: number;
  maxTokens: number;
}

// Window-explicit ids so the threshold is obvious at a glance. All >= 16_000.
// The echo-* models mirror the last user message and overflow at their pinned
// window (for compaction testing). echo-error is for ERROR testing: a roomy
// window so it doesn't overflow, and it generates a provider error on the
// `error` / `error <type>` command (random if no type). See server.ts +
// failure-modes.ts. tool-128k emits a deterministic OpenAI function call for
// `tool <name> <json-object>`, then reports the matching tool result.
export const DEV_FAKE_MODELS: readonly DevFakeModel[] = [
  { id: "echo-16k", contextWindow: 16_000, maxTokens: 4_096 },
  { id: "echo-32k", contextWindow: 32_000, maxTokens: 4_096 },
  { id: "echo-64k", contextWindow: 64_000, maxTokens: 8_192 },
  { id: "echo-128k", contextWindow: 128_000, maxTokens: 8_192 },
  { id: "echo-error", contextWindow: 200_000, maxTokens: 8_192 },
  { id: DEV_FAKE_TOOL_MODEL_ID, contextWindow: 128_000, maxTokens: 8_192 },
  // Tool models small enough to overflow from inside one turn. A dev-fake
  // agent's base prompt is ~24k tokens, so anything below ~32k refuses with
  // base_prompt_exceeds_model_window before the turn matters: 32k is the tight
  // case (~8k of headroom), 64k the comfortable one.
  { id: "tool-32k", contextWindow: 32_000, maxTokens: 4_096 },
  { id: "tool-64k", contextWindow: 64_000, maxTokens: 8_192 },
] as const;

// One dedicated agent is provisioned per fake model when the flag is on. A
// tester talks to the agent for the behaviour they need: dev-fake-16k forces
// compaction, dev-fake-128k handles ordinary echo tests, and
// dev-fake-tool-128k emits tool calls. No /model juggling is needed.
export const DEV_FAKE_AGENT_PREFIX = "dev-fake";

/** Agent suffix for a model id, e.g. "echo-16k" -> "16k". */
function windowLabel(modelId: string): string {
  return modelId.replace(/^echo-/, "");
}

/** Agent id for a fake model, e.g. tool-128k -> "dev-fake-tool-128k". */
export function devFakeAgentId(model: DevFakeModel): string {
  return `${DEV_FAKE_AGENT_PREFIX}-${windowLabel(model.id)}`;
}

/** Display name for a fake model's agent, e.g. "Dev Fake 16k". */
export function devFakeAgentName(model: DevFakeModel): string {
  return `Dev Fake ${windowLabel(model.id)}`;
}

/** Keep positive-path echo agents small; preserve the deliberate 16k and tool fixtures. */
export function devFakeAgentToolProfile(model: DevFakeModel): "minimal" | "coding" {
  return model.id === "echo-16k" || isDevFakeToolModel(model.id) ? "coding" : "minimal";
}

/** Full model ref for a fake model, e.g. "player-one-dev-fake/echo-16k". */
export function devFakeModelRef(model: DevFakeModel): string {
  return `${DEV_FAKE_PROVIDER_ID}/${model.id}`;
}

/** True if the agent id is one of ours (dev-fake-*). */
export function isDevFakeAgentId(id: string): boolean {
  return id === DEV_FAKE_AGENT_PREFIX || id.startsWith(`${DEV_FAKE_AGENT_PREFIX}-`);
}

/** Resolve the listener port from PLAYER_ONE_DEV_FAKE_PROVIDER_PORT, else the default. */
export function resolveDevFakePort(): number {
  const raw = (process.env.PLAYER_ONE_DEV_FAKE_PROVIDER_PORT ?? "").trim();
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(n) && n > 0 && n < 65_536 ? n : DEV_FAKE_DEFAULT_PORT;
}

/** OpenAI-compatible base URL the provider config points at (loopback only). */
export function devFakeBaseUrl(port: number = resolveDevFakePort()): string {
  return `http://127.0.0.1:${port}/v1`;
}

/** Context window for a model id, or undefined if it is not one of ours. */
export function contextWindowFor(modelId: string): number | undefined {
  return DEV_FAKE_MODELS.find((m) => m.id === modelId.trim())?.contextWindow;
}

// Shape mirrors Player One's ModelDefinitionConfig (see
// player-one/src/config/types.models.ts) for the entries written into
// models.providers.<id>.models[].
export interface DevFakeModelDef {
  id: string;
  name: string;
  api: "openai-completions";
  reasoning: boolean;
  input: Array<"text">;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  // A non-empty capability grade so the fake provider counts as "curated" in
  // capability-aware UI. The Images model selector treats a provider whose
  // models carry NO capabilities as a raw endpoint and lists ALL its models as
  // importable image candidates; these are text chat fixtures, so chat:"native"
  // (and deliberately NO image:"native") keeps them out of that list.
  capabilities: { chat: "native" };
  // Marks a row whose PURPOSE is failure injection so the connectivity-test
  // derivation never picks it (#500: echo-error was chosen as "cheapest" and
  // Tests failed by design of the pick). Key owned by canon test-model.ts.
  faultInjection?: boolean;
}

/** Build the 1p.json model definitions for all fake models. */
export function buildProviderModelDefs(): DevFakeModelDef[] {
  return DEV_FAKE_MODELS.map((m) => ({
    id: m.id,
    name: m.id,
    api: "openai-completions",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    capabilities: { chat: "native" },
    ...(m.id === "echo-error" ? { [FAULT_INJECTION_MODEL_FLAG]: true } : {}),
  }));
}

/** Build the models.providers.player-one-dev-fake entry. */
export function buildProviderEntry() {
  return {
    baseUrl: devFakeBaseUrl(),
    api: "openai-completions" as const,
    auth: "api-key" as const,
    models: buildProviderModelDefs(),
  };
}
