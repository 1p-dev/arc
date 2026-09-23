// THE curated model catalogue -- the runtime-owned single source of truth.
//
// This lives in the gateway (runtime) and is exposed to plugins via the
// plugin-SDK subpath `easy/plugin-sdk/curated-models`. Every consumer reads
// THIS file (directly inside the runtime, or through that subpath):
//
//   dispatch -- the runtime's per-run ModelRegistry construction registers the
//               curated providers (src/catalog/register-curated-providers.ts,
//               model-system v2) from this file via `toModelDefinition`, so a
//               curated id resolves with no openclaw.json row. (The old boot
//               injector that wrote openclaw.json is removed.)
//   display  -- the easy-models provider plugin's catalog hooks feed the picker
//               via `toModelEntry`.
//
// There is ONE copy: any edit here propagates to every surface. A provider's
// FLAGSHIP is its `recommended: true` row (exactly one per provider) -- the
// router's implicit default, routing.flagships, and curatedModelsForRole all
// prefer it, falling back to array order only when no row is recommended. So
// array order is PRESENTATION (the curated list layout; the picker further
// re-sorts by release date) and may be rearranged without touching routing.
//
// ANTI-REGRESSION (model-system v2, the reason this is centralised): curated
// model data has exactly ONE home -- this file. Dispatch registers from it
// (register-curated-providers.ts) and the picker overlays from it
// (model-catalog.ts loadModelCatalog). Do NOT reintroduce a parallel catalogue,
// an `augmentModelCatalog` hook that invents rows, a boot config-injector, or a
// hand-synced id->metadata map. Adding a model is a one-line edit HERE; it then
// appears in dispatch AND the picker with no other change. The display/dispatch
// split that made custom providers invisible (and curated models lose their
// grades) was removed precisely so we never chase this across files again.
// Model DATA is edited here only. A new id can still require provider runtime
// wiring when onboarding, endpoint detection or an image request schema has a
// hard-coded compatibility path; those consumers must derive from this file
// wherever their contract permits it.
//
// Every row is FULLY fleshed out: real context windows, cost, capability
// grades, release date, tagline (one-liner under the model in the chat
// picker) and description (expandable detail in the model adder). These flow
// through registry rows / catalog hooks onto the runtime model
// catalogue and out over the wire, so the UI no longer needs a hand-synced
// id-keyed metadata map for curated models (the old ui/src/components/modelMeta.ts
// was deleted on 2026-06-18 -- uncurated / discovery / dev-fake rows simply show
// name + context, which is the intended behaviour).
//
// `capabilities` grades a model per routing role (see the runtime's
// src/agents/routing/roles.ts). Absent role = unknown = allowed without
// badges. Grade only where it informs: e.g. Haiku is a fine chat/passthrough
// model but weak for tool-heavy agent loops, so it carries explicit grades
// and the pickers/fallback editors warn accordingly.
//
// ── CURATION RULES (read before changing capability grades) ─────────────────
//
// `agentic` is THE load-bearing grade. It answers one question: can this
// model DRIVE an autonomous, tool-using workload here -- plan, call our
// (complicated) tools, loop, and self-correct over a long horizon? Our tool
// surface is demanding, so BE STRICT: a model is agentic only if it is
// genuinely strong at BOTH tool use AND multi-step reasoning. When in doubt,
// grade `agentic: "limited"`.
//
// EVERY curated model carries an EXPLICIT `agentic` grade on the wire -- never
// blank -- so the model-list LLM and routing lists read a fact, not an
// inference. You don't repeat `agentic: "native"` on every row: the projection
// (`effectiveCapabilities`) DEFAULTS it to "native", and a row only overrides
// to `agentic: "limited"` when the model should NOT drive agent loops.
//
//   - A generalist frontier model that clearly drives agent loops: leave its
//     `capabilities` off (or without `agentic`). The default makes it
//     `agentic: "native"`, which DOES surface an "Agentic" badge -- that is
//     intended; the badge is positive, explicit signal, not noise.
//   - A model that should NOT drive agent loops: grade `agentic: "limited"`.
//     This is the ONLY thing that triggers the picker/chat warning and
//     excludes the model from the implicit routing default. Reasons we mark
//     it: weak/sluggish tool use (Grok Build), no/weak thinking (Mistral
//     Large 3), a narrow coding specialist (Qwen 3 Coder, Devstral), a small
//     efficiency tier (GPT-5.4 Nano, Qwen 3 Next), a vision specialist
//     (Qwen 3 VL), or a cheap fast tier (Haiku).
//   - Alongside `agentic`, record the EVIDENCE as its own grades so the
//     pickers can show it: `tool-use: "limited"` (sluggish with tools),
//     `tool-use: "native"` (a tool-calling standout -> "Tools" tag),
//     `reasoning: "limited"` (no/weak thinking). These are independent of
//     `agentic`; a model can be a great coder yet non-agentic.
//   - Positive role tags (`native`): `coding` (specialist), `vision`,
//     `chat`, `passthrough`, `tool-use`. Use them to say what a narrow model
//     IS FOR. Use sparingly on generalists -- a wall of tags drowns the
//     signal; the "Agentic" badge already says "good general driver". The
//     exception is route-bearing grades: a generalist may carry `coding:
//     "native"` so it FEEDS the coding capability route (curatedModelsForRole)
//     -- that grade is load-bearing for routing, not decoration. The picker
//     suppresses the redundant "Coding" badge on agentic models, so grading a
//     flagship for the route adds no badge noise.
//
// When you next refresh this list (new model release, retire an old one),
// re-apply these rules: leave generalists' `agentic` to the default, and mark
// every specialist / weak / small / vision tier `agentic: "limited"` plus its
// evidence grades.
//
// SUBSCRIPTION BILLING is deliberately NOT a row field here: whether a model
// is plan-billed depends on the provider AND the connected credential
// (anthropic/xai are subscriptions via OAuth but per-token via API key;
// openai-codex and cloud-ollama are inherently plan-billed; openai/google/
// openrouter are per-token). The flag is DERIVED at read time -- see
// plugin/src/tools/model-billing.ts (tools) and ui modelProviders
// isSubscriptionServed (display); keep those two tables in step. Routing and
// suggestions must STRONGLY prefer subscription-served models: a per-token
// route costs real dollars per message and needs explicit operator consent.

export type ModelRole =
  | "agentic"
  | "chat"
  | "tool-use"
  | "coding"
  | "reasoning"
  | "passthrough"
  | "vision"
  | "translate"
  | "image"
  // Judgment models (TypeSafe's Jev): typed questions in, probabilities out.
  // British spelling by operator ruling; agents/routing/roles.ts owns the id.
  | "judgement";
export type CapabilityGrade = "native" | "limited" | "unsupported";

export type CuratedModelApi =
  | "openai-completions"
  | "openai-responses"
  | "openai-codex-responses"
  | "anthropic-messages"
  | "google-generative-ai"
  | "ollama";

/**
 * Relative token cost WITHIN a provider (never across providers): how
 * heavily a model eats your budget -- API dollars for key-billed providers,
 * subscription quota for the subsidised ones (Claude, ChatGPT, xAI subs,
 * Ollama Cloud). E.g. within Anthropic: Haiku low, Opus average, Fable high.
 */
export type TokenUsageTier = "low" | "average" | "high";

/**
 * Anthropic's two tokenizer generations. The split is at Opus 4.7: 4.7 and
 * later count the same text materially higher than the 4.6/4.5 line, so a
 * prompt measurement taken on one side is invalid on the other. See the
 * `tokenizerFamily` field doc on CuratedModel.
 */
export const ANTHROPIC_TOKENIZER_PRE_4_7 = "anthropic-pre-4.7";
/**
 * OpenAI GPT-5.x direct and Codex transports share the o200k tokenizer, so a
 * measurement taken on one is exact for the other. Carried on both builders:
 * it makes openai<->openai-codex model switches TRUSTED for compaction source
 * fit (same real tokenizer), and gives the calibration table a family key --
 * without one, codex fell through to the legacy 3.33 seed and the compaction
 * log printed token estimates ~30% high next to provider verdicts.
 */
export const OPENAI_TOKENIZER_O200K = "openai-o200k";
export const ANTHROPIC_TOKENIZER_4_7_PLUS = "anthropic-4.7+";

/**
 * Effort/thinking levels in the platform's unified vocabulary. Structurally
 * identical to auto-reply's ThinkLevel (kept separate so the catalog — which is
 * re-exported through the plugin SDK — stays dependency-free).
 */
export type EffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";

/** Ascending significance of the ordinal levels ("adaptive" is categorical, not ordinal). */
export const EFFORT_LEVEL_ORDER: readonly EffortLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * THE per-model effort surface — the catalogue-owned single source of truth for
 * which effort levels a model distinguishes, what the provider does when we send
 * nothing, and which extra toggles exist. Everything reads THIS (UI level lists,
 * runtime validation/clamping, default resolution, dispatch translation); do NOT
 * reintroduce hardcoded per-model level tables elsewhere (the pre-2026-07
 * xhigh id lists in auto-reply/thinking.shared.ts were exactly that trap).
 * Facts per model are verified in planning/models/effort-control-research.md.
 */
export interface EffortSpec {
  /**
   * Levels this model meaningfully distinguishes, in EFFORT_LEVEL_ORDER order
   * ("adaptive" last when present). "off" appears only when reasoning can
   * genuinely be disabled; a single-entry array means fixed/not adjustable.
   */
  levels: EffortLevel[];
  /** What the provider does when we send no effort/thinking parameter at all. */
  native: EffortLevel;
  /** Platform default for fresh sessions (feeds resolveThinkingDefaultForModel). */
  default: EffortLevel;
  /** True when the model self-calibrates its reasoning depth (adaptive modes). */
  adaptive?: boolean;
  /** True when the control is a plain on/off pair — pickers render Off/On. */
  binary?: boolean;
  /** Extra per-model toggles (only where a real, dispatchable knob exists). */
  toggles?: { fast?: boolean; verbosity?: boolean };
  /** One-line operator-facing caveat for the picker. */
  note?: string;
}

/**
 * Wire-level compatibility overrides carried verbatim onto the dispatch
 * registry row and from there onto pi-ai's `Model.compat` (see
 * register-curated-providers.ts toRegistryModels). A dependency-free mirror of
 * the pi-ai compat fields the catalogue sets -- keep field names identical to
 * pi-ai's so the passthrough stays structural. Display projections ignore it.
 *
 * One field here is ours rather than pi's: `supportsDeferredToolUniverse` is
 * read by our own payload wrapper and live attach, and pi ignores it. It is
 * deliberately NOT named after pi's `supportsToolReferences`, which is a
 * different switch (pi defaults that one on for first-party Claude 4.5+ rows
 * and it only governs whether pi serialises `tool_reference` blocks at all).
 */
export interface CuratedModelCompat {
  /**
   * OpenAI Responses client-executed tool search (gpt-5.4+). With this set,
   * pi-ai (0.82+) splits tools loaded mid-session (marked by
   * `addedToolNames` on the tools_load toolResult) out of the request's
   * `tools` array and replays their definitions at the load point as
   * synthetic `tool_search_call`/`tool_search_output` input items with
   * `defer_loading: true` -- so a mid-session tools_load extends the prompt
   * instead of rewriting its head, preserving the prompt cache (the OpenAI
   * twin of Anthropic's tool-references mechanism). pi defaults this to
   * false and has no per-model detection; the catalogue row is the switch.
   */
  supportsToolSearch?: boolean;
  /**
   * Anthropic declared deferred tool universe. With this set, the agent's
   * whole permitted tool universe is declared in the request's `tools` array
   * from turn one, everything past the force-loaded kernel marked
   * `defer_loading: true` and carrying no `cache_control`, and that array is
   * never edited again for the life of the session. Discovery then happens
   * through the `tool_reference` blocks pi already emits from a tools_load
   * result, so a mid-session load extends the prompt instead of rewriting its
   * head and Anthropic stops reporting `tools_changed` (the Anthropic twin of
   * `supportsToolSearch` above; measured in
   * .local/next-stage/anthropic-deferred-tools-step1.md).
   *
   * OURS, not pi's: pi has no such input and derives deferral from the
   * transcript, so nothing in pi reads this. Our payload wrapper and live
   * attach do. A row without it keeps today's grow-the-array path, which is
   * why the flag is per row rather than a version regex.
   *
   * Off for Haiku 4.5 (it rejects client-side `tool_reference` blocks) and off
   * for every Vertex and Bedrock row: server-side tool search on Bedrock is
   * InvokeModel-only and our Bedrock path is Converse with native cachePoint
   * entries, so the mechanism does not carry over.
   */
  supportsDeferredToolUniverse?: boolean;
}

/**
 * Compat as PROJECTED to dispatch: the authored overrides above plus whatever
 * is derived from the row's capability grades. Deliberately NOT authorable --
 * `supportsTools` has exactly one declared home, `capabilities["tool-use"]`, so
 * a row cannot grade itself one way and set the wire flag the other.
 */
export type ProjectedModelCompat = CuratedModelCompat & {
  /**
   * False when the model cannot be given tools at all. It empties the whole
   * per-turn tool array in the runner, so it is a hard dispatch fact rather
   * than a routing preference -- see `capabilitiesDeclareNoToolUse`.
   */
  supportsTools?: boolean;
};

/**
 * The catalogue's declared answer to "can this model be given tools at all?".
 *
 * `tool-use: "unsupported"` is load-bearing, unlike the `native`/`limited`
 * grades either side of it, which only record route evidence. A model graded
 * unsupported gets an EMPTY tool array, so the chat stays online while every
 * tool answers "Tool <name> not found" -- the failure behind agency-agent#283.
 * Grading a row therefore both excludes it from tool-using fallback chains and
 * sets its dispatch compat, from this one declaration.
 *
 * Takes a loose record so the primed router catalogue (`ModelCapabilityGrade`)
 * and the curated rows (`CapabilityGrade`) can both ask.
 */
export function capabilitiesDeclareNoToolUse(capabilities: Partial<Record<string, string>> | undefined): boolean {
  return capabilities?.["tool-use"] === "unsupported";
}

/** Display metadata shared by every curated row. */
export interface CuratedModelMeta {
  /** Public release date, ISO YYYY-MM-DD. Drives picker sort + the date chip. */
  releasedAt?: string;
  /** One-liner (~6-10 words) shown under the model in the chat picker. */
  tagline?: string;
  /** 1-3 sentences shown in the expandable detail in the model adder. */
  description?: string;
  /** Relative token cost within this provider (see TokenUsageTier). */
  tokenUsage?: TokenUsageTier;
}

export interface CuratedModel extends CuratedModelMeta {
  id: string;
  name: string;
  /**
   * The provider's DEFAULT pick -- exactly one row per provider. The picker
   * shows it as "Recommended", and the implicit routing default leads with
   * it (then falls back to the first-non-specialised scan).
   */
  recommended?: boolean;
  /** Catalogue/display provider id (also the dispatch provider for registry rows). */
  provider: string;
  /** Dispatch adapter; absent = display/discovery-only (not registry-registerable). */
  api?: CuratedModelApi;
  /**
   * Opaque provider-native runtime defaults. The owning provider decides which
   * entries it understands and how they affect its request payload. Absence
   * leaves that provider's supported caching enabled at its own default.
   */
  params?: Record<string, unknown>;
  reasoning: boolean;
  /** Display superset; the dispatch projection strips "document". */
  input: Array<"text" | "image" | "document">;
  /**
   * Required whenever `api` is set: pi-ai's calculateCost reads
   * model.cost.input with NO guard, so an injected row without cost throws at
   * runtime ("Cannot read properties of undefined (reading 'input')").
   */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  capabilities?: Partial<Record<ModelRole, CapabilityGrade>>;
  /** Per-model effort surface; absent = derived from `reasoning` (see effortSpecForModel). */
  effort?: EffortSpec;
  /** Wire-level compat overrides forwarded onto pi-ai Model.compat (dispatch only). */
  compat?: CuratedModelCompat;
  /**
   * Model accepts mid-conversation `{"role": "system"}` messages inside
   * `messages` (Anthropic GA feature: Opus 4.8, Opus 5, Fable 5.1, Mythos 5.1
   * — NOT Sonnet 5 or the 4.6/4.7 line; unsupported ids 400). Read via
   * curatedSystemRoleMessages; the Anthropic wire wrapper promotes typed
   * system entries to the system role only when this is set.
   */
  systemRoleMessages?: boolean;
  /**
   * Model accepts a FORCED tool choice on the wire: Anthropic
   * `tool_choice: {"type":"any"}` or `{"type":"tool","name":...}`, and the
   * equivalent on other APIs.
   *
   * Absent means SUPPORTED, and that direction is deliberate. Nearly every
   * model accepts forcing, so a wrong `false` would silently downgrade every
   * caller's explicit `tool_choice` to "auto" across all providers, while a
   * wrong `true` surfaces as one visible 400 from the model that refuses.
   * Fail loud, not silent. This is the same opt-out shape as
   * `capabilitiesDeclareNoToolUse`, and the OPPOSITE of
   * `systemRoleMessages`, which is allowlist-shaped because sending an
   * unsupported system role is a hard 400 everywhere.
   *
   * Set `false` only where the provider documents the refusal. Claude Fable
   * 5.1 and Mythos 5.1 return 400 invalid_request_error.
   *
   * Read via `curatedSupportsForcedToolChoice`. Never re-derive this from a
   * model-id list in a consumer: provider-capability-parity.contract.test.ts
   * exists because exactly that drifted before.
   */
  forcedToolChoice?: boolean;
  /**
   * Tokenizer identity. Two models share a family if and only if a
   * prompt-token measurement taken on one is exact for the other. Thread size
   * is a function of (thread, model), not a scalar: the SAME bytes cost
   * different token counts on different families, so a measurement must never
   * cross a family boundary into a window check, a budget or a gauge.
   *
   * Anthropic split at Opus 4.7. Everything from 4.7 onward counts the same
   * text roughly 30% higher than the 4.6/4.5 line (vendor-documented range
   * 1.0x-1.35x; one Easy thread measured 1.44x). Anthropic's own migration
   * guidance says counts from a pre-4.7 model must not be reused to estimate
   * cost or context-window fit.
   *
   * Read via curatedTokenizerFamily, which defaults an absent value to the
   * provider id. That default fails SAFE: an unrecognized row shares a family
   * with nothing it has not been measured against. Set it explicitly on every
   * provider that ships more than one tokenizer, so a newly added row cannot
   * silently inherit a sibling's ratio.
   *
   * Background and consequences: planning/compaction/10-token-accounting.md.
   */
  tokenizerFamily?: string;
}

/** Display projection (provider catalog hooks / picker metadata). */
export interface CuratedModelEntry extends CuratedModelMeta {
  id: string;
  name: string;
  recommended?: boolean;
  provider: string;
  api?: CuratedModelApi;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<"text" | "image" | "document">;
  capabilities?: Partial<Record<ModelRole, CapabilityGrade>>;
  effort?: EffortSpec;
  /** Standard USD price per million tokens for the provider surface. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /**
   * Tokenizer identity (see CuratedModel.tokenizerFamily). Carried on the
   * DISPLAY projection because the picker needs it: a switch between families
   * cannot be size-checked in advance, so the UI warns instead of pretending
   * to know. Compare for equality only.
   */
  tokenizerFamily?: string;
}

/** Dispatch projection used by provider setup and per-run registry construction. */
export interface CuratedModelDefinition extends CuratedModelMeta {
  id: string;
  name: string;
  recommended?: boolean;
  api?: CuratedModelApi;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  capabilities?: Partial<Record<ModelRole, CapabilityGrade>>;
  effort?: EffortSpec;
  compat?: ProjectedModelCompat;
}

/**
 * The grades that ship on the wire. Two are DEFAULTED so consumers never have
 * to infer from a blank (the LLM model list and routing lists rely on
 * explicit tags):
 *   - `agentic` defaults to "native". A curated model is assumed able to
 *     drive agent loops UNLESS its row overrides `agentic: "limited"`. Every
 *     curated entry therefore carries an explicit agentic grade.
 *   - `vision` is derived: no image input => "unsupported".
 * Row-level `capabilities` override both defaults (e.g. Haiku's
 * `agentic: "limited"`, Qwen VL's `vision: "native"`).
 */
function effectiveCapabilities(m: CuratedModel): Partial<Record<ModelRole, CapabilityGrade>> {
  return {
    agentic: "native",
    ...(m.input.includes("image") ? {} : { vision: "unsupported" as const }),
    ...m.capabilities,
  };
}

/**
 * Authored compat plus the flags derived from capability grades, so dispatch
 * and the catalogue can never disagree about tool support. Returns undefined
 * when there is nothing to send, keeping rows that declare neither unchanged.
 */
function effectiveCompat(m: CuratedModel): ProjectedModelCompat | undefined {
  if (!capabilitiesDeclareNoToolUse(effectiveCapabilities(m))) {
    return m.compat;
  }
  return { ...m.compat, supportsTools: false };
}

/**
 * Generic effort surface for rows (and uncurated/discovered models) without an
 * explicit spec. Reasoning models get the base level list with a "medium"
 * platform default; non-reasoning models have no reasoning control at all.
 */
function derivedEffortSpec(reasoning: boolean | undefined): EffortSpec {
  return reasoning
    ? {
        levels: ["off", "minimal", "low", "medium", "high", "adaptive"],
        native: "off",
        default: "medium",
      }
    : { levels: ["off"], native: "off", default: "off" };
}

function effectiveEffortSpec(m: CuratedModel): EffortSpec {
  return m.effort ?? derivedEffortSpec(m.reasoning);
}

/**
 * THE STARTING-EFFORT POLICY, in code so a new model arriving inherits it
 * instead of relying on someone remembering (operator, 2026-08-21: "generally
 * all the models should have a slighly higher than average starting point
 * (we're agentic - it means customer jobs get done better)").
 *
 * A row starts at `high` -- one step above `medium`, the middle of the scale --
 * or at the highest rung it can express when it cannot express high. Never
 * invent a level a row does not advertise.
 *
 * `off` is an absence and `adaptive` is a delegation, so neither is a rung: a
 * row whose only levels are those has no floor and keeps whatever it declares.
 * Rows that DECLARE `adaptive` keep it on purpose -- adaptive is the provider
 * self-calibrating with more information than we have, so replacing it with a
 * fixed rung is a downgrade wearing an upgrade's clothes.
 *
 * The floor is a floor, not an assignment: a row that deliberately starts
 * HIGHER (Kimi K3 at max, GLM 5.2 at max) keeps its own value.
 */
export function platformEffortFloor(levels: readonly EffortLevel[]): EffortLevel | undefined {
  const ladder = [...levels]
    .filter((level) => level !== "off" && level !== "adaptive")
    .toSorted((a, b) => EFFORT_LEVEL_ORDER.indexOf(a) - EFFORT_LEVEL_ORDER.indexOf(b));
  if (ladder.length === 0) {
    return undefined;
  }
  return ladder.includes("high") ? "high" : ladder[ladder.length - 1];
}

/** True when a row starts at or above the platform floor (or keeps adaptive). */
export function meetsPlatformEffortFloor(spec: EffortSpec): boolean {
  if (spec.default === "adaptive") {
    return true;
  }
  const floor = platformEffortFloor(spec.levels);
  if (!floor) {
    return true;
  }
  return EFFORT_LEVEL_ORDER.indexOf(spec.default) >= EFFORT_LEVEL_ORDER.indexOf(floor);
}

export function toModelEntry(m: CuratedModel): CuratedModelEntry {
  return {
    id: m.id,
    name: m.name,
    recommended: m.recommended,
    provider: m.provider,
    api: m.api,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    reasoning: m.reasoning,
    input: m.input,
    capabilities: effectiveCapabilities(m),
    effort: effectiveEffortSpec(m),
    cost: m.cost,
    releasedAt: m.releasedAt,
    tagline: m.tagline,
    description: m.description,
    tokenUsage: m.tokenUsage,
    tokenizerFamily: m.tokenizerFamily,
  };
}

export function toModelDefinition(m: CuratedModel): CuratedModelDefinition {
  return {
    id: m.id,
    name: m.name,
    recommended: m.recommended,
    api: m.api,
    reasoning: m.reasoning,
    input: m.input.filter((v): v is "text" | "image" => v !== "document"),
    cost: m.cost,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    capabilities: effectiveCapabilities(m),
    effort: effectiveEffortSpec(m),
    compat: effectiveCompat(m),
    releasedAt: m.releasedAt,
    tagline: m.tagline,
    description: m.description,
    tokenUsage: m.tokenUsage,
  };
}

// ── Anthropic ───────────────────────────────────────────────────────────────
// Opus 5.5 is published at $4/$20 input/output with a 1M-token context.
// Sonnet 5 is $2/$10. Sonnet 4.6 and Haiku 4.5 use their
// published values.
// Fable 5.1 (Mythos-class, the tier above Opus) is published at $10/$50 in/out.
// Cache reads are 0.1x input EXCEPT Opus 5.5 ($0.20, 0.05x) and Fable 5.1,
// whose reads Anthropic cut to $0.25 (0.025x) at its 1 Sep 2026 release. Every
// curated Anthropic model uses the one-hour cache policy below, whose writes
// are 2x input.
// ORDER: the recommended Opus 5.5 leads, followed by Fable, Sonnet and
// Haiku. This is PRESENTATION only; `recommended` owns routing and
// provider defaults.
const ANTHROPIC: CuratedModel[] = [
  // Opus 5.5 replaced Opus 5 on 2026-09-22; the Opus 5 and Opus 4.8 rows were
  // dropped the same day as fully superseded (curation, not retirement:
  // Anthropic still serves both, so they are not in removed-models.ts and
  // stale pins repoint to this flagship). Sonnet 5 remains the Anthropic row
  // that can switch thinking off and accept a forced tool choice. It shares Fable 5.1's API shape rather than Opus 5's:
  // thinking is always on (no "off", no "minimal"; {type:"disabled"} and
  // budget mode both 400) and a forced tool choice 400s. Anthropic's API
  // default effort is medium; the platform floor still starts sessions at high.
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    recommended: true,
    provider: "anthropic",
    tokenizerFamily: ANTHROPIC_TOKENIZER_4_7_PLUS,
    api: "anthropic-messages",
    params: { cache_control: { type: "ephemeral", ttl: "1h" } },
    reasoning: true,
    input: ["text", "image", "document"],
    // $4/$20 in/out; cache reads $0.20 (0.05x); one-hour writes $8 (2x). Fast
    // mode ($8/$40, Claude API only, gated preview) is not expressible here.
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    // Declared deferred tool universe: mechanism detail on
    // CuratedModelCompat.supportsDeferredToolUniverse. Opus 5.5 is in
    // Anthropic's tool search model table.
    compat: { supportsDeferredToolUniverse: true },
    releasedAt: "2026-09-22",
    // "high" like every Opus: the budget picker must rank Sonnet below it.
    tokenUsage: "high",
    tagline: "Flagship Claude for long-running agentic coding and knowledge work",
    description:
      "Claude Opus 5.5 (22 Sep 2026): Anthropic's latest Opus, built for long-running agentic coding and knowledge work. Anthropic reports it performs at Fable 5.1's level on most work, ahead of it on agentic coding, knowledge work and computer use, and about 40% cheaper to run than Opus 5 on typical workloads. Sharper reading of charts, diagrams and screenshots. 1M-token context, 128K output, adaptive thinking always on. $4/$20 per 1M tokens with $0.20 cache reads.",
    capabilities: { coding: "native", reasoning: "native" },
    // Always-on adaptive thinking: depth via output_config.effort only; "low"
    // minimises, never disables. Fast mode is speed:"fast" on the Claude API.
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
      toggles: { fast: true },
      note: "Always thinks; reasoning cannot be switched off. Anthropic's own default effort is medium.",
    },
    systemRoleMessages: true,
    // Refuses a FORCED tool choice like Fable 5.1: tool_choice {"type":"any"}
    // and {"type":"tool","name":...} both 400. It takes tools normally, so
    // this must NEVER be graded tool-use: "unsupported".
    forcedToolChoice: false,
  },
  // Fable 5.1 replaced Fable 5.0 on 2026-09-01 (same $10/$50 in/out; cache
  // reads cut to $0.25). It is deliberately NOT `recommended`: 2.5x Opus 5.5
  // input/output pricing must not become the silent default. Fable remains
  // selectable and routable for work that earns it.
  {
    id: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    provider: "anthropic",
    tokenizerFamily: ANTHROPIC_TOKENIZER_4_7_PLUS,
    api: "anthropic-messages",
    params: { cache_control: { type: "ephemeral", ttl: "1h" } },
    reasoning: true,
    input: ["text", "image", "document"],
    cost: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 20 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    // Declared deferred tool universe: mechanism detail on
    // CuratedModelCompat.supportsDeferredToolUniverse.
    compat: { supportsDeferredToolUniverse: true },
    releasedAt: "2026-09-01",
    // "high" like Opus: 2.5x Opus 5.5 pricing must never win the budget picker.
    tokenUsage: "high",
    tagline: "Mythos-class Claude, at 2.5x Opus 5.5's price",
    description:
      "Claude Fable 5.1 (1 Sep 2026): Anthropic's most capable model, the Mythos-class tier above Opus. It extends Fable 5 at the same $10/$50 per 1M token pricing but cuts cache reads by 75% to $0.25, roughly 25% cheaper for typical workloads and up to about 45% cheaper for highly agentic, long-context loops. Stronger long-horizon agentic coding, multistep research and document, spreadsheet and slide work. 1M-token context, 128K output, adaptive thinking always on. 2.5x Opus 5.5's input/output price, and Anthropic reports Opus 5.5 matches it on most work, so route it at work that earns it.",
    // Graded for the coding + reasoning capability routes (coder + researcher
    // worker domains). Without this the row is invisible to curatedModelsForRole
    // -- capability roles do NOT default (only `agentic` does).
    capabilities: { coding: "native", reasoning: "native" },
    // Always-on adaptive thinking: {type:"disabled"} AND budget mode both 400.
    // Depth via output_config.effort only; "low" minimizes, never disables.
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
      note: "Always thinks — reasoning cannot be switched off.",
    },
    systemRoleMessages: true,
    // 5.1 refuses a FORCED tool choice: tool_choice {"type":"any"} and
    // {"type":"tool","name":...} both return 400. It takes tools normally and
    // uses them well, so this must NEVER be graded tool-use: "unsupported" --
    // that projects compat.supportsTools:false and would strand the most
    // capable row in the catalogue out of every tool-using route.
    forcedToolChoice: false,
  },
  {
    id: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    provider: "anthropic",
    tokenizerFamily: ANTHROPIC_TOKENIZER_4_7_PLUS,
    api: "anthropic-messages",
    params: { cache_control: { type: "ephemeral", ttl: "1h" } },
    reasoning: true,
    input: ["text", "image", "document"],
    // $2/$10 in/out (cacheRead 0.1x, one-hour cacheWrite 2x). Launched as an
    // introductory price through 31 Aug 2026; Anthropic then made it the
    // standard price and cancelled the scheduled rise to $3/$15.
    cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 4 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    // Declared deferred tool universe. Sonnet 5 appears in neither of
    // Anthropic's feature tables, so this row is on by measurement rather
    // than by documentation: it took defer_loading and client-side
    // tool_reference exactly as Opus 5 did in the step 1 probe
    // (.local/next-stage/anthropic-deferred-tools-step1.md).
    compat: { supportsDeferredToolUniverse: true },
    // 30 Jun 2026: sorts by date in the newest-first picker (below Fable 5.1). The recommended flagship is whichever row carries
    // recommended:true, not this one.
    releasedAt: "2026-06-30",
    tokenUsage: "average",
    tagline: "Best speed-to-intelligence Claude: near-Opus coding at Sonnet cost",
    description:
      "Claude Sonnet 5 (30 Jun 2026): the next-generation Sonnet, reaching near-Opus quality on coding and agentic work at mid-tier price. Adaptive thinking on by default with low-to-max effort, high-resolution vision, a 1M-token context and 128K output. $2/$10 per 1M tokens. Uses a new tokenizer that produces ~30% more tokens than Sonnet 4.6.",
    // Near-Opus coder and reasoner -- graded for both capability routes (coder +
    // researcher worker domains). Agentic, mid-tier cost.
    capabilities: { coding: "native", reasoning: "native" },
    // The one Claude that thinks BY DEFAULT when the param is omitted — "off"
    // must send an explicit {type:"disabled"}. First Sonnet with xhigh.
    effort: {
      levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
      note: "Thinking is on by default; off is an explicit opt-out.",
    },
  },
  {
    id: "claude-haiku-4-5-20251001",
    name: "Claude Haiku 4.5",
    provider: "anthropic",
    tokenizerFamily: ANTHROPIC_TOKENIZER_PRE_4_7,
    api: "anthropic-messages",
    params: { cache_control: { type: "ephemeral", ttl: "1h" } },
    reasoning: true,
    input: ["text", "image", "document"],
    cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 },
    contextWindow: 200_000,
    maxTokens: 64_000,
    releasedAt: "2025-10-15",
    // NO compat.supportsDeferredToolUniverse, deliberately: Haiku rejects
    // client-side tool_reference blocks, which is also why pi's own
    // defaultSupportsToolReferences excludes it. It keeps today's path.
    tokenUsage: "low",
    tagline: "Fastest, cheapest Claude; near-frontier quality",
    description:
      "Haiku 4.5 (15 Oct 2025): around 4-5x faster than Sonnet 4.5 at a fraction of the cost, while reaching about 90% of Sonnet 4.5's agentic-coding quality. 200k-token context, priced $1/$5. Ideal for high-volume, latency-sensitive work.",
    // The reference non-agentic row: cheap and fast for plain chat and raw
    // passthrough completions (Fold etc.), but weak in tool-heavy agent
    // loops and deep reasoning -- so NOT agentic. Pickers warn; the implicit
    // routing default skips it.
    capabilities: {
      agentic: "limited",
      "tool-use": "limited",
      reasoning: "limited",
      chat: "native",
      passthrough: "native",
    },
    // Legacy budget_tokens thinking only (1024+): no adaptive mode, no
    // output_config.effort (both unsupported on Haiku 4.5).
    effort: {
      levels: ["off", "minimal", "low", "medium", "high"],
      native: "off",
      default: "high",
      note: "Budget-based thinking only.",
    },
  },
];

// ── OpenAI (direct API) ─────────────────────────────────────────────────────
// api "openai-responses" explicitly (matches bundled openai-provider's
// normalizeOpenAITransport rewrite). Standard short-context prices are stored
// here. The flat cost shape cannot represent OpenAI's higher >272K rates, so
// those requests remain an estimate (2x input, 1.5x output for the whole call).
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
const OPENAI_LARGE_CONTEXT = 1_050_000;
const OPENAI_LARGE_MAX = 128_000;

const OPENAI_API_COSTS = {
  // Standard tier. The published Batch and Flex tiers are half of these and the
  // Fast tier is double, but the flat shape holds one rate, so the durable
  // standard rate is what the row carries. No cache-write fee is published for
  // this model, hence 0 rather than the 5.6 line's 1.25x.
  "gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 0 },
  // GPT-6 Sol and Luna (22 Sep 2026): cache writes are published at 1.25x input.
  "gpt-6-sol": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-5.5-pro": { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
  "gpt-5.4-pro": { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 },
} as const satisfies Record<string, NonNullable<CuratedModel["cost"]>>;

const openaiRow = (id: string, name: string, large: boolean, meta: CuratedModelMeta): CuratedModel => ({
  tokenizerFamily: OPENAI_TOKENIZER_O200K,
  id,
  name,
  provider: "openai",
  api: "openai-responses",
  reasoning: true,
  input: ["text", "image"],
  cost: {
    ...(OPENAI_API_COSTS[id as keyof typeof OPENAI_API_COSTS] ?? ZERO_COST),
  },
  // tool_search / defer_loading is a gpt-5.4+ Responses feature, and every
  // current row built here is gpt-5.4+ (pre-5.4 ids are retired), so the
  // builder sets it. A pre-5.4 row must override compat (see DISABLED
  // gpt-5.3). Mechanism detail: CuratedModelCompat.supportsToolSearch.
  compat: { supportsToolSearch: true },
  ...(large ? { contextWindow: OPENAI_LARGE_CONTEXT, maxTokens: OPENAI_LARGE_MAX } : {}),
  ...meta,
});

// Effort facts per model: planning/models/effort-control-research.md. "off" rides the
// Responses API's reasoning effort "none" (the 5.4/5.5 era has no "minimal").
// gpt-5.4-family models default to NO reasoning natively; gpt-5.5 defaults to
// medium and self-calibrates. Pro tiers floor at medium. "fast" = the priority
// service tier (where offered); "verbosity" = text.verbosity.
const OPENAI: CuratedModel[] = [
  // Deliberately NOT `recommended`: gpt-6-sol is. Astra is 5x GPT-6 Sol's
  // price, so it must not become the silent default for every session. It stays selectable and routable for work that
  // earns it, which is the same treatment Fable 5.1 gets on the Anthropic side.
  {
    ...openaiRow("gpt-6-astra", "GPT-6 Astra", true, {
      releasedAt: "2026-09-03",
      tokenUsage: "high",
      tagline: "OpenAI's GPT-6 frontier tier, at 5x GPT-6 Sol's price",
      description:
        "GPT-6 Astra (3 Sep 2026): OpenAI's first GPT-6 model and a generational step above the GPT-5.6 line for the hardest reasoning, coding and agentic work. 1.05M-token context (922k of it input), 128k-token output cap, and reasoning effort from low through max that cannot be switched off. At $10/$50 per 1M tokens it is five times GPT-6 Sol, so route it at work that earns it. Rollout is phased and began with OpenAI's cybersecurity access programme, so an account outside it may not resolve the id yet.",
    }),
    capabilities: { coding: "native" },
    // TOKENISER UNVERIFIED. This row inherits o200k from openaiRow because the
    // repo's position is that OpenAI ships one tokeniser, but GPT-6 is a new
    // generation and neither the model page nor the pricing page names an
    // encoding. Nothing free settles it: a model list cannot, and only a token
    // count of identical text on this model and gpt-5.6 can. Left shared rather
    // than split on a guess, because inventing a family is as unevidenced as
    // inheriting one -- but if a count disagrees, add a NEW family constant
    // (never edit o200k) and move this row to it. A wrong family silently
    // corrupts window checks and compaction budgets, which is why this is
    // written down rather than assumed.
    //
    // AVAILABILITY on our own account is also unproven. Astra's rollout began
    // with OpenAI's cybersecurity access programme, and no probe has confirmed
    // the id resolves for us; a models-list sighting on mai was this very row
    // read back, not discovery. The description says as much for operators.
    //
    // No "off": the Responses API exposes low through max for this model with
    // no "none", so reasoning cannot be disabled. `native` is OpenAI's
    // conventional reasoning default, NOT a documented one -- the model page
    // lists the supported values but never states the default. Correct it if a
    // measurement disagrees.
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true },
    },
  },
  // GPT-6 Sol and Luna (22 Sep 2026) bring Astra's advances to cheaper tiers
  // and superseded the whole GPT-5.6 line on this surface on 2026-09-23 (Sol
  // and Terra -> gpt-6-sol, Luna -> gpt-6-luna, as Codex's own catalogue maps
  // them; see SUPERSEDED). There is no GPT-6 Terra. Unlike Astra, both accept
  // reasoning effort "none".
  // Tokeniser inherits o200k unverified, exactly as Astra's note above says.
  {
    ...openaiRow("gpt-6-sol", "GPT-6 Sol", true, {
      releasedAt: "2026-09-22",
      tokenUsage: "average",
      tagline: "Workhorse GPT-6 for coding and everyday work",
      description:
        "GPT-6 Sol (22 Sep 2026): built for complex coding and agentic workflows, bringing much of GPT-6 Astra's strengths into a faster, cheaper model. OpenAI reports about half as many mistakes as GPT-5.6 Sol, with stronger factual reliability and clearer communication. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from none through max. $2/$10 per 1M tokens.",
    }),
    // The OpenAI API default since 2026-09-23 (operator ruling), replacing
    // GPT-5.6 Terra: cheaper than Terra and the successor to the whole 5.6 line.
    recommended: true,
    capabilities: { coding: "native" },
    effort: {
      levels: ["off", "low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true, verbosity: true },
    },
  },
  {
    ...openaiRow("gpt-6-luna", "GPT-6 Luna", true, {
      releasedAt: "2026-09-22",
      tokenUsage: "low",
      tagline: "OpenAI's most efficient model for high-volume work",
      description:
        "GPT-6 Luna (22 Sep 2026): OpenAI's most efficient model for focused, high-volume tasks such as summarisation, extraction and focused coding, built on GPT-6 Astra's advances. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from none through max. $0.10/$0.50 per 1M tokens.",
    }),
    capabilities: { coding: "native" },
    effort: {
      levels: ["off", "low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true, verbosity: true },
    },
  },
  {
    ...openaiRow("gpt-5.5-pro", "GPT-5.5 Pro", true, {
      releasedAt: "2026-04-23",
      tokenUsage: "high",
      tagline: "Highest-effort GPT-5.5 for the hardest problems",
      description:
        "GPT-5.5 Pro (23 Apr 2026): the maximum-capability GPT-5.5 tier for ChatGPT Pro and Enterprise, tuned for the most demanding reasoning, mathematics and research.",
    }),
    effort: {
      levels: ["medium", "high", "xhigh"],
      native: "high",
      default: "high",
      note: "Reasoning floor is medium; responses can take minutes.",
    },
  },
  // The whole GPT-5.4 family is retired (operator decision 2026-08-16). Bare
  // GPT-5.5 was dropped on both surfaces on 2026-09-23 as superseded by GPT-6
  // Sol: curation, not retirement, since the API still serves it (ChatGPT and
  // Codex retire it on 14 Oct 2026), so it is not in removed-models.ts and
  // stale pins repoint to the flagship. GPT-5.5 Pro stays as the only Pro tier
  // on the API.
  // Image-generation specialist (gpt-image-1). Display-only like the Google
  // image rows: NO `api`/`cost`, so toRegistryModels drops it from chat
  // dispatch and `chat: "unsupported"` gates it out of chat selection. This is
  // the id the image_generate OpenAI adapter sends to the /images API; surfaced
  // here so the Images selector can pick it once OpenAI is connected.
  {
    id: "gpt-image-1",
    name: "GPT Image 1",
    provider: "openai",
    reasoning: false,
    input: ["text"],
    releasedAt: "2025-04-23",
    tokenUsage: "average",
    tagline: "OpenAI image generation",
    description:
      "gpt-image-1: OpenAI's natively multimodal image generation model. An image-generation specialist -- it does not chat or drive agent loops.",
    capabilities: {
      agentic: "limited",
      image: "native",
      chat: "unsupported",
      "tool-use": "unsupported",
    },
  },
];

// ── OpenAI Codex (ChatGPT OAuth) ────────────────────────────────────────────
// contextWindow here is the INPUT window and maxTokens the reserved output.
// The builder's 272K default is GPT-5.5's Codex input window (400K total =
// 272K input + 128K output, openai/codex#19409, #19319), kept as the floor for
// a row that declares nothing; every current row sets its own.
// gpt-5.3-codex was withdrawn by OpenAI (see runtime/src/catalog/removed-models.ts):
// do NOT re-add it -- it no longer resolves, and the boot model-routing
// scanner strips withdrawn ids from injected definitions.
const CODEX_CONTEXT_TOKENS = 272_000;
const CODEX_MAX_TOKENS = 128_000;

const codexRow = (id: string, name: string, meta: CuratedModelMeta): CuratedModel => ({
  tokenizerFamily: OPENAI_TOKENIZER_O200K,
  id,
  name,
  provider: "openai-codex",
  api: "openai-codex-responses",
  reasoning: true,
  input: ["text", "image"],
  cost: { ...ZERO_COST },
  contextWindow: CODEX_CONTEXT_TOKENS,
  maxTokens: CODEX_MAX_TOKENS,
  // Same gpt-5.4+ tool_search gate as openaiRow above: every codex row is
  // gpt-5.6+. NOTE the codex transport (chatgpt.com backend) has not yet been
  // live-probed with defer_loading -- if the backend rejects it, drop this
  // here first. Mechanism detail: CuratedModelCompat.supportsToolSearch.
  compat: { supportsToolSearch: true },
  ...meta,
  // Codex models are strong coders, so they feed the `coding` capability route.
  // This is not a coding-only restriction: effectiveCapabilities also projects
  // `agentic: "native"`, the general autonomous-work signal, unless overridden.
  capabilities: { coding: "native" },
  // Floor ladder from GPT-5.5 on this surface: low..xhigh, no "none"
  // (per-account truth: GET /backend-api/codex/models supported_reasoning_levels).
  // Every current row overrides it with low..max. "fast" = service_tier
  // "priority" (1.5x speed at 2-2.5x credit burn, Plus/Pro).
  effort: {
    levels: ["low", "medium", "high", "xhigh"],
    native: "medium",
    default: "high",
    toggles: { fast: true, verbosity: true },
  },
});

// NOTE: no `gpt-*-codex` coding variants here -- they do not resolve for
// ChatGPT-subscription accounts on this surface (tried 2026-06-12), and
// gpt-5.3-codex is withdrawn outright (runtime/src/catalog/removed-models.ts).
//
// GPT-5.6 (public 9 Jul 2026) ships on both direct OpenAI and this surface as
// three tiers: gpt-5.6-sol / -terra / -luna (there is no bare "gpt-5.6"
// slug). The direct API ids above and these per-account Codex ids were both
// verified live on 2026-07-14. Codex capability details come from:
//   GET https://chatgpt.com/backend-api/codex/models?client_version=<x.y.z>
//   (Bearer <ChatGPT OAuth access> + chatgpt-account-id; the client_version
//   query param is REQUIRED -- omitting it is a 400, not an auth failure).
// Every tier serves low through max. Input window 372k (vs 5.5's 272k), same
// 128k reserved output. Codex's separate Ultra mode is not a model reasoning
// effort and must not appear in this catalogue.
// gpt-5.6-terra is the codex `recommended` default (operator decision
// 2026-07-12). The coding harness runs `npx -y @agentclientprotocol/codex-acp`
// (unpinned, so latest: 1.13.1 on 2026-09-23). Older adapters rejected the 5.6
// ids, which is why live instances were given an operator route
// `harness:codex -> openai-codex/gpt-5.5`; that model left this catalogue on
// 2026-09-23 and retires from Codex on 14 Oct 2026, so any such route must move
// to a curated id (the chat/dispatch path is unaffected: the runtime's
// openai-codex-responses adapter talks to the backend directly).
const CODEX_56_CONTEXT_TOKENS = 372_000;

const CODEX: CuratedModel[] = [
  // GPT-6 Astra on the ChatGPT subscription surface (operator request,
  // 2026-09-04: the subscription is what mai runs on). Deliberately NOT
  // `recommended`: gpt-5.6-terra keeps the codex default. This tier burns
  // subscription credit fastest and its rollout is plan-gated and phased, so
  // it must not become the silent default for every session.
  //
  // Evidence is first-party but not live. OpenAI's Help Center puts Astra on
  // Pro, Business and Enterprise plans "in Chat, ChatGPT Work and Codex as it
  // rolls out", and the Codex changelog adds gpt-6-astra as a configurable
  // model (same slug as the API, not a -codex variant). The per-account
  // authority, GET /backend-api/codex/models, was not queried: mai's OAuth
  // profiles are vault-managed and were not resolved for a read-only probe.
  {
    ...codexRow("gpt-6-astra", "GPT-6 Astra", {
      releasedAt: "2026-09-03",
      tokenUsage: "high",
      tagline: "GPT-6 frontier tier on the ChatGPT subscription",
      description:
        "GPT-6 Astra (3 Sep 2026) on the ChatGPT subscription surface: OpenAI's first GPT-6 model, a generational step above the GPT-5.6 tiers for the hardest reasoning, coding and agentic work. Plan-gated: confirmed for Pro, Business and Enterprise plans, and OpenAI's own pages disagree on Plus. The rollout is phased over days, so an eligible account may not see it immediately. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
    }),
    // The served input window on THIS surface is unverified for this model.
    // The API serves 1.05M (922k input), but ChatGPT reserves differently:
    // 5.5 gets 272k and 5.6 gets 372k against that same 1.05M API window. Held
    // at the 5.6 window as the conservative floor, because under-using context
    // costs capacity while over-stating it fails turns. Raise it only on a
    // live /backend-api/codex/models reading for an eligible account.
    contextWindow: CODEX_56_CONTEXT_TOKENS,
    // Mirrors the API ladder: low through max with no "off", since reasoning
    // cannot be disabled on this model. `native` is OpenAI's conventional
    // default rather than a documented account default. The Codex changelog
    // confirms a Fast tier for Astra ("2x speed, increased usage").
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true },
    },
  },
  // GPT-6 Sol and Luna on the ChatGPT subscription (22 Sep 2026). Evidence is
  // first-party but not live: the Codex changelog and models page, plus the
  // Codex CLI's bundled catalogue (codex-rs/models-manager/models.json), which
  // lists both at low through max with a medium account default and a Fast
  // tier ("priority", 1.5x speed). Ultra is a subagent mode, not an effort.
  // The window follows the GPT-5.6 rows: the bundled catalogue now reads
  // 272k by default and 872k at most for the whole GPT-6 and 5.6 line, which
  // disagrees with the 372k measured live in July, and only a live
  // /backend-api/codex/models reading can settle it.
  {
    ...codexRow("gpt-6-sol", "GPT-6 Sol", {
      releasedAt: "2026-09-22",
      tokenUsage: "average",
      tagline: "Workhorse GPT-6 for coding and everyday work",
      description:
        "GPT-6 Sol (22 Sep 2026) on the ChatGPT subscription surface: built for complex coding and agentic workflows, with stronger factual reliability and clearer communication than GPT-5.6 Sol. On Plus, Pro, Business, Enterprise and Edu plans in ChatGPT Work and Codex, rolling out, and Enterprise administrators must enable it. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
    }),
    contextWindow: CODEX_56_CONTEXT_TOKENS,
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true, verbosity: true },
    },
  },
  {
    ...codexRow("gpt-6-luna", "GPT-6 Luna", {
      releasedAt: "2026-09-22",
      tokenUsage: "low",
      tagline: "Most efficient GPT-6 for focused, high-volume work",
      description:
        "GPT-6 Luna (22 Sep 2026) on the ChatGPT subscription surface: OpenAI's most efficient model for focused, high-volume tasks, including summarisation, extraction and focused coding. On Plus, Pro, Business, Enterprise and Edu plans in ChatGPT Work and Codex, and in the desktop app for Free and Go. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
    }),
    contextWindow: CODEX_56_CONTEXT_TOKENS,
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true, verbosity: true },
    },
  },
  {
    ...codexRow("gpt-5.6-sol", "GPT-5.6 Sol", {
      releasedAt: "2026-07-09",
      tokenUsage: "high",
      tagline: "Frontier GPT-5.6 tier: deepest reasoning and agentic coding",
      description:
        "GPT-5.6 Sol (9 Jul 2026): the most capable GPT-5.6 tier -- OpenAI's latest frontier agentic coding model. 372k-token input window on the ChatGPT surface, with reasoning effort from low through max. Account default effort is low.",
    }),
    contextWindow: CODEX_56_CONTEXT_TOKENS,
    // Account default_reasoning_level: low.
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      native: "low",
      default: "high",
      toggles: { fast: true, verbosity: true },
    },
  },
  {
    // The codex flagship/default (operator decision 2026-07-12): Terra, the
    // balanced middle ground for general agentic work. `recommended` drives
    // the picker badge, flagshipForProvider, and the coding-harness default;
    // the coding-harness (acpx) path is guarded on live instances by a
    // harness:codex route while the codex-acp adapter lacked the 5.6 ids.
    recommended: true,
    ...codexRow("gpt-5.6-terra", "GPT-5.6 Terra", {
      releasedAt: "2026-07-09",
      tokenUsage: "average",
      tagline: "Balanced GPT-5.6 tier for everyday agentic work",
      description:
        "GPT-5.6 Terra (9 Jul 2026): the balanced GPT-5.6 tier for everyday agentic work -- between Sol's depth and Luna's speed. 372k-token input window, with reasoning effort from low through max. Account default effort is medium.",
    }),
    contextWindow: CODEX_56_CONTEXT_TOKENS,
    // Same ladder as Sol; account default_reasoning_level: medium.
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true, verbosity: true },
    },
  },
  {
    ...codexRow("gpt-5.6-luna", "GPT-5.6 Luna", {
      releasedAt: "2026-07-09",
      tokenUsage: "low",
      tagline: "Fastest GPT-5.6 tier; speed-first everyday coding",
      description:
        "GPT-5.6 Luna (9 Jul 2026): the speed-first GPT-5.6 tier for fast, high-volume agentic work. 372k-token input window, with reasoning effort from low through max. Account default effort is medium.",
    }),
    contextWindow: CODEX_56_CONTEXT_TOKENS,
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max"],
      native: "medium",
      default: "high",
      toggles: { fast: true, verbosity: true },
    },
  },
  // Image-generation specialist on the ChatGPT subscription. Display-only in the
  // same way as gpt-image-1 above (no `api`/`cost`, `chat: "unsupported"`), so it
  // reaches the Images selector without ever entering chat dispatch.
  //
  // This is the SAME model the paid Images API serves, reached down a different
  // road: the codex image adapter spends the connected ChatGPT plan's quota via
  // OAuth, where the `openai` row spends API credits. Surfaced here so connecting
  // ChatGPT alone makes the provider image-capable. Verified live 2026-08-13.
  {
    id: "gpt-image-2",
    name: "GPT Image 2",
    provider: "openai-codex",
    reasoning: false,
    input: ["text", "image"],
    releasedAt: "2026-04-21",
    tokenUsage: "average",
    tagline: "ChatGPT-subscription image generation",
    description:
      "gpt-image-2: OpenAI's image generation model, billed to the connected ChatGPT plan's quota rather than API credits. Supports reference-image edits. An image-generation specialist -- it does not chat or drive agent loops. The ChatGPT surface serves a fixed size and quality: size, aspect-ratio and resolution overrides are not honoured.",
    capabilities: {
      agentic: "limited",
      image: "native",
      chat: "unsupported",
      "tool-use": "unsupported",
    },
  },
];

// ── xAI (display/discovery-only; dispatch via the bundled xai provider) ─────
// Current xAI chat models verified against the live /v1/models API. The EU
// account serves 4.3 and the dated 4.20 reasoning/non-reasoning variants, but
// still does not serve 4.5. The 4.20 multi-agent beta is intentionally absent:
// it requires the Responses API while this provider dispatches through the
// OpenAI-compatible Chat Completions adapter.
// Prices below are the published base rates. xAI charges 2x for all token
// types when a request exceeds 200k input tokens; the flat cost schema cannot
// represent that request-level tier.
// xAI (Grok). Dispatch flows through the bundled xai provider extension
// (runtime/extensions/xai -- OAuth subscription auth, openai-completions
// adapter at https://api.x.ai/v1). These rows ALSO register into the per-run
// registry (register-curated-providers.ts, gated on a xai credential) so the
// SAME registry drives both display and registry.find dispatch -- no augment
// hook, no exception. `api` + `cost` are what make a row registerable; the
// values mirror the extension's connection (api.x.ai/v1, openai-completions).
const XAI: CuratedModel[] = [
  {
    // grok-4.6 (public Aug 2026): a post-training upgrade of the 1.5T V9 base
    // shared with grok-4.5 -- xAI reports a meaningful agentic-coding, reasoning
    // and instruction-following gain over 4.5. Specs confirmed against x.ai's
    // public model docs (docs.x.ai/docs/models, 2026-08-12): 500k context, $2/$6
    // per 1M at standard context, doubling to $4/$12 above a 200k-token
    // long-context band (the flat cost shape holds the standard rate; the band
    // is documented, not encodable -- models-runbook). The recommended xai
    // default as of 2026-08-12 (operator decision), replacing grok-4.3 (removed).
    id: "grok-4.6",
    name: "Grok 4.6",
    recommended: true,
    provider: "xai",
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    contextWindow: 500_000,
    maxTokens: 64_000,
    releasedAt: "2026-08-07",
    tokenUsage: "average",
    tagline: "xAI's latest Grok — a coding and agentic upgrade over 4.5",
    description:
      "Grok 4.6 (Aug 2026): xAI's latest Grok, a post-training upgrade of the same 1.5T-parameter V9 foundation as Grok 4.5, tuned for stronger agentic coding, reasoning and instruction following. 500k-token context and text-plus-image input, $2/$6 per 1M in/out at standard context (xAI doubles the rate above a 200k long-context band).",
    capabilities: { "tool-use": "native", coding: "native" },
    effort: {
      levels: ["low", "medium", "high"],
      native: "high",
      default: "high",
      toggles: { fast: true },
    },
  },
  {
    id: "grok-4.5",
    name: "Grok 4.5",
    // Not the default -- grok-4.6 is the recommended xai flagship. grok-4.5 stays
    // as a selectable sibling at the same 500k / $2/$6 tier, one release behind.
    provider: "xai",
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    // Per https://docs.x.ai/developers/models/grok-4.5: 500k context, text+image,
    // $2 in / $6 out / $0.50 cached input per MTok (no separate cache-write rate).
    cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    contextWindow: 500_000,
    maxTokens: 64_000,
    releasedAt: "2026-07-08",
    tokenUsage: "average",
    tagline: "xAI's Opus-class flagship: fastest, most intelligent Grok",
    description:
      "Grok 4.5 (8 Jul 2026): xAI's flagship for coding, agentic tasks and knowledge work. 500k-token context, text-plus-image input, $2/$6 in/out ($0.50 cached input). It unifies the frontier and Grok Build coding lines (aliases grok-4.5-latest and grok-build-latest) and is the default in Grok Build.",
    // Opus-class flagship and the coding successor to grok-build-0.1.
    capabilities: { "tool-use": "native", coding: "native" },
    // xAI publishes low|medium|high; reasoning cannot be disabled and the
    // provider default is high. Easy starts fresh sessions at medium.
    effort: {
      levels: ["low", "medium", "high"],
      native: "high",
      default: "high",
      toggles: { fast: true },
    },
  },
  {
    id: "grok-4.20-0309-reasoning",
    name: "Grok 4.20 Reasoning",
    provider: "xai",
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    releasedAt: "2026-04-07",
    tokenUsage: "average",
    tagline: "Fast, low-hallucination agentic model with fixed reasoning",
    description:
      "Grok 4.20 Reasoning (7 Apr 2026): the reasoning variant of xAI's fast, prompt-adherent 1M-context model, with text-plus-image input, structured outputs and agentic function calling. This exact dated id is served to the configured EU account.",
    capabilities: { "tool-use": "native" },
    effort: {
      levels: ["adaptive"],
      native: "adaptive",
      default: "adaptive",
      adaptive: true,
      note: "Reasoning variant; use the separate non-reasoning model to disable thinking.",
    },
  },
  {
    id: "grok-4.20-0309-non-reasoning",
    name: "Grok 4.20 Non-Reasoning",
    provider: "xai",
    api: "openai-completions",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    releasedAt: "2026-04-07",
    tokenUsage: "low",
    tagline: "Fast 1M-context Grok 4.20 without reasoning latency",
    description:
      "Grok 4.20 Non-Reasoning (7 Apr 2026): the low-latency variant of xAI's prompt-adherent 1M-context model, with text-plus-image input, structured outputs and function calling but no reasoning pass.",
    capabilities: {
      agentic: "limited",
      "tool-use": "native",
      reasoning: "limited",
      chat: "native",
    },
  },
  {
    id: "grok-build-0.1",
    name: "Grok Build 0.1",
    provider: "xai",
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.2, cacheWrite: 0 },
    contextWindow: 256_000,
    maxTokens: 64_000,
    releasedAt: "2026-05-29",
    tokenUsage: "average",
    tagline: "xAI's coding model behind the Grok Build agent",
    description:
      "grok-build-0.1 (29 May 2026): the public-beta API coding model powering xAI's Grok Build terminal agent. 256k-token context, text-plus-image input, 70.8% on SWE-Bench Verified. Tuned for software engineering and complex build tasks.",
    // Build-focused model: a strong coder, but sluggish with tools and so
    // NOT an agentic driver here (operator-confirmed 2026-06-12).
    capabilities: { agentic: "limited", "tool-use": "limited", coding: "native" },
    // Always-on baked-in reasoning; reasoning_effort is for the reasoning grok
    // chat models (4.5/4.6), not this build model — never
    // send the param here.
    effort: {
      levels: ["adaptive"],
      native: "adaptive",
      default: "adaptive",
      adaptive: true,
      note: "Always-on reasoning — not adjustable.",
    },
  },
  // image rows: NO `api`/`cost` (same shape as openai/gpt-image-1), so they
  // never enter chat dispatch and `chat: "unsupported"` gates them out of chat
  // selection. These are the ids the image_generate xai adapter
  // (extensions/xai/image-generation-provider.ts) sends to
  // api.x.ai/v1/images/generations; surfaced here so the Images selector and
  // curatedImageGenerationChain() see xAI once it is connected. Ids and
  // per-image prices per docs.x.ai/developers/models (read 2026-09-05); xAI
  // recommends 2.0, so it leads. Release dates are not published there, so
  // `releasedAt` stays absent rather than guessed.
  {
    id: "grok-imagine-image-2.0",
    name: "Grok Imagine Image 2.0",
    provider: "xai",
    reasoning: false,
    input: ["text"],
    tokenUsage: "average",
    tagline: "xAI's recommended image generation model",
    description:
      "grok-imagine-image-2.0: xAI's current Grok Imagine image model and the one xAI recommends, billed $0.04 per image. Takes aspect ratio and 1K/2K resolution. An image-generation specialist -- it does not chat or drive agent loops.",
    capabilities: {
      agentic: "limited",
      image: "native",
      chat: "unsupported",
      "tool-use": "unsupported",
    },
  },
  {
    id: "grok-imagine-image-quality",
    name: "Grok Imagine Image Quality",
    provider: "xai",
    reasoning: false,
    input: ["text"],
    tokenUsage: "high",
    tagline: "Highest-quality Grok Imagine output",
    description:
      "grok-imagine-image-quality: the highest-quality Grok Imagine tier, billed $0.05 per image. Takes aspect ratio and 1K/2K resolution. An image-generation specialist -- it does not chat or drive agent loops.",
    capabilities: {
      agentic: "limited",
      image: "native",
      chat: "unsupported",
      "tool-use": "unsupported",
    },
  },
  {
    id: "grok-imagine-image",
    name: "Grok Imagine Image",
    provider: "xai",
    reasoning: false,
    input: ["text"],
    tokenUsage: "low",
    tagline: "Cheapest Grok Imagine tier",
    description:
      "grok-imagine-image: the base Grok Imagine image model, billed $0.02 per image. Takes aspect ratio and 1K/2K resolution. An image-generation specialist -- it does not chat or drive agent loops.",
    capabilities: {
      agentic: "limited",
      image: "native",
      chat: "unsupported",
      "tool-use": "unsupported",
    },
  },
];

// ── Google / Gemini (curated; registry dispatch when keyed) ─────────────────
// Google's live /models API returns the full catalogue (older 1.5/2.x,
// preview snapshots, ...); everything outside these rows is suppressed.
// `google-vertex` is intentionally NOT curated here -- it is gated by the UI
// GCP toggle.
//
// Dispatchability: rows with a `cost` get `api: "google-generative-ai"` and
// register into the per-run registry when a Google credential exists. A
// display-only chat row would be selectable but fail registry resolution.
// The image + Live-Translate rows stay display-only (no api): they cannot
// serve normal chat dispatch at all, and carry `chat: "unsupported"` so the
// pickers can gate them out of chat selection.
const googleRow = (
  id: string,
  name: string,
  meta: CuratedModelMeta & { tokenUsage?: CuratedModel["tokenUsage"] },
  capabilities?: CuratedModel["capabilities"],
  recommended?: boolean,
  /** USD per 1M tokens; presence makes the row dispatch-injectable. */
  cost?: CuratedModel["cost"],
): CuratedModel => ({
  id,
  name,
  provider: "google",
  ...(cost ? { api: "google-generative-ai" as const, cost } : {}),
  reasoning: true,
  input: ["text", "image", "document"],
  contextWindow: 1_000_000,
  maxTokens: 65_536,
  capabilities,
  ...(recommended ? { recommended: true } : {}),
  ...meta,
});

// Verified against https://ai.google.dev/gemini-api/docs/models (2026-07-26):
// Gemini 3.6 Flash and 3.5 Flash-Lite are the current stable Flash models.
// Gemini 3.1 Flash-Lite and Gemini 3 Flash preview remain separately curated.
// Gemini 3.x effort = thinking_level (no true off anywhere in the generation;
// "high" is dynamic thinking). Per-model level sets + provider defaults are
// verified in planning/models/effort-control-research.md.
const GOOGLE: CuratedModel[] = [
  // The Google default from 2026-09-04 (operator decision). Identical pricing
  // to 3.7 Flash, so the promotion costs nothing: it is a newer generation at
  // the same rate, which is the case where moving the default is free.
  {
    ...googleRow(
      "gemini-3.8-flash",
      "Gemini 3.8 Flash",
      {
        releasedAt: "2026-09-02",
        tokenUsage: "average",
        tagline: "Google's newest Flash generation, tuned for long-horizon agents",
        description:
          "Gemini 3.8 Flash (GA 2 Sep 2026): Google's newest Flash generation, tuned for long-horizon coding and autonomous agents. 1M-token context, 64K output, thinking, function calling and text, image, audio, video and PDF input. Standard $1.50/$7.50 per 1M in/out (introductory $0.75/$3.75 through 31 Dec 2026). Thinking runs low, medium or high: unlike 3.7 Flash there is no minimal tier.",
      },
      { coding: "native", "tool-use": "native" },
      true,
      // The DURABLE standard rate, not the promotional one. Google's
      // introductory pricing ($0.75/$3.75, cache $0.075) runs only to 31 Dec
      // 2026 and then doubles to these figures, and the flat cost shape cannot
      // express a dated tier, so the row carries the rate that outlives the
      // promotion and the description states both. Same treatment as 3.7 Flash.
      { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
    ),
    // No "minimal" and no "adaptive": Google documents low, medium and high
    // only for this model, with medium as the provider default. 3.7 Flash's
    // ladder is deliberately NOT copied here.
    effort: {
      levels: ["low", "medium", "high"],
      native: "medium",
      default: "high",
    },
  },
  {
    ...googleRow(
      "gemini-3.7-flash",
      "Gemini 3.7 Flash",
      {
        releasedAt: "2026-08-13",
        tokenUsage: "average",
        // "most intelligent" retired when 3.8 Flash took the default.
        tagline: "Previous Flash workhorse, retained for pinning and fallback",
        description:
          "Gemini 3.7 Flash (GA 13 Aug 2026): the previous workhorse Flash model, superseded as the Google default by 3.8 Flash on 2 Sep 2026 and retained for version pinning and fallback. A clear step over 3.6 Flash on agentic workflows (30.4% vs 17.0% AutomationBench) and coding (65.3% DeepSWE v1.1). 1M-token context, 64K output, thinking, function calling and Computer Use. Standard $1.50/$7.50 per 1M in/out (introductory $0.75/$3.75 through 31 Dec 2026).",
      },
      { coding: "native", "tool-use": "native" },
      false,
      { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
    ),
    effort: {
      levels: ["minimal", "low", "medium", "high", "adaptive"],
      native: "medium",
      default: "high",
      adaptive: true,
      note: "Minimal is near-off, not guaranteed silent.",
    },
  },
  {
    ...googleRow(
      "gemini-3.6-flash",
      "Gemini 3.6 Flash",
      {
        releasedAt: "2026-07-21",
        tokenUsage: "average",
        tagline: "Google's current balanced model for agentic and multimodal work",
        description:
          "Gemini 3.6 Flash (GA 21 Jul 2026): Google's balanced Flash model for code generation, spatial and multimodal reasoning, and multi-step agentic work. It supports a 1M-token context, 64K output, thinking, function calling and Computer Use. Superseded by Gemini 3.7 Flash.",
      },
      { coding: "native", "tool-use": "native" },
      false,
      { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
    ),
    effort: {
      levels: ["minimal", "low", "medium", "high", "adaptive"],
      native: "medium",
      default: "high",
      adaptive: true,
      note: "Minimal is near-off, not guaranteed silent.",
    },
  },
  {
    ...googleRow(
      "gemini-3.1-pro-preview",
      "Gemini 3.1 Pro",
      {
        releasedAt: "2026-02-19",
        tokenUsage: "average",
        tagline: "Google's most advanced reasoning model, natively multimodal",
        description:
          "Gemini 3.1 Pro (preview, 19 Feb 2026): Google's most capable model for complex tasks, with a 1M-token context and native multimodal reasoning over text, audio, images, video, PDFs and whole code repositories. 77.1% on ARC-AGI-2 (more than double Gemini 3 Pro), stronger agentic and coding behaviour, and a new MEDIUM thinking level.",
      },
      undefined,
      undefined,
      { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
    ),
    effort: {
      levels: ["low", "medium", "high", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
      note: "Thinking cannot be disabled; high is dynamic.",
    },
  },
  {
    ...googleRow(
      "gemini-3.5-flash",
      "Gemini 3.5 Flash",
      {
        releasedAt: "2026-05-20",
        tokenUsage: "average",
        tagline: "Frontier agentic performance at flash speed and cost",
        description:
          "Gemini 3.5 Flash (stable): Google's most intelligent flash-tier model, built for sustained frontier performance on agentic and coding tasks at low latency and cost.",
      },
      // The one flash tier that clears the strict agentic bar (Google bills it
      // for sustained agentic work explicitly).
      undefined,
      undefined,
      { input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 0 },
    ),
    effort: {
      levels: ["minimal", "low", "medium", "high", "adaptive"],
      native: "medium",
      default: "high",
      adaptive: true,
      note: "Minimal is near-off, not guaranteed silent.",
    },
  },
  {
    ...googleRow(
      "gemini-3.5-flash-lite",
      "Gemini 3.5 Flash-Lite",
      {
        releasedAt: "2026-07-21",
        tokenUsage: "low",
        tagline: "Low-latency, low-cost Gemini for high-throughput subagent work",
        description:
          "Gemini 3.5 Flash-Lite (GA 21 Jul 2026): Google's fast, cost-efficient model for high-volume automation, document extraction, structured output and autonomous subagent tasks. It has a 1M-token context, 64K output, thinking, function calling and Computer Use, at $0.30/$2.50 per 1M input/output tokens.",
      },
      { agentic: "limited", "tool-use": "native", reasoning: "limited", chat: "native" },
      false,
      { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
    ),
    effort: {
      levels: ["minimal", "low", "medium", "high", "adaptive"],
      native: "minimal",
      default: "high",
      adaptive: true,
      note: "Minimal is near-off, not guaranteed silent.",
    },
  },
  {
    ...googleRow(
      "gemini-3.1-pro-preview-customtools",
      "Gemini 3.1 Pro (Custom Tools)",
      {
        releasedAt: "2026-02-19",
        tokenUsage: "average",
        tagline: "Gemini 3.1 Pro tuned for custom tool use",
        description:
          "Gemini 3.1 Pro Preview (custom tools): the 19 Feb 2026 Gemini 3.1 Pro configured for custom tool / function calling, over the same 1M-token multimodal reasoning core.",
      },
      { "tool-use": "native" },
      undefined,
      { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
    ),
    // Docs publish no separate thinking table for the variant — assumed same
    // as base Gemini 3.1 Pro (flagged "likely" in the research matrix).
    effort: {
      levels: ["low", "medium", "high", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
      note: "Thinking cannot be disabled; high is dynamic.",
    },
  },
  {
    ...googleRow(
      "gemini-3-flash-preview",
      "Gemini 3 Flash",
      {
        releasedAt: "2025-12-17",
        tokenUsage: "low",
        tagline: "Fast Gemini 3 with near-Pro performance",
        description:
          "Gemini 3 Flash (17 Dec 2025): the fast tier of the Gemini 3 generation, delivering close to Pro-level quality at much lower latency and cost. Became the default model in the Gemini app, replacing 2.5 Flash.",
      },
      // Fast tier: great chat value, but held to the strict agentic bar.
      { agentic: "limited", chat: "native" },
      undefined,
      { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
    ),
    // Same level set as 3.5-flash but a different provider default (high).
    effort: {
      levels: ["minimal", "low", "medium", "high", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
    },
  },
  {
    ...googleRow(
      "gemini-3.1-flash-lite",
      "Gemini 3.1 Flash-Lite",
      {
        releasedAt: "2026-05-07",
        tokenUsage: "low",
        tagline: "Gemini's most cost-effective, low-latency tier",
        description:
          "Gemini 3.1 Flash-Lite (GA 7 May 2026; replaces the shut-down preview id): the most cost-effective model in the Gemini 3.1 line, tuned for high-volume, latency-sensitive work while keeping Gemini 3 multimodal capabilities.",
      },
      // Smallest tier: high-volume single-shot work, not an agentic driver.
      { agentic: "limited", reasoning: "limited", chat: "native" },
      undefined,
      { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0 },
    ),
    // The only 3.x tier that defaults near-off (provider default: minimal).
    effort: {
      levels: ["minimal", "low", "medium", "high"],
      native: "minimal",
      default: "high",
    },
  },
  googleRow(
    "gemini-3.5-live-translate-preview",
    "Gemini 3.5 Live Translate",
    {
      releasedAt: "2026-05-20",
      tokenUsage: "low",
      tagline: "Real-time translation across 70+ languages",
      description:
        "Gemini 3.5 Live Translate (preview): Google's dedicated real-time speech/text translation model covering 70+ languages. A translation specialist -- not a general chat or agent model.",
    },
    // Live-API realtime model: cannot serve normal chat dispatch at all
    // (picking it in chat threw "Unknown model" and silently fell down the
    // fallback chain -- the original mai incident). chat:"unsupported" lets
    // the pickers gate it out of chat selection.
    { agentic: "limited", translate: "native", chat: "unsupported", "tool-use": "unsupported" },
  ),
  {
    ...googleRow(
      "gemini-3.1-flash-image",
      "Gemini 3.1 Flash Image (Nano Banana 2)",
      {
        releasedAt: "2026-05-28",
        tokenUsage: "low",
        tagline: "Fast, high-volume image generation and editing",
        description:
          "Gemini 3.1 Flash Image, a.k.a. Nano Banana 2 (GA 28 May 2026): high-quality image generation and conversational editing optimized for speed and volume. An image-generation specialist -- it does not chat and cannot drive agent loops.",
      },
      { agentic: "limited", image: "native", chat: "unsupported", "tool-use": "unsupported" },
    ),
    contextWindow: 131_072,
    maxTokens: 32_768,
  },
  {
    ...googleRow(
      "gemini-3.1-flash-lite-image",
      "Gemini 3.1 Flash-Lite Image (Nano Banana 2 Lite)",
      {
        releasedAt: "2026-06-30",
        tokenUsage: "low",
        tagline: "Ultra-low-latency image generation for interactive use",
        description:
          "Gemini 3.1 Flash-Lite Image, a.k.a. Nano Banana 2 Lite (GA 30 Jun 2026): Google's ultra-low-latency, cost-efficient image generation and editing specialist for high-volume interactive work. It does not chat or drive agent loops.",
      },
      { agentic: "limited", image: "native", chat: "unsupported", "tool-use": "unsupported" },
    ),
    input: ["text", "image"],
    contextWindow: 65_536,
    maxTokens: 4_096,
  },
  {
    ...googleRow(
      "gemini-3-pro-image",
      "Gemini 3 Pro Image (Nano Banana Pro)",
      {
        releasedAt: "2026-05-28",
        tokenUsage: "average",
        tagline: "Professional-grade image creation and precise editing",
        description:
          "Gemini 3 Pro Image, a.k.a. Nano Banana Pro (GA 28 May 2026): professional-grade image creation and editing for complex design, high-fidelity mock-ups and accurate visual text. It does not chat or drive agent loops.",
      },
      { agentic: "limited", image: "native", chat: "unsupported", "tool-use": "unsupported" },
    ),
    input: ["text", "image"],
    contextWindow: 65_536,
    maxTokens: 32_768,
  },
];

export const CURATED_GOOGLE_IDS: readonly string[] = GOOGLE.map((m) => m.id);

// ── Cloud Ollama (ollama.com) -- curated registry + display rows ───────────
// STATIC, hand-curated subset; deliberately NOT discovered live. The fork's
// ollama setup can write a raw heuristic list; the curated registry and picker
// overlay own the current ids and metadata so dispatch and display share one
// static truth.
//
// BILLING: Ollama Cloud is Ollama's HOSTED cloud service on a PAID
// subscription plan -- it is NOT self-hosted and NOT free (a live agent once
// described it as "self-hosted, zero cost"; that is wrong). The per-token
// `cost` fields below are zero only because billing is the flat plan, so
// calculateCost must not add API dollars -- usage still consumes paid plan
// quota with hourly/daily limits.
// Taglines/descriptions sourced from the ollama.com/library model pages.
const T: Array<"text" | "image" | "document"> = ["text"];
const TI: Array<"text" | "image" | "document"> = ["text", "image"];
// Ollama's chat API takes think: boolean | "low"|"medium"|"high"|"max", but
// which form a model accepts is PER MODEL (library pages; verified in
// planning/models/effort-control-research.md). Boolean-thinking models present as a
// plain on/off pair; non-reasoning rows omit `effort` (derived: off only).
const OLLAMA_BINARY_EFFORT: EffortSpec = {
  levels: ["off", "high"],
  binary: true,
  native: "high",
  default: "high",
};
// DeepSeek V4's three native modes: No thinking / Thinking / Max thinking.
const DEEPSEEK_V4_EFFORT: EffortSpec = {
  levels: ["off", "high", "max"],
  native: "high",
  default: "high",
};
const ollamaRow = (
  id: string,
  name: string,
  contextWindow: number,
  maxTokens: number,
  reasoning: boolean,
  input: Array<"text" | "image" | "document">,
  meta: CuratedModelMeta,
  capabilities?: CuratedModel["capabilities"],
  effort?: EffortSpec,
): CuratedModel => ({
  id,
  name,
  provider: "cloud-ollama",
  api: "ollama",
  reasoning,
  input,
  cost: { ...ZERO_COST },
  contextWindow,
  maxTokens,
  capabilities,
  effort,
  ...meta,
});

const CLOUD_OLLAMA: CuratedModel[] = [
  {
    ...ollamaRow(
      "deepseek-v4-pro",
      "DeepSeek V4 Pro",
      1_048_576,
      32_768,
      true,
      T,
      {
        releasedAt: "2026-08-13",
        tokenUsage: "high",
        tagline: "Frontier open MoE: top coding, reasoning and agents",
        description:
          "DeepSeek-V4-Pro (GA 13 Aug 2026, build 0813; in preview since 24 Apr): a 1.6T-parameter Mixture-of-Experts model (49B active) with a 1M-token context and three reasoning modes; the GA release sharpens agentic tool use, code execution and multi-step workflows. Frontier open-weight coding -- 93.5% LiveCodeBench, 3206 Codeforces, 80.6% SWE-bench Verified.",
      },
      { coding: "native", reasoning: "native" },
      { ...DEEPSEEK_V4_EFFORT },
    ),
    recommended: true,
  },
  ollamaRow(
    "deepseek-v4-flash",
    "DeepSeek V4 Flash",
    1_048_576,
    32_768,
    true,
    T,
    {
      releasedAt: "2026-07-31",
      tokenUsage: "low",
      tagline: "Fast, cheaper DeepSeek V4 with 1M context",
      description:
        "DeepSeek-V4-Flash (official build 0731, 31 Jul 2026): a lighter 284B-parameter MoE (13B active) sibling of V4-Pro that keeps the 1M-token context but activates fewer parameters for faster, cheaper inference. Strong on knowledge, long-context and agentic tasks.",
    },
    undefined,
    { ...DEEPSEEK_V4_EFFORT },
  ),
  // Verified live on Ollama Cloud 2026-09-11: /api/tags lists it and /api/show
  // reports family deepseek_v41, 763B parameters, served context 1,048,576 and
  // capabilities completion/thinking/tools/VISION. Vision is new against V4
  // Flash (text only), so the input is TI here. maxTokens matches its siblings
  // rather than DeepSeek's own 384K API cap, because /api/show does not report
  // the served output limit and the smaller number is the safe error. The
  // effort ladder reuses V4's three modes on the strength of the `thinking`
  // capability alone; DeepSeek has not documented a change for 4.1.
  ollamaRow(
    "deepseek-v4.1-flash",
    "DeepSeek V4.1 Flash",
    1_048_576,
    32_768,
    true,
    TI,
    {
      releasedAt: "2026-09-10",
      tokenUsage: "low",
      tagline: "Multimodal DeepSeek Flash with 1M context",
      description:
        "DeepSeek-V4.1-Flash (10 Sep 2026): the next Flash generation, a 552B-parameter sparse MoE on DeepSeek's Causal Encoder-Decoder architecture (8B active on input, 16B on output) with native visual understanding, the first DeepSeek Flash to take image input. 1M-token context, thinking and tool use. On DeepSeek's own API it is the `deepseek-flash` alias.",
    },
    undefined,
    { ...DEEPSEEK_V4_EFFORT },
  ),
  ollamaRow(
    "minimax-m3",
    "MiniMax M3",
    524_288,
    32_768,
    true,
    TI,
    {
      releasedAt: "2026-06-01",
      tokenUsage: "average",
      tagline: "Open frontier coding with 1M-token context",
      description:
        "MiniMax M3 (1 Jun 2026): MiniMax's agentic model using a sparse-attention architecture for a 1M-token context (512k guaranteed) with native text+image input. The first open model to combine frontier coding, million-token context and multimodality -- 83.5 on BrowseComp, ahead of Opus 4.7.",
    },
    // Coding-focused agentic model (full thinking mode -- info, not warning).
    { coding: "native" },
    // Native control is adaptive|disabled — a binary pair whose "on" self-decides.
    {
      levels: ["off", "adaptive"],
      binary: true,
      native: "adaptive",
      default: "adaptive",
      adaptive: true,
    },
  ),
  ollamaRow(
    "kimi-k2.7-code",
    "Kimi K2.7 Code",
    262_144,
    32_768,
    true,
    TI,
    {
      releasedAt: "2026-06-12",
      tokenUsage: "average",
      tagline: "Moonshot's token-efficient 1T coding agent",
      description:
        "Kimi K2.7 Code (12 Jun 2026): Moonshot AI's coding-focused 1.04T-parameter open MoE with a 256k-token context and vision, tuned for end-to-end software engineering across 10+ languages and production tech stacks. Uses ~30% fewer thinking tokens than K2.6 while scoring markedly higher on coding -- +21.8% on Kimi Code Bench v2 and +11.0% on Program Bench.",
    },
    // Coding-focused agentic driver (full thinking mode -- info, not warning).
    { coding: "native" },
    // Moonshot: thinking is always on; sending disabled errors upstream.
    {
      levels: ["adaptive"],
      native: "adaptive",
      default: "adaptive",
      adaptive: true,
      note: "Always thinks — cannot be disabled.",
    },
  ),
  ollamaRow(
    "qwen3.5:397b",
    "Qwen 3.5 397B",
    262_144,
    32_768,
    true,
    TI,
    {
      releasedAt: "2026-02-16",
      tokenUsage: "high",
      tagline: "Alibaba's flagship reasoning + vision model",
      description:
        "Qwen3.5 397B (16 Feb 2026): Alibaba's flagship open multimodal model -- a 256k-token context with unified vision-language training and strong reasoning, coding and agentic use. Competitive with GPT-5.2 and Opus-class models; 88.6 on MathVision.",
    },
    undefined,
    { ...OLLAMA_BINARY_EFFORT, note: "Boolean thinking only — level strings are rejected." },
  ),
  // No thinking mode: a capable generalist, but weak as an agentic driver.
  ollamaRow(
    "mistral-large-3:675b",
    "Mistral Large 3 675B",
    262_144,
    32_768,
    false,
    TI,
    {
      releasedAt: "2025-12-02",
      tokenUsage: "high",
      tagline: "Mistral's multimodal enterprise flagship",
      description:
        "Mistral Large 3 675B (2 Dec 2025): Mistral AI's general-purpose multimodal MoE for production workloads -- a 256k-token context, vision, strong multilingual support and agentic function calling, released under Apache 2.0.",
    },
    { agentic: "limited", reasoning: "limited", chat: "native" },
  ),
  ollamaRow(
    "nemotron-3-ultra",
    "Nemotron 3 Ultra",
    262_144,
    32_768,
    true,
    T,
    {
      releasedAt: "2026-06-04",
      tokenUsage: "high",
      tagline: "NVIDIA's 550B open flagship for long-horizon agents",
      description:
        "NVIDIA Nemotron 3 Ultra (4 Jun 2026): a fully open 550B-parameter Mixture-of-Experts reasoning model (55B active) built for long-running agentic workflows -- agent orchestration, coding agents and deep research across hundreds of tool calls. NVFP4 4-bit optimisation delivers leading throughput at up to 30% lower cost than other open models, while leading on agent-productivity, instruction-following and long-context accuracy. 1M-token capable; served on Ollama Cloud at a 256k context.",
    },
    undefined,
    { ...OLLAMA_BINARY_EFFORT },
  ),
  ollamaRow(
    "nemotron-3-super",
    "Nemotron 3 Super",
    262_144,
    32_768,
    true,
    T,
    {
      releasedAt: "2026-03-11",
      tokenUsage: "low",
      tagline: "NVIDIA's efficient agentic MoE",
      description:
        "NVIDIA Nemotron 3 Super (11 Mar 2026): a 120B open Mixture-of-Experts model activating just 12B parameters, with a 256k-token context. Tuned for reasoning, tool use and multi-agent workflows at high computational efficiency.",
    },
    undefined,
    { ...OLLAMA_BINARY_EFFORT },
  ),
  ollamaRow(
    "gemma4:31b",
    "Gemma 4 31B",
    262_144,
    16_384,
    true,
    TI,
    {
      releasedAt: "2026-06-03",
      tokenUsage: "low",
      tagline: "Google's open multimodal model, 31B dense",
      description:
        "Gemma 4 31B (3 Jun 2026): the largest dense tier of Google's Apache-2.0 Gemma 4 family -- a 256k-token context with configurable thinking and native text+image input (the smaller E2B/E4B tiers add audio). Strong for its size: 85.2% MMLU-Pro, 89.2% AIME 2026, 80.0% LiveCodeBench v6, 2150 Codeforces ELO. A capable generalist and vision model, not a frontier agentic driver.",
    },
    // Small generalist + vision: capable, but not a frontier agentic driver.
    { agentic: "limited", vision: "native" },
    { ...OLLAMA_BINARY_EFFORT },
  ),
  ollamaRow(
    "glm-5.3",
    "GLM 5.3",
    1_048_576,
    32_768,
    true,
    T,
    {
      releasedAt: "2026-08-26",
      tokenUsage: "average",
      tagline: "Z.ai's GLM-5.3 reasoning flagship, open weights",
      description:
        "GLM-5.3 (26 Aug 2026): Z.ai's GLM-5.3 reasoning flagship for complex software engineering and long-horizon agents; open weights served on Ollama Cloud at a ~1M context with thinking and tools.",
    },
    { coding: "native", reasoning: "native" },
    { levels: ["off", "high", "max"], native: "max", default: "max" },
  ),
  ollamaRow(
    "glm-5.3-flash",
    "GLM 5.3 Flash",
    1_048_576,
    32_768,
    true,
    TI,
    {
      releasedAt: "2026-08-26",
      tokenUsage: "low",
      tagline: "Z.ai's first natively multimodal GLM-5, open weights",
      description:
        "GLM-5.3-Flash (26 Aug 2026): Z.ai's first natively multimodal GLM-5 -- a 320B-A18B MoE with text+image input, thinking and tools; open weights served on Ollama Cloud at a ~1M context.",
    },
    { coding: "native" },
    { levels: ["off", "high", "max"], native: "max", default: "max" },
  ),
  ollamaRow(
    "glm-5.2",
    "GLM 5.2",
    1_000_000,
    32_768,
    true,
    T,
    {
      releasedAt: "2026-06-16",
      tokenUsage: "average",
      tagline: "Z.ai's 1M-context flagship for agentic coding",
      description:
        "GLM-5.2 (16 Jun 2026): Z.ai's 756B-parameter flagship, now with a usable ~1M-token context for project-scale engineering from requirements through deployment. Roughly between Claude Opus 4.7 and 4.8; strongest open-source model on Terminal-Bench 2.1 (81.0) and 62.1% on SWE-bench Pro. Served on Ollama Cloud at a ~1M context.",
    },
    // Tuned for agentic software engineering (full thinking mode -- info).
    { coding: "native" },
    // GLM-5.2 distinguishes High vs Max thinking; chat-template default is max.
    {
      levels: ["off", "high", "max"],
      native: "max",
      default: "max",
      note: "Provider default is max effort.",
    },
  ),
  ollamaRow(
    "glm-5.1",
    "GLM 5.1",
    202_752,
    16_384,
    true,
    T,
    {
      releasedAt: "2026-04-07",
      tokenUsage: "average",
      tagline: "Z.ai flagship for agentic engineering",
      description:
        "GLM-5.1 (7 Apr 2026): Z.ai's 756B-parameter flagship with a ~200k-token context, tuned for agentic software engineering with markedly stronger coding than GLM-5. State-of-the-art 58.4% on SWE-bench Pro.",
    },
    // Tuned for agentic software engineering (full thinking mode -- info).
    { coding: "native" },
    { ...OLLAMA_BINARY_EFFORT },
  ),
];

// ── Z.AI (GLM family; dispatch via the bundled zai provider extension) ──────
// The bundled provider extension (runtime/extensions/zai) owns DISPATCH:
// endpoint selection (Global / CN / Coding-Plan), API-key auth (zai:default),
// tool-stream wrapping, and the glm-5 forward-compat resolver. These curated
// rows are the DISPLAY + grading layer: they give the picker Z.AI's CURATED
// model list and register the ids for registry.find() resolution -- gated on a
// real zai credential (see register-curated-providers.ts / resolveCurated
// ProviderGates). easy-models' zai SUPPRESS hook prunes any non-curated id
// down to exactly this set, the same way xai/google are pruned to their curated
// subset. New onboarding also derives its seeded rows from this list.
//
// IMPORTANT -- two distinct ways to connect Z.AI, by design:
//   * the BUILT-IN zai provider (this curated path)  -> shows THIS curated list.
//   * a REGULAR OpenAI-compatible custom provider pointed at a z.ai base URL
//     (providers.connect / discovery:true, a different provider id) -> shows
//     ALL of that endpoint's /models live, NOT this subset (the suppress hook
//     keys on provider==="zai" only, so a custom id is never pruned).
//
// Agentic grading (operator rule: restrict OLDER GLM to chat use, NON-agentic):
// glm-5 / 5.1 / 5.2 / 5.3 drive agent loops (native); glm-5-turbo (a
// fast/cheap tier) and every 4.x model are chat-capable but NOT agentic
// drivers here, so they carry agentic:"limited" + chat:"native".
const ZAI_GLM5_COST = { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 } as const;
const ZAI_GLM52_COST = { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 } as const;
// agentic:"limited" + chat:"native": the shared grade for the older / fast GLM
// tiers (every 4.x model and glm-5-turbo). Chat-capable, not an agentic driver.
const ZAI_OLDER: CuratedModel["capabilities"] = { agentic: "limited", chat: "native" };
// Z.AI thinking is {type:"enabled"|"disabled"} (default enabled, auto-decides
// whether to think) for every GLM except 5.2, which adds reasoning_effort.
// The enabled state IS adaptive, so the binary pair is off/adaptive.
const ZAI_BINARY_EFFORT: EffortSpec = {
  levels: ["off", "adaptive"],
  binary: true,
  native: "adaptive",
  default: "adaptive",
  adaptive: true,
};
const zaiRow = (
  id: string,
  name: string,
  contextWindow: number,
  maxTokens: number,
  meta: CuratedModelMeta,
  capabilities?: CuratedModel["capabilities"],
  cost: CuratedModel["cost"] = { ...ZAI_GLM5_COST },
  recommended?: boolean,
  effort: EffortSpec = { ...ZAI_BINARY_EFFORT },
): CuratedModel => ({
  id,
  name,
  provider: "zai",
  api: "openai-completions",
  reasoning: true,
  effort,
  input: ["text"],
  cost,
  contextWindow,
  maxTokens,
  capabilities,
  ...(recommended ? { recommended: true } : {}),
  ...meta,
});

const ZAI: CuratedModel[] = [
  zaiRow(
    "glm-5.3",
    "GLM-5.3",
    1_310_720,
    131_072,
    {
      releasedAt: "2026-08-26",
      tokenUsage: "average",
      tagline: "Z.ai's GLM-5.3 flagship: reasoning-heavy engineering and agents",
      description:
        "GLM-5.3 (26 Aug 2026): Z.ai's GLM-5.3 flagship, a large-scale reasoning model for complex software engineering and long-horizon agent tasks. 1.31M-token context, 131k output, reasoning always on with low/high/max effort. Same $1.40/$4.40 pricing as GLM-5.2.",
    },
    { coding: "native", reasoning: "native" },
    { ...ZAI_GLM52_COST },
    true,
    {
      levels: ["low", "high", "max"],
      native: "max",
      default: "max",
      note: "Always thinks; effort maps to reasoning_effort low/high/max (default max).",
    },
  ),
  {
    ...zaiRow(
      "glm-5.3-flash",
      "GLM-5.3 Flash",
      1_310_720,
      131_072,
      {
        releasedAt: "2026-08-26",
        tokenUsage: "low",
        tagline: "Z.ai's first natively multimodal GLM-5, at flash price",
        description:
          "GLM-5.3-Flash (26 Aug 2026): Z.ai's first natively multimodal GLM-5 -- a 320B-A18B MoE (18B active) with a 1.31M-token context, 131k output, text+image input and open weights. Priced $0.15/$0.50 per 1M in/out ($0.03 cached; 50% promo through 9 Sep 2026).",
      },
      { coding: "native" },
      { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
      false,
      {
        levels: ["low", "high", "max"],
        native: "max",
        default: "max",
        note: "Always thinks; effort maps to reasoning_effort low/high/max (default max).",
      },
    ),
    input: ["text", "image"],
  },
  zaiRow(
    "glm-5",
    "GLM-5",
    202_800,
    131_072,
    {
      releasedAt: "2026-02-25",
      tokenUsage: "average",
      tagline: "Z.ai's GLM-5 flagship for agentic coding",
      description:
        "GLM-5: Z.ai's earlier GLM flagship with a ~200k-token context, tuned for agentic software engineering and tool use.",
    },
    { coding: "native" },
    { ...ZAI_GLM5_COST },
  ),
  zaiRow(
    "glm-5.2",
    "GLM-5.2",
    1_000_000,
    131_072,
    {
      releasedAt: "2026-06-16",
      tokenUsage: "average",
      tagline: "Z.ai flagship with a usable 1M-token context",
      description:
        "GLM-5.2 (16 Jun 2026): Z.ai's 756B-parameter flagship and the first GLM with a usable ~1M-token context (5x GLM-5.1's ~200k), built for project-scale engineering. Roughly between Claude Opus 4.7 and 4.8; strongest open-source model on Terminal-Bench 2.1 (81.0) and 62.1% on SWE-bench Pro. 131k-token output cap.",
    },
    { coding: "native" },
    { ...ZAI_GLM52_COST },
    false,
    // The one GLM with reasoning_effort: 7 accepted values but 3 effective
    // tiers (skip / high / max); provider default max, auto-decides when on.
    {
      levels: ["off", "high", "max", "adaptive"],
      native: "adaptive",
      default: "adaptive",
      adaptive: true,
      note: "Effective tiers: skip, high, max; provider default is max.",
    },
  ),
  zaiRow(
    "glm-5.1",
    "GLM-5.1",
    202_800,
    131_072,
    {
      releasedAt: "2026-04-07",
      tokenUsage: "average",
      tagline: "Z.ai flagship tuned for agentic engineering",
      description:
        "GLM-5.1 (7 Apr 2026): Z.ai's 756B-parameter flagship with a ~200k-token context, tuned for agentic software engineering with markedly stronger coding than GLM-5. State-of-the-art 58.4% on SWE-bench Pro.",
    },
    { coding: "native" },
    { ...ZAI_GLM52_COST },
  ),
  zaiRow(
    "glm-5-turbo",
    "GLM-5 Turbo",
    202_800,
    131_100,
    {
      releasedAt: "2026-02-25",
      tokenUsage: "low",
      tagline: "Faster, cheaper GLM-5 for high-volume chat",
      description:
        "GLM-5 Turbo: a faster, cheaper GLM-5 tier for high-volume chat and single-shot work. Not tuned to drive long agent loops.",
    },
    ZAI_OLDER,
    { input: 1.2, output: 4, cacheRead: 0.24, cacheWrite: 0 },
  ),
  zaiRow(
    "glm-4.7",
    "GLM-4.7",
    204_800,
    131_072,
    {
      releasedAt: "2026-01-20",
      tokenUsage: "low",
      tagline: "Previous-generation GLM flagship",
      description:
        "GLM-4.7: the previous-generation GLM flagship with a ~200k-token context. Capable for chat and coding, but superseded by GLM-5 for agentic work.",
    },
    ZAI_OLDER,
    { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
    undefined,
    // Unlike the 5.x line, 4.7 never auto-skips: it thinks on EVERY turn while
    // enabled — a plain on/off pair, not adaptive.
    {
      levels: ["off", "high"],
      binary: true,
      native: "high",
      default: "high",
      note: "Thinks on every turn while enabled.",
    },
  ),
];

// ── Moonshot (Kimi open platform) ───────────────────────────────────────────
// Per-token Kimi API at api.moonshot.ai (the platform is rebranding to
// platform.kimi.ai but the api.moonshot.ai host is unchanged; api.moonshot.cn
// serves China with separate RMB pricing). Pricing is flat pay-as-you-go with
// AUTOMATIC context caching: there is no cache-write or storage fee, and a
// cache hit bills input at the discounted cacheRead rate (verified
// platform.kimi.ai/docs/pricing, 2026-07-18). Sampling params are fixed
// upstream (temperature 1.0, top_p 0.95); passing other values errors.
// kimi-k2.5 and the moonshot-v1 series are closed to new users and sunset
// 2026-08-31, so they are deliberately NOT curated. The retired kimi-k2-*
// preview ids are in runtime/src/catalog/removed-models.ts.
const MOONSHOT_K27_COST = { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 } as const;
// Moonshot thinking is {type:"enabled"|"disabled"} (see moonshot-stream-
// wrappers.ts). K2.6 is a plain on/off pair — it thinks on every turn while
// enabled, so the pair is off/high, not off/adaptive.

// K2.7 Code: thinking is always on; sending disabled errors upstream. (Open
// Platform K3 now takes reasoning_effort low/high/max -- see its inline spec.)
const MOONSHOT_ALWAYS_ON_EFFORT: EffortSpec = {
  levels: ["adaptive"],
  native: "adaptive",
  default: "adaptive",
  adaptive: true,
  note: "Always thinks — cannot be disabled.",
};
const moonshotRow = (
  id: string,
  name: string,
  contextWindow: number,
  maxTokens: number,
  meta: CuratedModelMeta,
  capabilities?: CuratedModel["capabilities"],
  cost: CuratedModel["cost"] = { ...MOONSHOT_K27_COST },
  recommended?: boolean,
  effort: EffortSpec = { ...MOONSHOT_ALWAYS_ON_EFFORT },
): CuratedModel => ({
  id,
  name,
  provider: "moonshot",
  api: "openai-completions",
  reasoning: true,
  effort,
  input: ["text", "image"],
  cost,
  contextWindow,
  maxTokens,
  capabilities,
  ...(recommended ? { recommended: true } : {}),
  ...meta,
});

const MOONSHOT: CuratedModel[] = [
  moonshotRow(
    "kimi-k3",
    "Kimi K3",
    1_048_576,
    131_072,
    {
      releasedAt: "2026-07-16",
      tokenUsage: "high",
      tagline: "Moonshot's 2.8T flagship: 1M context, always thinking",
      description:
        "Kimi K3 (16 Jul 2026): Moonshot AI's 2.8T-parameter MoE flagship (Kimi Delta Attention, 16-of-896 active experts) with a 1M-token context, native vision and always-on thinking, built for long-horizon coding and end-to-end knowledge work. Vision input takes base64 or uploaded files only (no public URLs). Output defaults to 131k tokens and can be raised to 1M.",
    },
    { coding: "native" },
    { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    true,
    // Always-on thinking; the open platform's reasoning_effort takes
    // low/high/max, default max (verified platform.kimi.ai 2026-08-12 --
    // the earlier max-only surface has since gained the lower tiers).
    {
      levels: ["low", "high", "max"],
      native: "max",
      default: "max",
      note: "Always thinks; effort is reasoning_effort low/high/max.",
    },
  ),
  moonshotRow(
    "kimi-k2.7-code",
    "Kimi K2.7 Code",
    262_144,
    32_768,
    {
      releasedAt: "2026-06-12",
      tokenUsage: "average",
      tagline: "Moonshot's token-efficient 1T coding agent",
      description:
        "Kimi K2.7 Code (12 Jun 2026): Moonshot AI's coding-dedicated 1T-class open MoE with a 256k-token context and vision, tuned for end-to-end software engineering across 10+ languages and production tech stacks. Uses ~30% fewer thinking tokens than K2.6 while scoring markedly higher on coding.",
    },
    // Coding-focused agentic driver (always-on thinking -- info, not warning).
    { coding: "native" },
  ),
  moonshotRow(
    "kimi-k2.7-code-highspeed",
    "Kimi K2.7 Code HighSpeed",
    262_144,
    32_768,
    {
      releasedAt: "2026-07-09",
      tokenUsage: "high",
      tagline: "K2.7 Code served ~2x faster at 2x the price",
      description:
        "Kimi K2.7 Code HighSpeed (9 Jul 2026): the same K2.7 Code model on a faster serving tier (~180 tok/s, bursts up to 260 tok/s) at double the per-token price. Pick it when wall-clock latency matters more than cost.",
    },
    // Same model as kimi-k2.7-code; left out of the coding route so the
    // 2x-priced duplicate never becomes a silent fallback.
    undefined,
    { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 0 },
  ),
];

// ── Kimi (Kimi Code subscription) ───────────────────────────────────────────
// Kimi's coding-subscription surface at api.kimi.com/coding (Anthropic
// Messages; an OpenAI-compatible /coding/v1 twin exists). Plan-billed like
// ChatGPT Codex, so cost is zero: quota refreshes on a rolling window shared
// across all keys and devices, plus an optional pay-per-use "Extra Usage"
// overflow. Official model list + tiers verified www.kimi.com/code/docs
// 2026-08-12: kimi-for-coding (K2.7 Code, the DEFAULT) serves every paid tier;
// k3-256k needs Moderato+, and the full 1M k3 and the HighSpeed tier need
// Allegretto+ (a lower-plan dispatch fails with a plan error). The real
// flagship id is `k3` (1M) with `k3-256k` its 256k-capped sibling; `k3[1m]` is
// Claude Code environment syntax, NOT a served model id, so it is not curated.
// Keys come from https://www.kimi.com/code/console.
// Effort: K3 / k3-256k take reasoning_effort low/high/max (default high on this
// surface); K2.7 Code (kimi-for-coding, HighSpeed) is thinking-on and not
// configurable. "off" is never offered because a thinking-off request is served
// by Kimi K2.6 — a silent model swap, not a genuine disable.
const KIMI_SUBSCRIPTION_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
// K3 / k3-256k: reasoning_effort low/high/max, default high on the subscription
// (the open platform defaults max). Thinking cannot be turned off here.
const KIMI_K3_EFFORT: EffortSpec = {
  levels: ["low", "high", "max"],
  native: "high",
  default: "high",
  note: "Always thinks; effort is reasoning_effort low/high/max (default high).",
};
// K2.7 Code (kimi-for-coding + HighSpeed): thinking is always on and not
// configurable; a thinking-off request is served by Kimi K2.6.
const KIMI_CODE_THINKING_ON: EffortSpec = {
  levels: ["adaptive"],
  native: "adaptive",
  default: "adaptive",
  adaptive: true,
  note: "Always thinks — effort is not configurable on this model.",
};
const kimiRow = (
  id: string,
  name: string,
  contextWindow: number,
  maxTokens: number,
  meta: CuratedModelMeta,
  capabilities?: CuratedModel["capabilities"],
  recommended?: boolean,
  effort: EffortSpec = { ...KIMI_CODE_THINKING_ON },
): CuratedModel => ({
  id,
  name,
  provider: "kimi",
  api: "anthropic-messages",
  reasoning: true,
  effort: { ...effort },
  input: ["text", "image"],
  cost: { ...KIMI_SUBSCRIPTION_COST },
  contextWindow,
  maxTokens,
  capabilities,
  ...(recommended ? { recommended: true } : {}),
  ...meta,
});

const KIMI: CuratedModel[] = [
  kimiRow(
    "kimi-for-coding",
    "Kimi for Coding",
    262_144,
    32_768,
    {
      releasedAt: "2026-06-12",
      tokenUsage: "low",
      tagline: "Kimi K2.7 Code on the coding subscription — the default",
      description:
        "Kimi for Coding: Kimi K2.7 Code served on the Kimi Code subscription — plan-billed coding with a 256k-token context, vision and always-on thinking. The default Kimi Code model, available on every paid membership tier.",
    },
    { coding: "native" },
    true,
    // K2.7 Code is thinking-on only (effort defaults to KIMI_CODE_THINKING_ON).
  ),
  kimiRow(
    "k3",
    "Kimi K3 (subscription)",
    1_048_576,
    131_072,
    {
      releasedAt: "2026-07-16",
      tokenUsage: "high",
      tagline: "Kimi K3 flagship with the full 1M context",
      description:
        "Kimi K3 on the Kimi Code subscription: the 2.8T flagship with the full 1M-token context, vision and configurable thinking (low/high/max, default high). Requires the Allegretto tier or higher; the 1M context draws roughly twice the quota of k3-256k.",
    },
    { coding: "native" },
    undefined,
    { ...KIMI_K3_EFFORT },
  ),
  kimiRow(
    "k3-256k",
    "Kimi K3 256k (subscription)",
    262_144,
    131_072,
    {
      releasedAt: "2026-07-16",
      tokenUsage: "average",
      tagline: "Kimi K3 capped at 256k for lighter quota use",
      description:
        "Kimi K3 on the Kimi Code subscription capped at a 256k-token context: the same K3 quality within 256k at roughly half the quota of the full 1M row. Requires the Moderato tier or higher.",
    },
    { coding: "native" },
    undefined,
    { ...KIMI_K3_EFFORT },
  ),
  kimiRow(
    "kimi-for-coding-highspeed",
    "Kimi for Coding HighSpeed",
    262_144,
    32_768,
    {
      releasedAt: "2026-07-09",
      tokenUsage: "high",
      tagline: "K2.7 Code on Kimi Code's fast serving tier",
      description:
        "Kimi for Coding HighSpeed: the same K2.7 Code model on Kimi Code's fast serving tier at higher quota consumption. Requires the Allegretto tier or higher.",
    },
    // Same model as kimi-for-coding; kept out of the coding route so the
    // higher-quota duplicate never becomes a silent fallback. Thinking-on only.
  ),
];

// ── fal (image generation only) ─────────────────────────────────────────────
// fal is an IMAGE-ONLY provider (no chat models), connected via FAL_KEY. Its
// rows are display-only specialists (no chat `api`/`cost`): they reach the
// picker / Images selector through loadModelCatalog's curated-media emission
// (gated on a fal credential, like every other curated provider), and dispatch
// through the fal image-generation adapter (extensions/fal). The id carries
// fal's slashed model path; the tool splits provider/model on the FIRST slash,
// so `fal/fal-ai/flux/dev` resolves to provider "fal", model "fal-ai/flux/dev".
const FAL: CuratedModel[] = [
  {
    id: "fal-ai/flux/dev",
    name: "FLUX.1 [dev]",
    provider: "fal",
    reasoning: false,
    input: ["text"],
    releasedAt: "2024-08-01",
    tokenUsage: "average",
    tagline: "Open-weight FLUX image generation on fal",
    description:
      "FLUX.1 [dev] on fal: a 12B open-weight image model for high-quality text-to-image and single-reference editing. An image-generation specialist -- it does not chat or drive agent loops.",
    capabilities: {
      agentic: "limited",
      image: "native",
      chat: "unsupported",
      "tool-use": "unsupported",
    },
  },
];

// TypeSafe is a JUDGMENT-ONLY provider (no chat models), connected with an API
// key. Jev answers typed questions (choice / score / noul) with calibrated
// probabilities and generates no text, so its rows are display-only specialists
// exactly like fal's: no chat `api`, never chat-dispatched, surfaced through
// loadModelCatalog's curated specialist emission once a TypeSafe credential
// exists, and executed by the judge service's TypeSafe adapter (src/judge).
//
// PIN THE VERSIONED ID. `jev-latest` and `jev-preview` are moving aliases, and
// customers tune thresholds against one model; a row per pinned version is the
// only honest shape. TypeSafe's own GET /v1/models lists the aliases only, so
// this row is the single place a version is named (verified live 2026-09-17).
//
// `cost` is the published per-token price (input only; output is free). It is
// display and accounting data: with no `api` the row can never reach the chat
// registry, which is what "never grades a dispatchable chat model tool-less"
// keys on. `contextWindow` is the documented 64k total across state and every
// question; the adapter also enforces the 32k state-plus-longest-question limit.
const TYPESAFE: CuratedModel[] = [
  {
    id: "jev-1.13.0",
    name: "Jev 1.13",
    provider: "typesafe",
    reasoning: false,
    input: ["text"],
    releasedAt: "2026-09-10",
    tokenUsage: "low",
    contextWindow: 64_000,
    cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
    tagline: "Typed judgments with probabilities, in private preview",
    description:
      "Jev 1.13 from TypeSafe answers narrow typed questions about a piece of text -- pick one option, rate against a rubric, or yes/no -- and returns probabilities in a fraction of a second. A judgment specialist: it writes no text, calls no tools, and cannot chat or drive agent loops. TypeSafe is in private preview, so a key needs an invitation.",
    capabilities: {
      agentic: "limited",
      judgement: "native",
      chat: "unsupported",
      "tool-use": "unsupported",
    },
  },
];

/** Curated rows keyed by catalogue group; `recommended` owns defaults, not order. */
export const CURATED = {
  anthropic: ANTHROPIC,
  openai: OPENAI,
  codex: CODEX,
  xai: XAI,
  google: GOOGLE,
  cloudOllama: CLOUD_OLLAMA,
  zai: ZAI,
  moonshot: MOONSHOT,
  kimi: KIMI,
  fal: FAL,
  typesafe: TYPESAFE,
} as const;

/**
 * Catalogue-derived, model-agnostic list of every curated model graded
 * `native` for `role`, flagship-first within each provider group and in
 * CURATED group order (Anthropic first). The Model Router resolves a `{ role }`
 * route through this so a capability route (e.g. the coding route) NEVER pins
 * model ids: as the catalogue's grades change, the route follows automatically.
 * The only place model ids live is the curated rows above.
 *
 * AGENTIC-SAFETY GUARD: the sole consumer is the `{ role }` route, which is set
 * on agents/workers that must DRIVE a tool loop (coding / research workers,
 * inline coding spawns). A non-agentic specialist (an image-generation or
 * translate model graded native for its role) cannot drive that loop and would
 * jam the run, so such models are excluded here. The result is therefore
 * "agentic models graded native for this role". For `coding`/`reasoning` (graded
 * only on agentic flagships) this is a no-op; for specialist roles it correctly
 * yields an empty chain so the route falls through to the normal default.
 */
/**
 * The cheapest curated model a provider offers that can still hold a chat and
 * drive tools: the row tagged `tokenUsage: "low"` (Haiku, Nano, Flash) when
 * one exists, otherwise the lowest-priced dispatchable row. A telephone call
 * with no voice route runs on this rather than on the chat's flagship
 * (planning/voice/telephony-bridge.md, build step 8): speech turns are short
 * and latency-bound, and the caller pays by the second. Undefined for a
 * provider the catalogue does not know, so the caller keeps the chat's model.
 */
export function cheapestCuratedChatModelForProvider(provider: string): string | undefined {
  const candidates = Object.values(CURATED)
    .flat()
    .filter((m) => m.provider === provider && m.api && !isDisabledModel(`${m.provider}/${m.id}`))
    .filter((m) => {
      const caps = effectiveCapabilities(m);
      return caps.chat !== "unsupported" && caps.agentic !== "unsupported" && m.input.includes("text");
    });
  if (candidates.length === 0) {
    return undefined;
  }
  const price = (m: CuratedModel) => (m.cost ? m.cost.input + m.cost.output : Number.POSITIVE_INFINITY);
  const low = candidates.filter((m) => m.tokenUsage === "low");
  const pool = low.length > 0 ? low : candidates;
  return pool.toSorted((a, b) => price(a) - price(b))[0]?.id;
}

export function curatedModelsForRole(role: ModelRole): string[] {
  const out: string[] = [];
  for (const rows of Object.values(CURATED)) {
    const eligible = rows.filter((m) => {
      const caps = effectiveCapabilities(m);
      const isAgentic = caps.agentic !== "limited" && caps.agentic !== "unsupported";
      return caps[role] === "native" && isAgentic;
    });
    // Flagship-first within the provider block: hoist the provider's
    // `recommended` row (when it is role-eligible) ahead of its siblings, so
    // capability-route chains and the coding-harness default follow the SAME
    // flagship rule as flagshipForProvider/firstModelByProvider -- array order
    // is presentation and must not silently repoint routing (e.g. Fable leading
    // the anthropic list must not make 2x-priced Fable the coding-route primary
    // or the claude harness default). Stable sort: non-recommended rows keep
    // their array order.
    eligible.sort((a, b) => Number(b.recommended === true) - Number(a.recommended === true));
    for (const m of eligible) {
      out.push(`${m.provider}/${m.id}`);
    }
  }
  return out;
}

/**
 * FIRST-CLASS FALLBACK CHAIN for the media tools (image / pdf): the first
 * dispatchable row per provider group that accepts `kind` input (rows are
 * flagship-first, so that is the provider's current flagship), excluding
 * chat-unsupported specialists (image generators) and disabled rows, in
 * CURATED group order (Anthropic first).
 *
 * FUTURE AGENTS — the catalogue is the ONLY source of model truth. Fallback
 * chains and model choices are derived HERE from the rows' input tags and
 * capability grades; when you refresh the catalogue (add or retire models),
 * nothing else needs touching: the image tool (src/agents/tools/image-tool.ts)
 * and pdf tool (pdf-tool.ts) follow automatically. NEVER pin a
 * `provider/model` id inside a tool or a test: pinned ids rot as the
 * catalogue moves and the tool starts failing with "Unknown model: …"
 * (exactly how oc_image broke on 2026-07-02 — see
 * engram/inbox/2026-07-02-oc-image-bundled-media-understanding-providers.md).
 * If a tool needs a different capability slice, add a helper HERE that derives
 * it from the rows (tags + capabilities), and grade the rows instead.
 */
export function curatedMediaFallbackChain(kind: "image" | "document"): string[] {
  const flagshipPerProvider = (accepts: (m: CuratedModel) => boolean): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rows of Object.values(CURATED)) {
      for (const m of rows) {
        if (!m.api || seen.has(m.provider) || !accepts(m)) {
          continue;
        }
        if (effectiveCapabilities(m).chat === "unsupported") {
          continue;
        }
        const ref = `${m.provider}/${m.id}`;
        if (isDisabledModel(ref)) {
          continue;
        }
        seen.add(m.provider);
        out.push(ref);
      }
    }
    return out;
  };

  if (kind === "image") {
    return flagshipPerProvider((m) => m.input.includes("image"));
  }
  // document: providers with native PDF input lead; image-capable providers
  // follow (the pdf tool's extraction fallback renders PDF pages to images,
  // so any vision model can still serve a PDF).
  const native = flagshipPerProvider((m) => m.input.includes("document"));
  const nativeProviders = new Set(native.map((ref) => ref.slice(0, ref.indexOf("/"))));
  const extraction = flagshipPerProvider((m) => m.input.includes("image")).filter(
    (ref) => !nativeProviders.has(ref.slice(0, ref.indexOf("/"))),
  );
  return [...native, ...extraction];
}

/**
 * FIRST-CLASS PROVIDER CHAIN for image generation: the leading `image: "native"`
 * row per provider, in CURATED group order, flagship-first within each provider.
 *
 * This is the image equivalent of `curatedMediaFallbackChain`, and it exists so
 * that no image-selection code anywhere has to name a provider or a model. It
 * deliberately returns full `<provider>/<id>` refs rather than provider ids: the
 * catalogue owns WHICH model each provider leads with, so the runtime never has
 * to fall back on an adapter's own `defaultModel` for a curated provider.
 *
 * ORDER IS THE CATALOGUE'S DECISION, not the caller's. Whichever provider sits
 * higher in `CURATED` wins when several are connected. That is the single lever:
 * to change image-generation priority, move the rows here -- never reintroduce a
 * preference list in a tool or runtime (there was a hardcoded
 * `["openai", "google"]` in image-generation/runtime.ts until 2026-08-14, which
 * silently outranked every other connected provider and could not be steered
 * from the catalogue at all).
 *
 * NOTE on billing: per the catalogue header, plan-billed vs per-token is DERIVED
 * from provider + credential, never a row field, so it cannot be a sort key
 * here. If subscription-served image generation should outrank per-token, that
 * is expressed by group order in `CURATED`.
 *
 * Unlike the media chain this does NOT exclude `chat: "unsupported"` rows --
 * image generators are exactly that -- and does not require `api`, since image
 * rows are display-only (dispatch runs through the image adapters, not the chat
 * registry).
 */
/**
 * The image-generation model ids the catalogue offers for one provider, in
 * catalogue order (the first is the one an unpinned request leads with, see
 * curatedImageGenerationChain). Image adapters that must advertise a model
 * list read it from here rather than keeping a copy, so action="list" and the
 * Images selector can never show two different lists for a curated provider.
 */
export function curatedImageModelIdsForProvider(provider: string): string[] {
  return Object.values(CURATED)
    .flat()
    .filter(
      (m) =>
        m.provider === provider &&
        effectiveCapabilities(m).image === "native" &&
        !isDisabledModel(`${m.provider}/${m.id}`),
    )
    .map((m) => m.id);
}

/**
 * FIRST-CLASS PROVIDER CHAIN for judgment models: the leading
 * `judgement: "native"` row per provider, in CURATED group order. The judgment
 * equivalent of curatedImageGenerationChain, and it exists for the same reason:
 * no judge code anywhere names a provider or a model. The judge service walks
 * this chain and takes the first provider that has a credential, so a second
 * judgment vendor is a catalogue group plus an adapter and nothing else.
 *
 * Like the image chain it does NOT exclude `chat: "unsupported"` rows (judgment
 * models are exactly that) and does not require `api` (they are display-only;
 * dispatch runs through the judge adapters, not the chat registry).
 */
export function curatedJudgementChain(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rows of Object.values(CURATED)) {
    const eligible = rows.filter(
      (m) => effectiveCapabilities(m).judgement === "native" && !isDisabledModel(`${m.provider}/${m.id}`),
    );
    eligible.sort((a, b) => Number(b.recommended === true) - Number(a.recommended === true));
    for (const m of eligible) {
      if (seen.has(m.provider)) {
        continue;
      }
      seen.add(m.provider);
      out.push(`${m.provider}/${m.id}`);
    }
  }
  return out;
}

/** The judgment model ids the catalogue offers for one provider, in catalogue order. */
export function curatedJudgementModelIdsForProvider(provider: string): string[] {
  return Object.values(CURATED)
    .flat()
    .filter(
      (m) =>
        m.provider === provider &&
        effectiveCapabilities(m).judgement === "native" &&
        !isDisabledModel(`${m.provider}/${m.id}`),
    )
    .map((m) => m.id);
}

export function curatedImageGenerationChain(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rows of Object.values(CURATED)) {
    const eligible = rows.filter(
      (m) => effectiveCapabilities(m).image === "native" && !isDisabledModel(`${m.provider}/${m.id}`),
    );
    // Same flagship rule as curatedModelsForRole/flagshipForProvider: a
    // provider's `recommended` row leads. Stable: others keep array order.
    eligible.sort((a, b) => Number(b.recommended === true) - Number(a.recommended === true));
    for (const m of eligible) {
      if (seen.has(m.provider)) {
        continue;
      }
      seen.add(m.provider);
      out.push(`${m.provider}/${m.id}`);
    }
  }
  return out;
}

// ── Coding-harness model namespaces ──────────────────────────────────────────
// The acpx coding harnesses each expose their models in their OWN CLI namespace,
// which may differ from the catalogue ids above. The Model Router + curated rows
// still CHOOSE the model (recommendation lives only in the rows above); this layer
// only TRANSLATES that choice into the id the harness CLI actually accepts. It is
// the single source for that mapping — keep it out of the acpx runtime.
//
//   harness  | namespace                                   | translation
//   ---------|---------------------------------------------|------------------------------
//   codex    | catalogue-aligned ids (gpt-5.5, …)          | pass the bare advertised id;
//            |                                             | effort is a separate config option.
//   claude   | SYMBOLIC tiers: default | opus | sonnet[1m] | map by tier (version-agnostic),
//            | | haiku — NOT API ids                       | so a catalogue bump still resolves.
//   gemini / | the harness's own ids                       | pass the bare catalogue id
//   future   |                                             | through (best-effort).
//
// Translation is idempotent (re-translating an already-harness-native id is a no-op),
// so it is safe to apply at every model-set chokepoint.
export const CODING_HARNESSES = ["claude", "codex", "gemini"] as const;

/**
 * Translate a model reference (a catalogue `<provider>/<id>` ref, or a bare/native id)
 * into the id the given coding harness's CLI accepts. Version-agnostic + idempotent;
 * unknown harnesses get the bare id (best-effort — the control plane falls back to the
 * harness default if the id is rejected).
 */
export function harnessModelIdFor(harness: string, modelRef: string): string {
  const ref = modelRef.trim();
  const bare = ref.includes("/") ? ref.slice(ref.lastIndexOf("/") + 1) : ref;
  if (harness === "codex") {
    // ACPX 0.12+ exposes Codex models as bare advertised IDs and exposes reasoning
    // effort as a separate session config option. Strip legacy effort suffixes so an
    // old persisted route remains compatible after the adapter upgrade.
    return bare.replace(/\[[^\]]+\]\s*$/, "");
  }
  if (harness === "claude") {
    if (/^(default|opus|sonnet|haiku)/i.test(bare)) {
      return bare; // already an acpx claude tier id
    }
    if (/opus/i.test(bare)) {
      return "opus";
    }
    if (/haiku/i.test(bare)) {
      return "haiku";
    }
    if (/sonnet/i.test(bare)) {
      return "default"; // acpx's plain-sonnet tier is exposed as "default"
    }
  }
  return bare;
}

// ── Temporarily disabled ─────────────────────────────────────────────────────
// Models pulled from the lists but kept here in FULL so they come back cleanly.
// They are NOT part of CURATED, so they are neither injected nor shown anywhere.
// inject-curated-models also DELETES any already-deployed config row whose id is
// in this list (so a disabled model disappears from existing instances too, not
// just fresh ones) -- this is the reversible cousin of removed-models.ts (a
// deliberate pause, not a permanent withdrawal).
//
// To RE-ENABLE a model: move its row from here back into its provider array
// above (anthropic/openai/...) -- that single move restores it everywhere.
const DISABLED: CuratedModel[] = [
  // PULLED 2026-08-09 (operator decision): Sonnet 4.6 is superseded by
  // Sonnet 5 and is no longer suitable for complex work. Keep the full row
  // here so it remains a reversible catalogue decision, not a provider
  // withdrawal.
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    provider: "anthropic",
    tokenizerFamily: ANTHROPIC_TOKENIZER_PRE_4_7,
    api: "anthropic-messages",
    params: { cache_control: { type: "ephemeral", ttl: "1h" } },
    reasoning: true,
    input: ["text", "image", "document"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 6 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    releasedAt: "2026-02-17",
    tokenUsage: "average",
    tagline: "Flagship-class quality at mid-tier cost",
    description:
      "Sonnet 4.6 (17 Feb 2026): matches older Opus-class quality on long-horizon coding, with a big computer-use jump (72.5% OSWorld-Verified). 1M-token context, priced from $3/$15. Often preferred over the previous Opus.",
    // Strong long-horizon coder and reasoner — graded for both capability
    // routes (coder + researcher worker domains). Agentic, mid-tier cost.
    capabilities: { coding: "native", reasoning: "native" },
    // 4.6 generation: adaptive off-unless-set; effort tops at "max", no xhigh.
    effort: {
      levels: ["off", "minimal", "low", "medium", "high", "max", "adaptive"],
      native: "off",
      default: "high",
      adaptive: true,
    },
  },
  // PULLED 2026-07-05 (effort-control research): "gpt-5.3" is not a real API
  // model id — the Responses API 404s it. GPT-5.3 shipped as gpt-5.3-chat-latest
  // (non-reasoning, deprecated, SHUTDOWN 2026-08-10, replacement gpt-5.5) and
  // gpt-5.3-codex. Verified: developers.openai.com/api/docs/models/all +
  // /deprecations (see planning/models/effort-control-research.md). Listed here so the
  // inject reconcile also deletes any already-deployed config row. Do not
  // re-enable; delete outright once no deployed config still carries the id.
  {
    ...openaiRow("gpt-5.3", "GPT-5.3", false, {
      tokenUsage: "average",
      tagline: "Earlier GPT-5 series model; tone-focused update",
      description:
        "GPT-5.3: an earlier GPT-5.x release focused on tone, relevance and conversational flow, since superseded by GPT-5.4 and GPT-5.5. Exact release date unconfirmed.",
    }),
    // Pre-5.4: no tool_search/defer_loading (the openaiRow builder assumes 5.4+).
    compat: undefined,
  },
];

export const DISABLED_MODEL_IDS: readonly string[] = DISABLED.map((m) => `${m.provider}/${m.id}`);

/** True if `modelRef` (a `<provider>/<id>` ref or bare id) names a disabled model. */
export function isDisabledModel(modelRef: string): boolean {
  const ref = modelRef.trim();
  return DISABLED.some((m) => ref === `${m.provider}/${m.id}` || ref === m.id);
}

// ── Curated id lists (flagship-first) ───────────────────────────────────────
// Provider model-id lists in flagship-first order, derived from CURATED. The
// stale-pin rewrite / flagship pick (model-routing-check.ts) and the per-run
// registry construction (curated providers) read these. Defined on the
// catalogue itself so they survive the eventual removal of the boot injector.
export const CURATED_ANTHROPIC_MODELS: readonly string[] = CURATED.anthropic.map((m) => m.id);
export const CURATED_OPENAI_MODELS: readonly string[] = CURATED.openai.map((m) => m.id);
export const CURATED_CODEX_MODELS: readonly string[] = CURATED.codex.map((m) => m.id);
export const CURATED_CLOUD_OLLAMA_MODELS: readonly string[] = CURATED.cloudOllama.map((m) => m.id);
export const CURATED_ZAI_MODELS: readonly string[] = CURATED.zai.map((m) => m.id);
export const CURATED_MOONSHOT_MODELS: readonly string[] = CURATED.moonshot.map((m) => m.id);
export const CURATED_KIMI_MODELS: readonly string[] = CURATED.kimi.map((m) => m.id);

/**
 * A provider's ROUTING flagship: the id of its `recommended: true` row (the
 * catalogue sets exactly one per provider), falling back to array order only
 * when no row is recommended. This -- NOT `CURATED_*_MODELS[0]` -- is the id a
 * stale routing pin should be rewritten to. The curated arrays are PRESENTATION-
 * ordered (Anthropic deliberately leads with Fable 5 for capability-first
 * display), so array[0] is NOT the routing default: rewriting a stale Anthropic
 * pin to array[0] would silently swap the recommended Opus 4.8 for Fable 5 at 2x
 * the price. Mirrors the recommended-row preference of flagshipForProvider,
 * firstModelByProvider and curatedModelsForRole.
 */
export function recommendedModelForProvider(provider: keyof typeof CURATED): string | null {
  const rows = CURATED[provider];
  if (!rows || rows.length === 0) {
    return null;
  }
  const recommended = rows.find((m) => m.recommended === true);
  return (recommended ?? rows[0])?.id ?? null;
}

// ── Capability lookups ──────────────────────────────────────────────────────

/** Find a curated row by canonical provider id + model id (exact match). */
function findCuratedRow(provider: string, id: string): CuratedModel | undefined {
  const p = provider.trim();
  const m = id.trim();
  for (const rows of Object.values(CURATED)) {
    const found = rows.find((row) => row.provider === p && row.id === m);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * Like findCuratedRow, but a dated snapshot id also resolves to its catalogue
 * row (`claude-sonnet-5-20260630` -> `claude-sonnet-5`). The longest
 * matching row id wins so a base row cannot shadow a suffixed variant.
 */
function findCuratedRowFuzzy(provider: string, id: string): CuratedModel | undefined {
  const exact = findCuratedRow(provider, id);
  if (exact) {
    return exact;
  }
  const p = provider.trim();
  const m = id.trim().toLowerCase();
  let best: CuratedModel | undefined;
  for (const rows of Object.values(CURATED)) {
    for (const row of rows) {
      if (row.provider !== p) {
        continue;
      }
      const rowId = row.id.toLowerCase();
      if (m === rowId || m.startsWith(`${rowId}-`)) {
        if (!best || rowId.length > best.id.length) {
          best = row;
        }
      }
    }
  }
  return best;
}

/** Provider-native runtime defaults for a curated model, including dated snapshots. */
export function curatedModelParams(provider: string, id: string): Record<string, unknown> | undefined {
  const params = findCuratedRowFuzzy(provider, id)?.params;
  return params ? { ...params } : undefined;
}

/**
 * The effort surface for a model: the curated row's spec (dated snapshot ids
 * resolve to their row), else a generic surface derived from `reasoning`.
 * THE lookup every consumer uses — UI level lists, validation, defaults,
 * dispatch translation.
 */
export function effortSpecForModel(params: { provider: string; id: string; reasoning?: boolean }): EffortSpec {
  const row = findCuratedRowFuzzy(params.provider, params.id);
  return row ? effectiveEffortSpec(row) : derivedEffortSpec(params.reasoning);
}

/** Curated spec only — undefined for uncurated models (callers pick their own fallback). */
export function curatedEffortSpec(provider: string, id: string): EffortSpec | undefined {
  const row = findCuratedRowFuzzy(provider, id);
  return row ? effectiveEffortSpec(row) : undefined;
}

/**
 * Whether the catalogue carries this model at all (dated snapshot ids resolve
 * to their row). Membership only: it says nothing about the model's levels,
 * pricing or availability, and a caller wanting those should ask for them.
 */
export function isCuratedModel(provider: string, id: string): boolean {
  return !!findCuratedRowFuzzy(provider, id);
}

// ── Superseded models ───────────────────────────────────────────────────────
// A row dropped because a newer row replaces it, keyed `provider/id` and
// valued with the successor's id on the SAME provider. The successor is the
// replacement in the same tier, not the provider's flagship: a cheap tier
// moves to the new cheap tier, so a high-volume route never silently
// multiplies its cost (Codex's own catalogue maps its `upgrade` targets the
// same way). Consumers repoint to the successor and persist it: the routing
// store's chains (routing/superseded.ts), config pins (model-routing-check.ts)
// and a chat's own pinned model.
//
// This is curation, not retirement. A superseded id usually still resolves at
// the provider; an id the provider no longer serves at all belongs in
// removed-models.ts instead, where pins are dropped rather than replaced.
//
// Every value must be a current row, never another superseded id, so a lookup
// is one step (curated-models.superseded.test.ts pins both).
const SUPERSEDED: Readonly<Record<string, string>> = {
  // Anthropic Opus line -> Opus 5.5 (Opus 5 and 4.8 dropped 2026-09-22).
  "anthropic/claude-opus-4": "claude-opus-5-5",
  "anthropic/claude-opus-4-1": "claude-opus-5-5",
  "anthropic/claude-opus-4-5": "claude-opus-5-5",
  "anthropic/claude-opus-4-6": "claude-opus-5-5",
  "anthropic/claude-opus-4-7": "claude-opus-5-5",
  "anthropic/claude-opus-4-8": "claude-opus-5-5",
  "anthropic/claude-opus-5": "claude-opus-5-5",
  // Sonnet line -> Sonnet 5 (Sonnet 4.6 paused in DISABLED since 2026-08-09).
  "anthropic/claude-sonnet-4": "claude-sonnet-5",
  "anthropic/claude-sonnet-4-5": "claude-sonnet-5",
  "anthropic/claude-sonnet-4-6": "claude-sonnet-5",
  // Fable 5.1 replaced Fable 5 on 2026-09-01.
  "anthropic/claude-fable-5": "claude-fable-5-1",
  // OpenAI API: the GPT-5.4 family (retired 2026-08-16) and GPT-5.5 (dropped
  // 2026-09-23) -> GPT-6 Sol, small tiers -> GPT-6 Luna, Pro -> GPT-5.5 Pro.
  "openai/gpt-5.4": "gpt-6-sol",
  "openai/gpt-5.4-mini": "gpt-6-luna",
  "openai/gpt-5.4-nano": "gpt-6-luna",
  "openai/gpt-5.4-pro": "gpt-5.5-pro",
  "openai/gpt-5.5": "gpt-6-sol",
  // GPT-5.6 on the API (dropped 2026-09-23): Sol and Terra -> GPT-6 Sol, Luna ->
  // GPT-6 Luna. GPT-6 is generally available on the API, unlike the ChatGPT
  // plans below, where it is still rolling out.
  "openai/gpt-5.6-sol": "gpt-6-sol",
  "openai/gpt-5.6-terra": "gpt-6-sol",
  "openai/gpt-5.6-luna": "gpt-6-luna",
  // ChatGPT subscription: the same moves on the Codex surface.
  "openai-codex/gpt-5.4": "gpt-6-sol",
  "openai-codex/gpt-5.4-mini": "gpt-6-luna",
  "openai-codex/gpt-5.5": "gpt-6-sol",
};

/** A provider's dated snapshot suffix: Anthropic `-20260205`, OpenAI `-2026-04-23`. */
const DATED_SNAPSHOT_SUFFIX = /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * The current row that replaces `provider/id`, or undefined when the id is
 * current (a row, or a dated snapshot of one) or simply unknown. A dated
 * snapshot of a superseded id (`claude-opus-4-6-20260205`) resolves through
 * its base id. Only a DATE suffix counts: `gpt-5.4-nano` is a sibling of
 * `gpt-5.4`, not a snapshot of it, and `claude-opus-5-5` is the row that
 * replaced `claude-opus-5` (the prefix-shadowing trap in the models runbook).
 * The current-row check still runs first, as a second guard on that trap.
 */
export function curatedSuccessor(provider: string, id: string): string | undefined {
  const p = provider.trim();
  const m = id.trim();
  if (!p || !m || findCuratedRowFuzzy(p, m)) {
    return undefined;
  }
  const lower = m.toLowerCase();
  for (const [key, successor] of Object.entries(SUPERSEDED)) {
    const slash = key.indexOf("/");
    if (key.slice(0, slash) !== p) {
      continue;
    }
    const base = key.slice(slash + 1).toLowerCase();
    if (lower === base || (lower.startsWith(base) && DATED_SNAPSHOT_SUFFIX.test(lower.slice(base.length)))) {
      return successor;
    }
  }
  return undefined;
}

/** Every superseded `provider/id` with its successor id, for invariant tests and audits. */
export function listSupersededModels(): ReadonlyArray<{ provider: string; id: string; successor: string }> {
  return Object.entries(SUPERSEDED).map(([key, successor]) => {
    const slash = key.indexOf("/");
    return { provider: key.slice(0, slash), id: key.slice(slash + 1), successor };
  });
}

const CURATED_PROVIDER_IDS: ReadonlySet<string> = new Set(
  Object.values(CURATED)
    .flat()
    .map((row) => row.provider),
);

/**
 * Whether the catalogue curates ANY model for this provider id (e.g. "xai",
 * "cloud-ollama"). Derived from the rows, so a provider joins the set by
 * getting a row and nowhere else; consumers must not keep their own list.
 * Membership only, like isCuratedModel.
 */
export function isCuratedProvider(provider: string): boolean {
  return CURATED_PROVIDER_IDS.has(provider.trim().toLowerCase());
}

/**
 * Effort defaults for model FAMILIES the catalogue cannot hold as rows.
 *
 * The catalogue is keyed by provider plus exact id, and a self-hosted or
 * Bedrock Claude carries an id it will never know, so the default is matched by
 * family instead. These live here, beside the rows, because EffortSpec's
 * contract is that per-model effort knowledge sits in ONE file: a family rule
 * kept somewhere else is the same drift the rows warn about, only at a coarser
 * grain. They were in `auto-reply/thinking.shared.ts` until 2026-08-16.
 *
 * The anchoring differs on purpose. A direct anthropic id starts with the model
 * name, while a Bedrock id carries a region and vendor prefix
 * (`us.anthropic.claude-...`), so only the anthropic pattern can be anchored.
 */
const UNCURATED_FAMILY_EFFORT_DEFAULTS: ReadonlyArray<{
  provider: string;
  match: RegExp;
  effortDefault: EffortLevel;
}> = [
  {
    provider: "anthropic",
    match: /^claude-(?:opus|sonnet)-4(?:\.|-)6(?:$|[-.])/i,
    effortDefault: "adaptive",
  },
  {
    provider: "amazon-bedrock",
    match: /claude-(?:opus|sonnet)-4(?:\.|-)6(?:$|[-.])/i,
    effortDefault: "adaptive",
  },
];

/**
 * The family default for an uncurated model, or undefined when no family
 * claims it. Consulted only AFTER `curatedEffortSpec` misses: a real row always
 * wins. `provider` must already be normalised (see `normalizeProviderId`).
 */
export function uncuratedFamilyEffortDefault(provider: string, id: string): EffortLevel | undefined {
  const providerId = provider.trim().toLowerCase();
  const modelId = id.trim();
  if (!providerId || !modelId) {
    return undefined;
  }
  return UNCURATED_FAMILY_EFFORT_DEFAULTS.find((row) => row.provider === providerId && row.match.test(modelId))
    ?.effortDefault;
}

/**
 * True when the curated row accepts mid-conversation `role: "system"`
 * messages (dated snapshot ids resolve to their row). Uncurated ids are
 * false: sending the role to a model that rejects it is a hard 400, so the
 * gate stays allowlist-shaped.
 */
export function curatedSystemRoleMessages(provider: string, id: string): boolean {
  return findCuratedRowFuzzy(provider, id)?.systemRoleMessages === true;
}

/**
 * True when the curated row accepts a FORCED tool choice (dated snapshot ids
 * resolve to their row). Uncurated and ungraded ids are TRUE: forcing works
 * nearly everywhere, so silence must never downgrade a caller's explicit
 * `tool_choice`. Only an explicit `forcedToolChoice: false` denies it.
 *
 * Deliberately opt-OUT, unlike curatedSystemRoleMessages. The asymmetry is the
 * point: a wrong `false` here silently weakens every provider, whereas a wrong
 * `true` is a single visible 400 from the one model that refuses.
 */
export function curatedSupportsForcedToolChoice(provider: string, id: string): boolean {
  return findCuratedRowFuzzy(provider, id)?.forcedToolChoice !== false;
}

/**
 * The tokenizer family a model belongs to (dated snapshot ids resolve to their
 * row). An absent or uncurated row falls back to the PROVIDER id, which is the
 * conservative reading: a token measurement transfers within that provider's
 * default family and nowhere else. Callers compare two families for equality;
 * they must never interpret the string itself.
 */
export function curatedTokenizerFamily(provider: string, id: string): string {
  return findCuratedRowFuzzy(provider, id)?.tokenizerFamily ?? provider;
}

/**
 * The curated context window for a model, if we hold a row for it.
 *
 * A hardcoded catalogue fact, not a measurement. `undefined` means we have no
 * row and therefore no fact -- callers must not substitute a guess.
 */
export function curatedContextWindow(provider: string, id: string): number | undefined {
  const window = findCuratedRowFuzzy(provider, id)?.contextWindow;
  return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined;
}

/**
 * True when a prompt-token measurement taken on one model is exact for the
 * other. This is the ONLY sanctioned way to decide whether a stored size may
 * be reused across a model change; everything else must treat it as unknown.
 */
export function sharesTokenizerFamily(
  a: { provider: string; id: string },
  b: { provider: string; id: string },
): boolean {
  return curatedTokenizerFamily(a.provider, a.id) === curatedTokenizerFamily(b.provider, b.id);
}

/**
 * Snap a level onto what the model supports: nearest ordinal by rank, the
 * HIGHER side winning a tie (a user asking xhigh on a 4.6-generation model —
 * whose ladder tops out at max — means "above high": snap up to max, not down
 * to high); "adaptive" falls back to the spec default; fixed models
 * (single-entry levels) always return that entry. A non-off request never
 * silently clamps TO "off" (disabling reasoning is a mode change, not "less"),
 * unless off is all the model has. Clamp-and-notice is the platform policy
 * (operator decision 2026-07-05) — never hard-reject.
 */
export function clampEffortLevel(level: EffortLevel, spec: EffortSpec): EffortLevel {
  if (spec.levels.includes(level)) {
    return level;
  }
  if (level === "adaptive") {
    return spec.default;
  }
  let ordinals = spec.levels.filter((l) => l !== "adaptive");
  if (level !== "off" && ordinals.length > 1) {
    ordinals = ordinals.filter((l) => l !== "off");
  }
  if (ordinals.length === 0) {
    return spec.levels[0] ?? spec.native;
  }
  const rank = (l: EffortLevel) => EFFORT_LEVEL_ORDER.indexOf(l);
  const target = rank(level);
  let best = ordinals[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of ordinals) {
    const dist = Math.abs(rank(candidate) - target);
    if (dist < bestDist || (dist === bestDist && rank(candidate) > rank(best))) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * True when a curated row explicitly marks this model as unusable for chat --
 * the image-generation and live-translate specialists carry
 * `chat: "unsupported"`. Used to refuse selecting them as a chat/agent model.
 * Non-curated / discovered models are not curated here, so they return false
 * (never blocked); the operator picks those themselves.
 */
export function isCuratedChatUnsupported(provider: string, id: string): boolean {
  return findCuratedRow(provider, id)?.capabilities?.chat === "unsupported";
}
