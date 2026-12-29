// THE curated model catalogue's typed API -- the runtime-owned single source of
// truth for model facts.
//
// The DATA is not here. It lives in `models/` beside this file: `index.jsonc`
// (schema version, revision, news, provider order) and one `<provider>.jsonc`
// per provider, every row fully explicit. `catalogue-format.ts` validates those
// files strictly, and `catalogue-holder.ts` keeps the one catalogue in hand
// (this build's bundled copy until a newer verified one is accepted). This
// module projects whatever the holder holds, and every export reads it at call
// time, so a swapped catalogue reaches every caller at once.
//
// This lives in the gateway (runtime) and is exposed to plugins via the
// plugin-SDK subpath `player-one/plugin-sdk/curated-models`. Every consumer reads
// THIS module (directly inside the runtime, or through that subpath):
//
//   dispatch -- the runtime's per-run ModelRegistry construction registers the
//               curated providers (src/catalog/register-curated-providers.ts,
//               model-system v2) via `toModelDefinition`, so a curated id
//               resolves with no 1p.json row.
//   display  -- the player-one-models provider plugin's catalog hooks feed the picker
//               via `toModelEntry`.
//
// There is ONE copy: an edit to the catalogue files propagates to every
// surface. A provider's FLAGSHIP is its `recommended: true` row (exactly one
// per provider) -- the router's implicit default, routing.flagships, and
// curatedModelsForRole all prefer it, falling back to array order only when no
// row is recommended. So array order is PRESENTATION (the curated list layout;
// the picker further re-sorts by release date) and may be rearranged without
// touching routing. The PROVIDER order in the index is not presentation: it
// decides every "first connected provider wins" chain below.
//
// ANTI-REGRESSION (model-system v2, the reason this is centralised): curated
// model data has exactly ONE home -- the catalogue files. Dispatch registers
// from it (register-curated-providers.ts) and the picker overlays from it
// (model-catalog.ts loadModelCatalog). Do NOT reintroduce a parallel catalogue,
// an `augmentModelCatalog` hook that invents rows, a boot config-injector, or a
// hand-synced id->metadata map. Adding a model is an edit to its provider file;
// it then appears in dispatch AND the picker with no other change. A new id can
// still require provider runtime wiring when onboarding, endpoint detection or
// an image request schema has a hard-coded compatibility path; those consumers
// must derive from this module wherever their contract permits it.
//
// Every row is FULLY explicit: real context windows, cost, tokenizer family,
// capability grades, effort ladder, release date, tagline (one-liner under the
// model in the chat picker) and description (expandable detail in the model
// adder). These flow through registry rows / catalog hooks onto the runtime
// model catalogue and out over the wire, so the UI no longer needs a
// hand-synced id-keyed metadata map for curated models (the old
// ui/src/components/modelMeta.ts was deleted on 2026-06-18 -- uncurated /
// discovery / dev-fake rows simply show name + context, which is the intended
// behaviour).
//
// `capabilities` grades a model per routing role (see the runtime's
// src/agents/routing/roles.ts). An absent role is unknown and allowed without
// badges. Grade only where it informs: e.g. Gemini 3.1 Flash-Lite is a fine
// chat model but weak for tool-heavy agent loops, so it carries explicit grades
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
// EVERY curated row carries an EXPLICIT `agentic` grade -- never blank -- so
// the model-list LLM and routing lists read a fact, not an inference. The
// schema requires it.
//
//   - A generalist frontier model that clearly drives agent loops:
//     `agentic: "native"`, which DOES surface an "Agentic" badge -- that is
//     intended; the badge is positive, explicit signal, not noise.
//   - A model that should NOT drive agent loops: grade `agentic: "limited"`.
//     This is the ONLY thing that triggers the picker/chat warning and
//     excludes the model from the implicit routing default. Reasons we mark
//     it: weak/sluggish tool use (Grok Build), no/weak thinking (Mistral
//     Large 3), a narrow coding specialist, a small efficiency tier, a vision
//     specialist, or a cheap fast tier (Gemini 3.1 Flash-Lite, Mistral
//     Small 4).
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
//   - A row without image input carries `vision: "unsupported"`.
//
// SUBSCRIPTION BILLING is deliberately NOT a row field: whether a model is
// plan-billed depends on the provider AND the connected credential. The
// provider file's `account` block says which (`plan: "always"`, `plan:
// "oauth"`, or the per-account `accountPlan` switch), and the answer is
// DERIVED at read time from it and the credential -- see
// agents/model-billing.ts (tools and gateway), agents/account-plan-cost.ts (a turn a
// plan serves costs $0) and ui modelProviders isSubscriptionServed (display),
// which all read the same fields. Routing and suggestions must STRONGLY prefer
// subscription-served models: a per-token route costs real dollars per message
// and needs explicit operator consent.

import { normalizeProviderId } from "../agents/provider-id.js";
import type { BillingFacts } from "../canon/account-kind.js";
import { harnessDefinitionOf, harnessOwnModelValue } from "../canon/harnesses/index.js";
import { isPlayerOneAiModel } from "../canon/player-one-plans.js";
import {
  type BedrockReasoning,
  type CapabilityGrade,
  copyLinks,
  costGrade,
  type CuratedFastMode,
  type CuratedImageGeometry,
  type CuratedKindModel,
  type CuratedModel,
  type CuratedModelApi,
  type CuratedModelCompat,
  type CuratedModelMeta,
  type CuratedThinkingOff,
  type DefaultPurpose,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  type EffortSpec,
  type GlobalGradeName,
  type GradeEvidence,
  HARNESS_NAME_KEYS,
  type HarnessNameKey,
  type JudgementApi,
  type JudgementLimits,
  type KindPurpose,
  kindOfPurpose,
  type ModelFamily,
  type ModelKind,
  type ModelRole,
  NEWS_HISTORY_CAP,
  type NewsItem,
  type OpenAiPayloadNormalization,
  type ProviderAccount,
  type ProviderBilling,
  type ProviderLinks,
  type RankingSource,
  type RefusableRequestParam,
  type RelativeCost,
  type RelativeCostBasis,
  relativeCostsForCatalogue,
  type SpeedBasis,
  type SpeedSource,
  type ThinkingBinding,
} from "./catalogue-format.js";
import {
  type CatalogueSnapshot,
  currentCatalogue,
  type LoadedKindBlock,
  type LoadedProvider,
} from "./catalogue-holder.js";
import { isEffortRung } from "./effort-ladder.js";
import { type RequestContract, requestContractOf } from "./request-contract.js";
import { requestWire } from "./request-wires.js";

export type {
  AuthoredModelGrades,
  BedrockReasoning,
  CapabilityGrade,
  CuratedFastMode,
  CuratedImageGeometry,
  CuratedKindModel,
  CuratedModel,
  CuratedModelApi,
  CuratedModelCompat,
  CuratedModelMeta,
  CuratedThinkingOff,
  DefaultPurpose,
  EffortLevel,
  EffortSpec,
  EmbeddingInputKind,
  EmbeddingRow,
  HarnessNameKey,
  JudgementApi,
  JudgementLimits,
  KindPrice,
  KindPurpose,
  KindRow,
  GlobalGradeName,
  GradeEvidence,
  ModelFamily,
  ModelKind,
  ModelRole,
  ModelsEndpointAuth,
  NewsItem,
  ProviderAccount,
  ProviderBilling,
  ProviderLinks,
  ProviderSignIn,
  RankingSource,
  RealtimeRow,
  RefusableRequestParam,
  RelativeCostBasis,
  RowGrades,
  SpeechRow,
  SpeedBasis,
  SpeedSource,
  ThinkingBinding,
  ThinkingOffType,
  TranscriptionRow,
} from "./catalogue-format.js";
export { clampEffortLevel, isEffortAdjustable } from "./effort-ladder.js";
export type { RequestContract } from "./request-contract.js";
export {
  blendedPricePerMillion,
  costGrade,
  DEFAULT_PURPOSES,
  EFFORT_LEVEL_ORDER,
  GLOBAL_GRADE_FIELDS,
  GRADE_EVIDENCE,
  GRADE_MAX,
  RELATIVE_COST_BASES,
  SPEED_BASES,
  HARNESS_NAME_KEYS,
  JUDGEMENT_APIS,
  KIND_PURPOSES,
  MODEL_KINDS,
  SIGN_IN_CLIENT_VERSION,
} from "./catalogue-format.js";

/**
 * Compat as PROJECTED to dispatch: the authored overrides plus whatever is
 * derived from the row's capability grades. Deliberately NOT authorable --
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
 * tool answers "Tool <name> not found" -- the failure behind old tracker #283.
 * Grading a row therefore both excludes it from tool-using fallback chains and
 * sets its dispatch compat, from this one declaration.
 *
 * Takes a loose record so the primed router catalogue (`ModelCapabilityGrade`)
 * and the curated rows (`CapabilityGrade`) can both ask.
 */
export function capabilitiesDeclareNoToolUse(capabilities: Partial<Record<string, string>> | undefined): boolean {
  return capabilities?.["tool-use"] === "unsupported";
}

/** Display projection (provider catalog hooks / picker metadata). */
/**
 * This model on this provider, as the runtime projects a row: its authored
 * power and speed (and power with thinking off, a pick's input), the cost grade
 * and relative cost computed from the prices in hand, its speed facts, and the
 * speed basis (the row's own, else its provider's `speedSource`).
 */
export interface ProviderGrades {
  power: number;
  speed: number;
  powerOff?: number;
  /** From the row's list price; absent on a row with no price. */
  cost?: number;
  /** Against the provider's cheapest graded row, 0 to 10; absent when there is no price to go on. */
  relativeCost?: number;
  relativeCostBasis?: RelativeCostBasis;
  tokensPerSecond?: number;
  timeToFirstToken?: number;
  speedBasis?: SpeedBasis;
  onPlan?: { power?: number; speed?: number };
}

/**
 * The model itself across every provider: its family's grades, the reference
 * speed (the family's reference row's speed, on the maker's own API) and where
 * each grade comes from.
 */
export interface GlobalGrades {
  family: string;
  name: string;
  overall?: number;
  reasoning?: number;
  coding?: number;
  agent?: number;
  speed?: number;
  /** One entry per grade present. */
  evidence: Partial<Record<GlobalGradeName, GradeEvidence>>;
  /** `<provider>/<id>`: the maker's own row, where the reference speed comes from. */
  reference?: string;
}

/**
 * Both groups of a row's grades. `global` is null when the row names no family
 * the catalogue has, or its family has neither grades nor a reference speed;
 * `provider` is null for a row with no grades.
 */
export interface ProjectedGrades {
  global: GlobalGrades | null;
  provider: ProviderGrades | null;
}

export interface CuratedModelEntry extends Omit<CuratedModelMeta, "grades"> {
  /** Both groups of grades (gradesOf). */
  grades?: ProjectedGrades;
  id: string;
  name: string;
  recommended?: boolean;
  manualOnly?: boolean;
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
export interface CuratedModelDefinition extends Omit<CuratedModelMeta, "grades"> {
  /** Both groups of grades (gradesOf). */
  grades?: ProjectedGrades;
  id: string;
  name: string;
  recommended?: boolean;
  manualOnly?: boolean;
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
 * The grades that ship on the wire. Catalogue rows carry every grade
 * explicitly; the two defaults here only matter for a row built in code (a
 * test fixture), so such a row still ships an explicit agentic grade:
 *   - `agentic` defaults to "native".
 *   - `vision` is derived: no image input => "unsupported".
 * Row-level `capabilities` override both defaults.
 */
function readEffectiveCapabilities(m: CuratedModel): Readonly<Partial<Record<ModelRole, CapabilityGrade>>> {
  const cache = derivedCache().capabilities;
  const cached = cache.get(m);
  if (cached) {
    return cached;
  }
  const computed: Readonly<Partial<Record<ModelRole, CapabilityGrade>>> = {
    agentic: "native",
    ...(m.input.includes("image") ? {} : { vision: "unsupported" as const }),
    ...m.capabilities,
  };
  cache.set(m, computed);
  return computed;
}

function effectiveCapabilities(m: CuratedModel): Partial<Record<ModelRole, CapabilityGrade>> {
  return { ...readEffectiveCapabilities(m) };
}

/**
 * Authored compat plus the flags derived from capability grades, so dispatch
 * and the catalogue can never disagree about tool support. Returns undefined
 * when there is nothing to send, keeping rows that declare neither unchanged.
 */
function effectiveCompat(m: CuratedModel): ProjectedModelCompat | undefined {
  if (!capabilitiesDeclareNoToolUse(readEffectiveCapabilities(m))) {
    return m.compat;
  }
  return { ...m.compat, supportsTools: false };
}

const relativeCostMemo = new WeakMap<CatalogueSnapshot, Map<string, RelativeCost>>();

/** Every graded row's relative cost in the catalogue in hand, computed once per snapshot. */
function relativeCostsInHand(): Map<string, RelativeCost> {
  const snapshot = currentCatalogue();
  let costs = relativeCostMemo.get(snapshot);
  if (costs === undefined) {
    costs = relativeCostsForCatalogue({
      ...(snapshot.index.families !== undefined ? { families: snapshot.index.families } : {}),
      providers: snapshot.providers.map((provider) => ({
        id: provider.id,
        ...(provider.billing ? { billing: provider.billing } : {}),
        models: provider.models,
        disabled: provider.disabled,
      })),
    });
    relativeCostMemo.set(snapshot, costs);
  }
  return costs;
}

/**
 * This model on this provider: the authored power and speed, and the cost and
 * relative cost computed from the prices in hand, never read from a file, so
 * they cannot disagree with a price. A row with no price carries no cost grade.
 */
function providerGradesOf(m: CuratedModel): ProviderGrades | undefined {
  if (!m.grades) {
    return undefined;
  }
  const { power, speed, powerOff, tokensPerSecond, timeToFirstToken, onPlan } = m.grades;
  const relative = relativeCostsInHand().get(`${m.provider}/${m.id}`);
  const speedBasis = m.grades.speedBasis ?? curatedProviderSpeedSource(m.provider)?.basis;
  return {
    power,
    speed,
    ...(powerOff !== undefined ? { powerOff } : {}),
    ...(m.cost ? { cost: costGrade(m.cost) } : {}),
    ...(relative ? { relativeCost: relative.relativeCost, relativeCostBasis: relative.relativeCostBasis } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
    ...(timeToFirstToken !== undefined ? { timeToFirstToken } : {}),
    ...(speedBasis !== undefined ? { speedBasis } : {}),
    ...(onPlan !== undefined ? { onPlan: { ...onPlan } } : {}),
  };
}

/** The row `<provider>/<id>` names in the catalogue in hand, current or disabled. */
function rowByRef(ref: string): CuratedModel | undefined {
  const slash = ref.indexOf("/");
  const provider = view().providersById.get(ref.slice(0, slash));
  const id = ref.slice(slash + 1);
  return provider?.models.find((row) => row.id === id) ?? provider?.disabled.find((row) => row.id === id);
}

/** A family's evidence, one entry per grade it carries. */
function evidenceByGrade(family: ModelFamily): Partial<Record<GlobalGradeName, GradeEvidence>> {
  const names = Object.keys(family.grades ?? {}) as GlobalGradeName[];
  const evidence = family.evidence;
  return Object.fromEntries(
    names.flatMap((name) => {
      const kind = typeof evidence === "string" ? evidence : evidence?.[name];
      return kind ? [[name, kind]] : [];
    }),
  );
}

/**
 * The model itself across every provider: the row's family's grades, with
 * the reference speed from the family's reference row. Null for a row with no
 * family the catalogue has, and for a family with neither grades nor a
 * reference speed.
 */
function globalGradesOf(m: CuratedModel): GlobalGrades | null {
  const family = m.family !== undefined ? currentCatalogue().index.families?.[m.family] : undefined;
  if (m.family === undefined || family === undefined) {
    return null;
  }
  const speed = family.reference !== undefined ? rowByRef(family.reference)?.grades?.speed : undefined;
  if (family.grades === undefined && speed === undefined) {
    return null;
  }
  return {
    family: m.family,
    name: family.name,
    ...family.grades,
    ...(speed !== undefined ? { speed } : {}),
    evidence: evidenceByGrade(family),
    ...(family.reference !== undefined ? { reference: family.reference } : {}),
  };
}

/**
 * Both groups of a row's grades: the model itself (`global`, its family's) and
 * the model on this provider (`provider`, the row's). A pure projection of the
 * catalogue in hand. A pick by need reads only the provider group.
 */
export function gradesOf(m: CuratedModel): ProjectedGrades {
  return { global: globalGradesOf(m), provider: providerGradesOf(m) ?? null };
}

/**
 * Generic effort surface for uncurated/discovered models (and a code-built row
 * without an explicit spec). Reasoning models get the base level list with a
 * "medium" platform default; non-reasoning models have no reasoning control at
 * all.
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
  const spec = m.effort ?? derivedEffortSpec(m.reasoning);
  // The fast toggle follows the row's declared mechanism, never an authored flag.
  const { fast: _authored, ...otherToggles } = spec.toggles ?? {};
  const toggles = m.fast ? { ...otherToggles, fast: true } : otherToggles;
  const { toggles: _toggles, ...rest } = spec;
  return Object.keys(toggles).length > 0 ? { ...rest, toggles } : rest;
}

/**
 * THE STARTING-EFFORT POLICY, in code so a new model arriving inherits it
 * instead of relying on someone remembering (operator, 2026-08-21: "generally
 * all the models should have a slighly higher than average starting point
 * (we're agentic - it means customer jobs get done better)").
 *
 * A row starts at `high` -- one step above `medium`, the middle of the scale --
 * when it has a rung above high. When high is its highest rung, or it has no
 * high, it starts in the middle of its own ladder (the upper middle of an even
 * one), never at the top or the bottom (operator, 2026-11-12: "avoid making the
 * model default the max or min level - if not sure pick the middle"). So a
 * low/medium/high row starts at medium, and a row offering xhigh or max starts
 * at high. Never invent a level a row does not advertise.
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
    .filter(isEffortRung)
    .toSorted((a, b) => EFFORT_LEVEL_ORDER.indexOf(a) - EFFORT_LEVEL_ORDER.indexOf(b));
  if (ladder.length === 0) {
    return undefined;
  }
  const highAt = ladder.indexOf("high");
  if (highAt >= 0 && highAt < ladder.length - 1) {
    return "high";
  }
  // The middle rung, the upper one of an even ladder, but never the top while there is more than one rung.
  return ladder[ladder.length === 1 ? 0 : Math.min(Math.ceil((ladder.length - 1) / 2), ladder.length - 2)];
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
    ...(m.manualOnly ? { manualOnly: true } : {}),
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
    knowledgeCutoff: m.knowledgeCutoff,
    retiresOn: m.retiresOn,
    docs: m.docs,
    grades: gradesOf(m),
    tokenizerFamily: m.tokenizerFamily,
  };
}

export function toModelDefinition(m: CuratedModel): CuratedModelDefinition {
  return {
    id: m.id,
    name: m.name,
    recommended: m.recommended,
    ...(m.manualOnly ? { manualOnly: true } : {}),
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
    grades: gradesOf(m),
  };
}

// ── The catalogue in hand, grouped ──────────────────────────────────────────

/**
 * The CURATED group keys callers address. A group is one provider's rows; two
 * providers keep the short names they had before the catalogue moved to files
 * (`codex` holds `openai-codex`, `cloudOllama` holds `cloud-ollama`), and any
 * other provider is keyed by its own id.
 */
export type CuratedGroupKey =
  | "anthropic"
  | "openai"
  | "codex"
  | "xai"
  | "google"
  | "cloudOllama"
  | "zai"
  | "moonshot"
  | "kimi"
  | "fal"
  | "typesafe";

/** Curated rows keyed by catalogue group, in the catalogue's provider order. */
export type CuratedGroups = Readonly<Record<CuratedGroupKey, CuratedModel[]>>;

const GROUP_KEY_BY_PROVIDER: Readonly<Record<string, string>> = {
  "openai-codex": "codex",
  "cloud-ollama": "cloudOllama",
};
const KNOWN_GROUP_KEYS: readonly CuratedGroupKey[] = [
  "anthropic",
  "openai",
  "codex",
  "xai",
  "google",
  "cloudOllama",
  "zai",
  "moonshot",
  "kimi",
  "fal",
  "typesafe",
];

const EMPTY_CURATED_MODELS: readonly CuratedModel[] = [];
const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_SUPERSEDED: ReadonlyArray<readonly [string, string]> = [];

/**
 * Pure catalogue-derived indexes memoized per immutable `CatalogueSnapshot` on
 * `CatalogueView`. Contains only global catalogue metadata (never agent,
 * session, credential, or sandbox state), and is dropped automatically whenever
 * `currentCatalogue()` swaps snapshots. Exported getters always return fresh
 * shallow copies so caller mutations cannot poison these caches.
 */
interface CuratedDerivedCache {
  capabilities: Map<CuratedModel, Readonly<Partial<Record<ModelRole, CapabilityGrade>>>>;
  mediaFallbackChain: Partial<Record<"image" | "document", readonly string[]>>;
  modelsByRole: Map<ModelRole, readonly string[]>;
  imageModelIdsByProvider?: ReadonlyMap<string, readonly string[]>;
  judgementChain?: readonly string[];
  judgementModelIdsByProvider?: ReadonlyMap<string, readonly string[]>;
  judgementOptInRows?: readonly CuratedModel[];
  judgementOptInRefs?: readonly string[];
  judgementOptInIdsByProvider?: ReadonlyMap<string, readonly string[]>;
  judgementFallbacks?: ReadonlyArray<{ readonly ref: string; readonly rank: number }>;
  imageGenerationChain?: readonly string[];
  supersededByProvider: Map<string, ReadonlyArray<readonly [string, string]>>;
}

interface CatalogueView {
  snapshot: CatalogueSnapshot;
  groups: Record<string, CuratedModel[]>;
  /** Current rows per provider, in provider order (the groups' values). */
  rowGroups: CuratedModel[][];
  providersById: ReadonlyMap<string, LoadedProvider>;
  providerIdsInOrder: readonly string[];
  disabled: CuratedModel[];
  disabledExact: ReadonlySet<string>;
  disabledIds: ReadonlySet<string>;
  providerIds: ReadonlySet<string>;
  /** Row lookups by provider, built on first use (rowIndex). */
  index?: CuratedRowIndex;
  /** Pure derived chains and per-provider id lists, built lazily per snapshot. */
  derived?: CuratedDerivedCache;
}

/**
 * The current rows indexed the way findCuratedRow and findCuratedRowFuzzy read them, so a lookup no longer scans
 * every row group: a route resolution looks rows up per candidate, and Auto per curated row (whole-scan audit,
 * row 3). Each map keeps the first row in group order, which is the row the scans returned.
 */
interface CuratedRowIndex {
  /** `provider\0id`: a row by its exact id. */
  byId: ReadonlyMap<string, CuratedModel>;
  /** `provider\0name`, the name lowercased: a row by its id or an other id, ignoring case. */
  byName: ReadonlyMap<string, CuratedModel>;
  /** A provider's rows in group order. */
  byProvider: ReadonlyMap<string, readonly CuratedModel[]>;
  /** Alias as written in the catalogue -> `{ provider, id }`, first row in group order. */
  byAlias: ReadonlyMap<string, { readonly provider: string; readonly id: string }>;
}

function derivedCache(): CuratedDerivedCache {
  const current = view();
  if (!current.derived) {
    current.derived = {
      capabilities: new Map(),
      mediaFallbackChain: {},
      modelsByRole: new Map(),
      supersededByProvider: new Map(),
    };
  }
  return current.derived;
}

function supersededEntries(provider: string): ReadonlyArray<readonly [string, string]> {
  const cache = derivedCache().supersededByProvider;
  const cached = cache.get(provider);
  if (cached) {
    return cached;
  }
  const raw = view().providersById.get(provider)?.superseded;
  const entries: ReadonlyArray<readonly [string, string]> = raw
    ? Object.entries(raw).map(([key, successor]) => [key.toLowerCase(), successor] as const)
    : EMPTY_SUPERSEDED;
  cache.set(provider, entries);
  return entries;
}

function rowIndex(): CuratedRowIndex {
  const current = view();
  if (current.index) {
    return current.index;
  }
  const byId = new Map<string, CuratedModel>();
  const byName = new Map<string, CuratedModel>();
  const byProvider = new Map<string, CuratedModel[]>();
  const byAlias = new Map<string, { readonly provider: string; readonly id: string }>();
  for (const rows of current.rowGroups) {
    for (const row of rows) {
      const idKey = `${row.provider}\0${row.id}`;
      if (!byId.has(idKey)) {
        byId.set(idKey, row);
      }
      for (const name of namesOf(row)) {
        const nameKey = `${row.provider}\0${name.toLowerCase()}`;
        if (!byName.has(nameKey)) {
          byName.set(nameKey, row);
        }
      }
      if (row.alias && !byAlias.has(row.alias)) {
        byAlias.set(row.alias, { provider: row.provider, id: row.id });
      }
      const list = byProvider.get(row.provider);
      if (list) {
        list.push(row);
      } else {
        byProvider.set(row.provider, [row]);
      }
    }
  }
  current.index = { byId, byName, byProvider, byAlias };
  return current.index;
}

let cachedView: CatalogueView | undefined;

/** The projection of the catalogue in hand, rebuilt only when the holder swaps. */
function view(): CatalogueView {
  const snapshot = currentCatalogue();
  if (cachedView?.snapshot === snapshot) {
    return cachedView;
  }
  const groups: Record<string, CuratedModel[]> = {};
  const providersById = new Map<string, LoadedProvider>();
  const providerIdsInOrder: string[] = [];
  const disabled: CuratedModel[] = [];
  const disabledExact = new Set<string>();
  const disabledIds = new Set<string>();
  const currentIds = new Set(snapshot.providers.flatMap((provider) => provider.models.map((row) => row.id)));
  for (const provider of snapshot.providers) {
    groups[GROUP_KEY_BY_PROVIDER[provider.id] ?? provider.id] = provider.models;
    if (!providersById.has(provider.id)) {
      providersById.set(provider.id, provider);
    }
    providerIdsInOrder.push(provider.id);
    for (const row of provider.disabled) {
      disabled.push(row);
      disabledExact.add(`${row.provider}/${row.id}`);
      if (!currentIds.has(row.id)) {
        disabledIds.add(row.id);
      }
    }
  }
  // A group the typed API names stays addressable (empty) even when a
  // catalogue carries no file for it.
  for (const key of KNOWN_GROUP_KEYS) {
    groups[key] ??= [];
  }
  const rowGroups = Object.values(groups);
  const providerIds = new Set<string>();
  for (const rows of rowGroups) {
    for (const row of rows) {
      providerIds.add(row.provider);
    }
  }
  cachedView = {
    snapshot,
    groups,
    rowGroups,
    providersById,
    providerIdsInOrder,
    disabled,
    disabledExact,
    disabledIds,
    providerIds,
  };
  return cachedView;
}

/**
 * Curated rows keyed by catalogue group; `recommended` owns defaults, not
 * order. A live view: every read answers from the catalogue in hand, so a
 * reader that looks up `CURATED.x` when it needs it always sees the current
 * rows. A reader that stores `CURATED.x` (the array) keeps the rows of the
 * catalogue it stored.
 */
export const CURATED: CuratedGroups = new Proxy({} as CuratedGroups, {
  get: (_target, key) => (typeof key === "string" ? view().groups[key] : undefined),
  has: (_target, key) => typeof key === "string" && key in view().groups,
  ownKeys: () => Object.keys(view().groups),
  getOwnPropertyDescriptor: (_target, key) => {
    const groups = view().groups;
    return typeof key === "string" && key in groups
      ? { value: groups[key], enumerable: true, configurable: true, writable: false }
      : undefined;
  },
  set: () => false,
  defineProperty: () => false,
  deleteProperty: () => false,
});

/** The current rows of one provider (by provider id, e.g. "openai-codex"), in file order. */
export function curatedRowsForProvider(provider: string): readonly CuratedModel[] {
  return view().providersById.get(provider.trim())?.models ?? EMPTY_CURATED_MODELS;
}

/**
 * A provider's account notes and switches (terms and billing notes for the
 * connect flow and the provider panel, and whether the account can be marked
 * as on a plan), or undefined when its file declares none.
 *
 * The id is matched exactly first, then through `normalizeProviderId`, so a
 * connected account stored under an older spelling (`kimi-coding`) finds its
 * provider's file (`kimi`). Deliberately not the auth fold
 * (`normalizeProviderIdForAuth`): that folds a coding plan into its base
 * provider (`volcengine-plan` -> `volcengine`), and a plan's terms must never
 * land on the plain API account, nor the reverse.
 */
export function curatedProviderAccount(provider: string): ProviderAccount | undefined {
  const account = providerFilePart(provider, (entry) => entry.account);
  return account ? { ...account } : undefined;
}

/**
 * A provider's own pages (models, pricing, deprecations, changelog, API
 * reference, status, keys, terms and data use) and its models endpoint, or
 * undefined when its file declares none. Matched exactly as
 * `curatedProviderAccount` matches, so a plan's terms never land on the plain
 * API account. A copy, read from the catalogue in hand at call time.
 */
export function curatedProviderLinks(provider: string): ProviderLinks | undefined {
  const links = providerFilePart(provider, (entry) => entry.links);
  return links ? copyLinks(links) : undefined;
}

/** A provider's page links: its links block without the models endpoint. */
export type ProviderPageLinks = Omit<ProviderLinks, "modelsEndpoint">;

/**
 * A provider's page links for the operator's screens (the connect card, the
 * data-terms box, the provider panel): `curatedProviderLinks` without the
 * models endpoint, which is a drift check's input and is never shown.
 * Undefined when the provider declares no page link.
 */
export function curatedProviderPageLinks(provider: string): ProviderPageLinks | undefined {
  const links = curatedProviderLinks(provider);
  if (!links) {
    return undefined;
  }
  const { modelsEndpoint: _endpoint, ...pages } = links;
  return Object.keys(pages).length > 0 ? pages : undefined;
}

/**
 * One part of a provider file (its account block, its links), found by the
 * provider id exactly first, then through `normalizeProviderId`, never the auth
 * fold (see `curatedProviderAccount`).
 */
function providerFilePart<T>(provider: string, part: (entry: LoadedProvider) => T | undefined): T | undefined {
  const byId = view().providersById;
  const exact = provider.trim().toLowerCase();
  const normalized = normalizeProviderId(provider);
  const found = byId.get(exact);
  const byNormalized = byId.get(normalized);
  return (found ? part(found) : undefined) ?? (byNormalized ? part(byNormalized) : undefined);
}

/**
 * The id of the catalogue file `provider` belongs to, matched as the account
 * notes and links are (exactly, then through `normalizeProviderId`), or
 * undefined when the catalogue has no file for it.
 */
export function curatedProviderFileId(provider: string): string | undefined {
  return providerFilePart(provider, (entry) => entry.id);
}

/** The catalogue in hand's revision (a whole number that goes up with every published change). */
export function curatedCatalogueRevision(): number {
  return currentCatalogue().revision;
}

/**
 * Every provider the catalogue in hand has a file for, in the index's order
 * (the order the media, image and capability chains lead with), chat or not.
 */
export function curatedProviderIds(): string[] {
  return [...view().providerIdsInOrder];
}

/**
 * The catalogue in hand's revision and its news: optional Markdown the
 * catalogue's author wrote for this revision (the models added and retired),
 * or null. Read at call time, so a revision that changes only the news is seen
 * as soon as the refresher swaps it in, although such a swap fires no
 * catalogue-changed event.
 */
export function curatedCatalogueNews(): { revision: number; news: string | null } {
  const catalogue = currentCatalogue();
  return { revision: catalogue.revision, news: catalogue.news };
}

/**
 * The most news items one answer carries: the whole history plus the current
 * revision's item, so an instance that has seen none (a new release, a new
 * install) is shown every item since the catalogue's start. The news modal
 * scrolls, so the answer is not trimmed further.
 */
export const NEWS_SINCE_CAP = NEWS_HISTORY_CAP + 1;

/**
 * The news items published after `lastSeenRevision`, newest first, at most
 * NEWS_SINCE_CAP: what an operator last shown that revision's news has not yet
 * seen. An instance that jumps several revisions in one update gets every item
 * in between, not only the current revision's. The current revision's `news`
 * counts as its item when the history does not carry it. Read at call time,
 * like curatedCatalogueNews.
 */
export function curatedCatalogueNewsSince(lastSeenRevision: number): { revision: number; items: NewsItem[] } {
  const catalogue = currentCatalogue();
  const history = catalogue.index.newsHistory ?? [];
  const items =
    catalogue.news !== null && !history.some((item) => item.revision === catalogue.revision)
      ? [{ revision: catalogue.revision, text: catalogue.news }, ...history]
      : [...history];
  return {
    revision: catalogue.revision,
    items: items
      .filter((item) => item.revision > lastSeenRevision)
      .toSorted((a, b) => b.revision - a.revision)
      .slice(0, NEWS_SINCE_CAP)
      .map(({ revision, text }) => ({ revision, text })),
  };
}

// ── Picking a model by need ──────────────────────────────────────────────────

/**
 * What a job needs from a model, when it is not the chat itself. `default` is
 * the model a chat would get (the route's own answer, nothing to rank).
 * `cheap` is about as low as cost goes while still doing text work and
 * categorisation; `fast` is very quick with OK quality. Neither needs an
 * agentic model: both are for bounded, tool-less jobs (Fold's summaries,
 * titles, labels).
 */
export const MODEL_NEEDS = ["default", "fast", "cheap"] as const;
export type ModelNeed = (typeof MODEL_NEEDS)[number];
/** The needs the catalogue ranks; `default` is the route's own answer. */
export type RankedModelNeed = Exclude<ModelNeed, "default">;

export function isModelNeed(value: unknown): value is ModelNeed {
  return typeof value === "string" && (MODEL_NEEDS as readonly string[]).includes(value);
}

/**
 * The least power a need accepts (the power grade, 0 to 10, at the row's
 * default effort). Constants here, not catalogue data, because they are the
 * platform's policy for what the jobs asking for a need can live with, not a
 * fact about any model:
 *   - cheap, 2: the power anchor for "classification, short rewrites,
 *     extraction from clear text". The operator's floor for cheap is "text
 *     and basic work like categorisation", and a 2 does exactly that.
 *   - fast, 4: between the small-model anchor (2) and the capable mid tier
 *     (5). "OK quality" means a title or a spoken summary a person reads, so
 *     it must write well, and a pick for speed runs the row at its lowest
 *     effort rung, which is a little weaker than its default-effort grade.
 */
export const NEED_POWER_FLOOR: Readonly<Record<RankedModelNeed, number>> = { cheap: 2, fast: 4 };

/**
 * The least speed a need accepts (the speed grade, at the effort the pick runs
 * the row). Only cheap has one: cheap ranks by price, and without it would
 * take a row that answers in about a minute, which a title or a spoken summary
 * cannot wait for. 1 turns away only speed 0, a 500-token answer over 52 s.
 * fast needs none, because it ranks by speed.
 */
export const NEED_SPEED_FLOOR: Readonly<Partial<Record<RankedModelNeed, number>>> = { cheap: 1 };

/** One row a need picked, with the effort it should run at (absent: the row's own default). */
export interface ModelPick {
  provider: string;
  id: string;
  effort?: EffortLevel;
}

/**
 * The effort a pick by need runs a row at, which is also where its speed grade
 * is measured. A rung is a level other than `off` (an absence) and `adaptive`
 * (a delegation):
 *   1. its lowest rung, when that is `minimal` or `low` (GPT-6 Luna at low, as
 *      the operator put it);
 *   2. otherwise `off`, when the row can turn thinking off: a row whose lowest
 *      rung is `high` would think in full for a title;
 *   3. otherwise its lowest rung;
 *   4. otherwise nothing: a row with no control (a non-reasoning row, or one
 *      that only self-calibrates) runs at its own default.
 */
export function pickEffort(spec: EffortSpec): EffortLevel | undefined {
  const rungs = spec.levels
    .filter((level) => level !== "off" && level !== "adaptive")
    .toSorted((a, b) => EFFORT_LEVEL_ORDER.indexOf(a) - EFFORT_LEVEL_ORDER.indexOf(b));
  const lowest = rungs[0];
  if (lowest === "minimal" || lowest === "low") {
    return lowest;
  }
  if (spec.levels.includes("off") && spec.levels.length > 1) {
    return "off";
  }
  return lowest;
}

/**
 * The power a pick checks its floor against: the row at the effort it will
 * run. At `off` that is weaker than the default-effort grade, so it is the
 * row's `powerOff` where the model is measured with thinking off, and one
 * point below its power otherwise. At a thinking rung it is the power grade.
 */
function pickPower(grades: { power: number; powerOff?: number }, effort: EffortLevel | undefined): number {
  return effort === "off" ? (grades.powerOff ?? grades.power - 1) : grades.power;
}

type NeedCandidate = {
  row: CuratedModel;
  /** The effort the pick runs the row at (pickEffort). */
  effort: EffortLevel | undefined;
  /** The row's power at that effort (pickPower): the floor and the tie-break read it. */
  power: number;
  speed: number;
  cost: number;
  /**
   * The row's own cost grade, from its list price. It differs from `cost` only
   * on a provider served on a plan, where it stands in for how fast the row
   * spends the plan's quota: among rows a plan pays for, the lower one goes first.
   */
  listCost: number;
  providerIndex: number;
  rowIndex: number;
};

const needRankCache = new Map<string, ModelPick[]>();
let needRankSnapshot: CatalogueSnapshot | undefined;
const NEED_RANK_CACHE_CAP = 64;

/**
 * The catalogue's ranking of the rows a need can use, among `providers` (the
 * instance's connected providers, in its provider order), best first.
 *
 * A candidate dispatches, takes text, is not a chat-unsupported specialist,
 * carries power and speed, clears the need's power floor at the effort it will
 * run and its speed floor (`NEED_SPEED_FLOOR`, cheap only), and belongs to a
 * provider whose terms allow unattended work (`account.unattended`). Its
 * effective cost is its cost grade, or 0 when its provider is served on a plan
 * for this instance (`servedOnPlan`, the one account-plan predicate's answer).
 *
 *   - cheap: the lowest effective cost; then the lower list-price cost (on a
 *     plan, the row that spends the quota slower); then the higher speed; then
 *     the higher power; then provider order; then row order.
 *   - fast: a row that costs nothing first (plan-served), per-token rows only
 *     after; then the highest speed; then the lower effective cost; then the
 *     lower list-price cost; then the higher power; then provider order; then
 *     row order.
 *
 * Plan-served rows lead both needs: a per-token row costs real money on every
 * call, and routing it in unasked is the leak old tracker #37 was. The list
 * then gives each provider's best row before any provider's second one, so a
 * fallback reaches another provider first, as the implicit default does: among
 * the rows that cost nothing first, then among the rest, so that spreading
 * never puts a per-token row ahead of a plan row.
 * Every row runs at `pickEffort`, and its floor is checked at that effort
 * (`pickPower`). Memoised on the catalogue in hand
 * and the arguments, so it is cheap on a hot path.
 */
export function curatedPicksForNeed(
  need: RankedModelNeed,
  params: { providers: readonly string[]; servedOnPlan?: ReadonlySet<string> },
): ModelPick[] {
  const snapshot = currentCatalogue();
  if (needRankSnapshot !== snapshot) {
    needRankCache.clear();
    needRankSnapshot = snapshot;
  }
  const plan = [...(params.servedOnPlan ?? [])].toSorted();
  const key = `${need}|${params.providers.join(",")}|${plan.join(",")}`;
  const cached = needRankCache.get(key);
  if (cached) {
    return cached.map((pick) => ({ ...pick }));
  }
  const floor = NEED_POWER_FLOOR[need];
  const speedFloor = NEED_SPEED_FLOOR[need] ?? 0;
  const candidates: NeedCandidate[] = [];
  params.providers.forEach((provider, providerIndex) => {
    if (curatedProviderAccount(provider)?.unattended === false) {
      return;
    }
    const onPlan = params.servedOnPlan?.has(provider) === true;
    curatedRowsForProvider(provider).forEach((row, rowIndex) => {
      if (row.manualOnly === true) {
        return;
      }
      // A pick reads the provider group only: the model on this provider.
      const grades = providerGradesOf(row);
      if (!row.api || !row.input.includes("text") || grades?.cost === undefined) {
        return;
      }
      const effort = pickEffort(effectiveEffortSpec(row));
      const power = pickPower(grades, effort);
      if (effectiveCapabilities(row).chat === "unsupported" || power < floor || grades.speed < speedFloor) {
        return;
      }
      candidates.push({
        row,
        effort,
        power,
        speed: grades.speed,
        cost: onPlan ? 0 : grades.cost,
        listCost: grades.cost,
        providerIndex,
        rowIndex,
      });
    });
  });
  const tail = (a: NeedCandidate, b: NeedCandidate) =>
    b.power - a.power || a.providerIndex - b.providerIndex || a.rowIndex - b.rowIndex;
  const order =
    need === "cheap"
      ? (a: NeedCandidate, b: NeedCandidate) =>
          a.cost - b.cost || a.listCost - b.listCost || b.speed - a.speed || tail(a, b)
      : (a: NeedCandidate, b: NeedCandidate) =>
          Number(a.cost > 0) - Number(b.cost > 0) ||
          b.speed - a.speed ||
          a.cost - b.cost ||
          a.listCost - b.listCost ||
          tail(a, b);
  const ranked = candidates.toSorted(order);
  // Each provider's best row before any provider's second, so a fallback reaches
  // another provider first; but within rows that cost nothing, then within the
  // rest, so a per-token row never falls in ahead of a plan row.
  const spread = (group: NeedCandidate[]): NeedCandidate[] => {
    const firstOfProvider = new Set<string>();
    const leaders: NeedCandidate[] = [];
    const rest: NeedCandidate[] = [];
    for (const candidate of group) {
      if (firstOfProvider.has(candidate.row.provider)) {
        rest.push(candidate);
      } else {
        firstOfProvider.add(candidate.row.provider);
        leaders.push(candidate);
      }
    }
    return [...leaders, ...rest];
  };
  const spreadRanked = [
    ...spread(ranked.filter((candidate) => candidate.cost === 0)),
    ...spread(ranked.filter((candidate) => candidate.cost > 0)),
  ];
  const picks = spreadRanked.map(
    ({ row, effort }): ModelPick => ({ provider: row.provider, id: row.id, ...(effort ? { effort } : {}) }),
  );
  if (needRankCache.size >= NEED_RANK_CACHE_CAP) {
    needRankCache.clear();
  }
  needRankCache.set(key, picks);
  return picks.map((pick) => ({ ...pick }));
}

/**
 * The cheap need for one provider: the id of the row a pick by `cheap` takes
 * when `provider` is the only one in play (`curatedPicksForNeed`), so it is
 * the provider's lowest-cost graded row that still does text work and
 * categorisation, clearing the cheap floors at the effort a pick runs it at.
 * Undefined when no row of the provider qualifies, and for a provider whose
 * terms rule out unattended work (`account.unattended: false`), so the caller
 * tries another provider or keeps its own model. A plan changes nothing here:
 * within one provider the order is the same on a plan and per token. The id
 * carries no effort; a caller that wants the pick's effort reads
 * `curatedPicksForNeed` itself.
 */
export function cheapestCuratedChatModelForProvider(provider: string): string | undefined {
  return curatedPicksForNeed("cheap", { providers: [provider] })[0]?.id;
}

/**
 * Catalogue-derived, model-agnostic list of every curated model graded
 * `native` for `role`, flagship-first within each provider group and in
 * catalogue provider order (Anthropic first). The Model Router resolves a
 * `{ role }` route through this so a capability route (e.g. the coding route)
 * NEVER pins model ids: as the catalogue's grades change, the route follows
 * automatically. The only place model ids live is the catalogue files.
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
export function curatedModelsForRole(role: ModelRole): string[] {
  const cache = derivedCache().modelsByRole;
  const cached = cache.get(role);
  if (cached) {
    return [...cached];
  }
  const out: string[] = [];
  for (const rows of view().rowGroups) {
    const eligible = rows.filter((m) => {
      if (m.manualOnly === true) {
        return false;
      }
      const caps = readEffectiveCapabilities(m);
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
  cache.set(role, out);
  return [...out];
}

/**
 * One row Auto may choose (agents/auto-model): what the decision model is
 * shown of it, and the effort levels its answer is clamped to.
 */
export interface AutoModelRow {
  provider: string;
  id: string;
  name: string;
  /** The model across providers (index.jsonc `families`); rows of one family are one choice. */
  family?: string;
  tagline?: string;
  /** Public release date, ISO YYYY-MM-DD, when the catalogue has it. */
  releasedAt?: string;
  contextWindow?: number;
  vision: boolean;
  effort: EffortSpec;
  grades: ProjectedGrades;
}

/**
 * A provider's rows Auto may choose, in file order: dispatchable, taking text,
 * able to chat and graded `native` for agentic work, since a chat's model
 * drives its tool loop. A disabled row is left out, as the media chain leaves
 * it out.
 */
export function curatedAutoModelRows(provider: string): AutoModelRow[] {
  return curatedRowsForProvider(provider).flatMap((row): AutoModelRow[] => {
    if (row.manualOnly === true) {
      return [];
    }
    const caps = effectiveCapabilities(row);
    if (!row.api || !row.input.includes("text") || caps.chat === "unsupported" || caps.agentic !== "native") {
      return [];
    }
    if (isDisabledModel(`${row.provider}/${row.id}`)) {
      return [];
    }
    return [
      {
        provider: row.provider,
        id: row.id,
        name: row.name,
        ...(row.family ? { family: row.family } : {}),
        ...(row.tagline ? { tagline: row.tagline } : {}),
        ...(row.releasedAt ? { releasedAt: row.releasedAt } : {}),
        ...(row.contextWindow ? { contextWindow: row.contextWindow } : {}),
        vision: caps.vision !== "unsupported" && row.input.includes("image"),
        effort: effectiveEffortSpec(row),
        grades: gradesOf(row),
      },
    ];
  });
}

/**
 * FIRST-CLASS FALLBACK CHAIN for the media tools (image / pdf): each provider
 * group's recommended dispatchable row that accepts `kind` input (else its
 * first such row), excluding chat-unsupported specialists (image generators)
 * and disabled rows, in catalogue provider order (Anthropic first).
 *
 * FUTURE AGENTS — the catalogue is the ONLY source of model truth. Fallback
 * chains and model choices are derived HERE from the rows' input tags and
 * capability grades; when you refresh the catalogue (add or retire models),
 * nothing else needs touching: the image tool (src/agents/tools/image-tool.ts)
 * and pdf tool (pdf-tool.ts) follow automatically. NEVER pin a
 * `provider/model` id inside a tool or a test: pinned ids rot as the
 * catalogue moves and the tool starts failing with "Unknown model: …"
 * (exactly how oc_image broke on 2026-07-02).
 * If a tool needs a different capability slice, add a helper HERE that derives
 * it from the rows (tags + capabilities), and grade the rows instead.
 */
export function curatedMediaFallbackChain(kind: "image" | "document"): string[] {
  const cache = derivedCache().mediaFallbackChain;
  const cached = cache[kind];
  if (cached) {
    return [...cached];
  }
  const rowGroups = view().rowGroups;
  const flagshipPerProvider = (accepts: (m: CuratedModel) => boolean): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rows of rowGroups) {
      const eligible = rows.filter((m) => {
        if (!m.api || m.manualOnly === true || !accepts(m)) {
          return false;
        }
        if (readEffectiveCapabilities(m).chat === "unsupported") {
          return false;
        }
        return !isDisabledModel(`${m.provider}/${m.id}`);
      });
      // Flagship-first within the provider block: hoist the provider's
      // `recommended` row (when eligible) ahead of its siblings, matching
      // curatedModelsForRole and curatedJudgementChain so presentation order
      // never puts a non-recommended tier ahead of the default.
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
  };

  if (kind === "image") {
    const built = flagshipPerProvider((m) => m.input.includes("image"));
    cache.image = built;
    return [...built];
  }
  // document: providers with native PDF input lead; image-capable providers
  // follow (the pdf tool's extraction fallback renders PDF pages to images,
  // so any vision model can still serve a PDF).
  const native = flagshipPerProvider((m) => m.input.includes("document"));
  const nativeProviders = new Set(native.map((ref) => ref.slice(0, ref.indexOf("/"))));
  const extraction = flagshipPerProvider((m) => m.input.includes("image")).filter(
    (ref) => !nativeProviders.has(ref.slice(0, ref.indexOf("/"))),
  );
  const built = [...native, ...extraction];
  cache.document = built;
  return [...built];
}

function imageModelIdsIndex(): ReadonlyMap<string, readonly string[]> {
  const derived = derivedCache();
  if (derived.imageModelIdsByProvider) {
    return derived.imageModelIdsByProvider;
  }
  const byProvider = new Map<string, string[]>();
  for (const rows of view().rowGroups) {
    for (const m of rows) {
      if (readEffectiveCapabilities(m).image === "native" && !isDisabledModel(`${m.provider}/${m.id}`)) {
        const list = byProvider.get(m.provider);
        if (list) {
          list.push(m.id);
        } else {
          byProvider.set(m.provider, [m.id]);
        }
      }
    }
  }
  derived.imageModelIdsByProvider = byProvider;
  return byProvider;
}

/**
 * The image-generation model ids the catalogue offers for one provider, in
 * catalogue order (the first is the one an unpinned request leads with, see
 * curatedImageGenerationChain). Image adapters that must advertise a model
 * list read it from here rather than keeping a copy, so action="list" and the
 * Images selector can never show two different lists for a curated provider.
 */
export function curatedImageModelIdsForProvider(provider: string): string[] {
  return [...(imageModelIdsIndex().get(provider) ?? EMPTY_STRINGS)];
}

/**
 * FIRST-CLASS PROVIDER CHAIN for judgment models: the leading
 * `judgement: "native"` row per provider, in catalogue provider order. The
 * judgment equivalent of curatedImageGenerationChain, and it exists for the
 * same reason: no judge code anywhere names a provider or a model. The judge
 * service walks this chain and takes the first provider that has a credential,
 * so a judgment vendor on a wire the judge speaks is a catalogue provider file
 * with its `judgementApi` and nothing else (curatedJudgementWire).
 *
 * Like the image chain it does NOT exclude `chat: "unsupported"` rows (judgment
 * models are exactly that) and does not require `api` (they are display-only;
 * dispatch runs through the judge adapters, not the chat registry).
 */
export function curatedJudgementChain(): string[] {
  const derived = derivedCache();
  if (derived.judgementChain) {
    return [...derived.judgementChain];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rows of view().rowGroups) {
    const eligible = rows.filter(
      (m) =>
        m.manualOnly !== true &&
        readEffectiveCapabilities(m).judgement === "native" &&
        !isDisabledModel(`${m.provider}/${m.id}`),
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
  derived.judgementChain = out;
  return [...out];
}

function judgementModelIdsIndex(): ReadonlyMap<string, readonly string[]> {
  const derived = derivedCache();
  if (derived.judgementModelIdsByProvider) {
    return derived.judgementModelIdsByProvider;
  }
  const byProvider = new Map<string, string[]>();
  for (const rows of view().rowGroups) {
    for (const m of rows) {
      if (readEffectiveCapabilities(m).judgement === "native" && !isDisabledModel(`${m.provider}/${m.id}`)) {
        const list = byProvider.get(m.provider);
        if (list) {
          list.push(m.id);
        } else {
          byProvider.set(m.provider, [m.id]);
        }
      }
    }
  }
  derived.judgementModelIdsByProvider = byProvider;
  return byProvider;
}

/** The judgment model ids the catalogue offers for one provider, in catalogue order. */
export function curatedJudgementModelIdsForProvider(provider: string): string[] {
  return [...(judgementModelIdsIndex().get(provider) ?? EMPTY_STRINGS)];
}

/**
 * The models that can answer judgement questions after the `native` ones: rows
 * graded `judgement: "limited"`, as `provider/id`, in catalogue order. OpenAI's
 * gpt-6-luna (its Decisions API) and a gateway's decision models are such rows.
 * They are the judge's fallbacks (`curatedJudgementFallbackChain`), and a call or
 * the operator may also name one. Kept apart from the `native` rows because a
 * chat model's id is also a judgement id there, and
 * `curatedJudgementModelIdsForProvider` is how search ranking tells a judgement
 * model from a chat model.
 */
export function curatedJudgementOptInRefs(): string[] {
  const derived = derivedCache();
  if (!derived.judgementOptInRefs) {
    derived.judgementOptInRefs = judgementOptInRows().map((m) => `${m.provider}/${m.id}`);
  }
  return [...derived.judgementOptInRefs];
}

/**
 * The judge's fallbacks: each provider's first `limited` row, for the providers
 * with no `native` row, lowest `judgementFallbackRank` first (absent is 0) and in
 * catalogue provider order within a rank. The judge takes them after the `native`
 * chain, so a tenant whose only judging account is OpenAI, Vercel AI Gateway or
 * OpenRouter still has a judge (operator, 2026-11-08: "the system should use a
 * decision model when it has access to one"). A provider that joins later takes a
 * rank, so it sits behind the fallbacks that tenants already route through,
 * wherever the index places it.
 */
export function curatedJudgementFallbackChain(): string[] {
  return curatedJudgementFallbacks().map((fallback) => fallback.ref);
}

/**
 * The judge's fallbacks with the rank each stands at (`curatedJudgementFallbackChain`),
 * so a decisions endpoint can take its place among them by a rank of its own
 * (judge/judgement-providers.ts).
 */
export function curatedJudgementFallbacks(): Array<{ ref: string; rank: number }> {
  const derived = derivedCache();
  if (!derived.judgementFallbacks) {
    const leading = new Set(curatedJudgementChain().map((ref) => ref.slice(0, ref.indexOf("/"))));
    const firstRows: CuratedModel[] = [];
    for (const m of judgementOptInRows()) {
      if (leading.has(m.provider)) {
        continue;
      }
      leading.add(m.provider);
      firstRows.push(m);
    }
    // A stable sort: equal ranks keep the catalogue's provider order.
    derived.judgementFallbacks = firstRows
      .map((m) => ({ ref: `${m.provider}/${m.id}`, rank: m.judgementFallbackRank ?? 0 }))
      .toSorted((a, b) => a.rank - b.rank);
  }
  return derived.judgementFallbacks.map((entry) => ({ ...entry }));
}

/**
 * The wire a provider's decision rows speak and, where it is not the wire's
 * own, the path of its decisions endpoint against the connection's base
 * (`judgementApi`, `judgementPath`), or undefined when its file names none.
 * The judge builds its adapter for the provider from this alone
 * (judge/wires.ts), so a provider on a known wire needs no code.
 */
export function curatedJudgementWire(provider: string): { api: JudgementApi; path?: string } | undefined {
  const entry = view().providersById.get(provider.trim());
  if (!entry?.judgementApi) {
    return undefined;
  }
  return { api: entry.judgementApi, ...(entry.judgementPath ? { path: entry.judgementPath } : {}) };
}

/**
 * A decision model's limits for one request, as its row states them
 * (`judgementLimits`), or undefined when the row states none or there is no
 * row (a decisions endpoint's model). A row's other ids and dated ids
 * resolve to it, as the tokenizer family's lookup does.
 */
export function curatedJudgementLimits(provider: string, id: string): JudgementLimits | undefined {
  const limits = findCuratedRowFuzzy(provider, id)?.judgementLimits;
  return limits ? { ...limits } : undefined;
}

function judgementOptInRows(): readonly CuratedModel[] {
  const derived = derivedCache();
  if (derived.judgementOptInRows) {
    return derived.judgementOptInRows;
  }
  const rows: CuratedModel[] = [];
  const byProvider = new Map<string, string[]>();
  for (const group of view().rowGroups) {
    for (const m of group) {
      if (
        m.manualOnly !== true &&
        readEffectiveCapabilities(m).judgement === "limited" &&
        !isDisabledModel(`${m.provider}/${m.id}`)
      ) {
        rows.push(m);
        const list = byProvider.get(m.provider);
        if (list) {
          list.push(m.id);
        } else {
          byProvider.set(m.provider, [m.id]);
        }
      }
    }
  }
  derived.judgementOptInRows = rows;
  derived.judgementOptInIdsByProvider = byProvider;
  return rows;
}

/** The decision models one provider offers for choosing: the `native` rows, then the `limited` ones. */
export function curatedJudgementOfferedModelIdsForProvider(provider: string): string[] {
  judgementOptInRows();
  const optIn = derivedCache().judgementOptInIdsByProvider?.get(provider) ?? EMPTY_STRINGS;
  return [...(judgementModelIdsIndex().get(provider) ?? EMPTY_STRINGS), ...optIn];
}

/**
 * FIRST-CLASS PROVIDER CHAIN for image generation: the leading `image: "native"`
 * row per provider, in catalogue provider order, flagship-first within each
 * provider.
 *
 * This is the image equivalent of `curatedMediaFallbackChain`, and it exists so
 * that no image-selection code anywhere has to name a provider or a model. It
 * deliberately returns full `<provider>/<id>` refs rather than provider ids: the
 * catalogue owns WHICH model each provider leads with, so the runtime never has
 * to fall back on an adapter's own `defaultModel` for a curated provider.
 *
 * ORDER IS THE CATALOGUE'S DECISION, not the caller's. Whichever provider sits
 * higher in the index wins when several are connected. That is the single
 * lever: to change image-generation priority, move the provider in
 * `models/index.jsonc` -- never reintroduce a preference list in a tool or
 * runtime (there was a hardcoded `["openai", "google"]` in
 * image-generation/runtime.ts until 2026-08-14, which silently outranked every
 * other connected provider and could not be steered from the catalogue at all).
 *
 * NOTE on billing: per the header, plan-billed vs per-token is DERIVED from
 * provider + credential, never a row field, so it cannot be a sort key here. If
 * subscription-served image generation should outrank per-token, that is
 * expressed by provider order in the index.
 *
 * Unlike the media chain this does NOT exclude `chat: "unsupported"` rows --
 * image generators are exactly that -- and does not require `api`, since image
 * rows are display-only (dispatch runs through the image adapters, not the chat
 * registry).
 */
export function curatedImageGenerationChain(): string[] {
  const derived = derivedCache();
  if (derived.imageGenerationChain) {
    return [...derived.imageGenerationChain];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rows of view().rowGroups) {
    const eligible = rows.filter(
      (m) =>
        m.manualOnly !== true &&
        readEffectiveCapabilities(m).image === "native" &&
        !isDisabledModel(`${m.provider}/${m.id}`),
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
  derived.imageGenerationChain = out;
  return [...out];
}

// ── Coding-harness model namespaces ──────────────────────────────────────────
// The coding harnesses each expose their models in their OWN CLI namespace,
// which may differ from the catalogue ids. The Model Router + curated rows
// still CHOOSE the model (recommendation lives only in the rows); this layer
// only TRANSLATES that choice into the id the harness CLI actually accepts, the
// way each harness's definition says (`models.control`, canon/harnesses/):
//
//   catalogue-name       the row's `harnessNames[key]`: the row the ref names, or
//                        the row that superseded it; else the bare id (Claude Code).
//   bare-without-effort  the bare advertised id, effort a separate config option
//                        (Codex).
//   bare                 the bare catalogue id, best-effort (every other harness,
//                        and a name no definition holds).
//
// A harness on its own sign-in (`models.own`, Antigravity CLI) takes the part
// of its own ref after `<harness>/`, its model option's value.
//
// Translation is idempotent (re-translating an already-harness-native id is a no-op),
// so it is safe to apply at every model-set chokepoint.

/**
 * Translate a model reference (a catalogue `<provider>/<id>` ref, or a bare/native id)
 * into the id the given coding harness's CLI accepts. Idempotent; a harness
 * whose names the catalogue carries (`harnessNames`) gets the row's name, and
 * anything else gets the bare id (best-effort: the control plane falls back to
 * the harness default if the id is rejected).
 */
export function harnessModelIdFor(harness: string, modelRef: string): string {
  const ref = modelRef.trim();
  const bare = ref.includes("/") ? ref.slice(ref.lastIndexOf("/") + 1) : ref;
  const definition = harnessDefinitionOf(harness);
  // A harness on its own sign-in names its models by its definition's own list (`canon/harnesses/own-models.ts`).
  const own = definition ? harnessOwnModelValue(definition, ref) : undefined;
  if (own) {
    return own;
  }
  const control = definition?.models.control;
  if (control?.kind === "bare-without-effort") {
    // ACPX 0.12+ exposes Codex models as bare advertised IDs and exposes reasoning
    // effort as a separate session config option. Strip legacy effort suffixes so an
    // old persisted route remains compatible after the adapter upgrade.
    return bare.replace(/\[[^\]]+\]\s*$/, "");
  }
  if (control?.kind === "catalogue-name" && isHarnessNameKey(control.key)) {
    if (isCuratedHarnessName(control.key, bare)) {
      return bare; // already one of the adapter's own names
    }
    return resolveCuratedHarnessName(control.key, ref)?.name ?? bare;
  }
  return bare;
}

function isHarnessNameKey(key: string): key is HarnessNameKey {
  return (HARNESS_NAME_KEYS as readonly string[]).includes(key);
}

// ── Names: other ids, aliases, default purposes and harness names ──────────
// Read at call time from the catalogue in hand, so a hosted revision that moves
// an alias or adds a spelling reaches every reader at once. Nothing here keeps
// a table of its own: the rows are the only place a name lives.

/**
 * The id of the current row that `id` names on `provider`: the row's own id,
 * or one of its otherIds, ignoring case. Anything else comes back unchanged: a
 * superseded key (moving it is curatedSuccessor's job), an unknown id, an
 * uncurated provider. This is how a spelling becomes the row id before the id
 * is sent anywhere.
 */
export function curatedCanonicalModelId(provider: string, id: string): string {
  return findCuratedRow(provider, id)?.id ?? id;
}

/**
 * The full id a bare model name stands for on a provider whose ids carry the
 * model maker's prefix (`<maker>/<model>`, as a gateway's do): the one current
 * row whose id or other id is `<maker>/<name>`, answered as the row's id, or
 * else the one superseded key that is, answered as written for the superseded
 * pass to move. Case is ignored. Undefined when `name` already has a prefix,
 * or when no id or more than one id ends with it.
 */
export function curatedMakerPrefixedModelId(provider: string, name: string): string | undefined {
  const bare = name.trim().toLowerCase();
  if (!bare || bare.includes("/")) {
    return undefined;
  }
  const endsWithName = (id: string): boolean => {
    const slash = id.indexOf("/");
    return slash > 0 && id.slice(slash + 1).toLowerCase() === bare;
  };
  const rows = curatedRowsForProvider(provider).filter((row) => namesOf(row).some(endsWithName));
  if (rows.length > 0) {
    return rows.length === 1 ? rows[0]?.id : undefined;
  }
  const superseded = view().providersById.get(provider.trim())?.superseded ?? {};
  const keys = Object.keys(superseded).filter(endsWithName);
  return keys.length === 1 ? keys[0] : undefined;
}

/**
 * The id to SEND for `provider/id`: a spelling becomes its row's id, and a
 * superseded id (a dated snapshot of one included) becomes the row that
 * replaced it. Anything else passes as written. For a path that takes a model
 * id straight from a request or a config entry and dispatches it, with no pin,
 * chain or config pass in between (a media or image provider's model field).
 */
export function curatedDispatchModelId(provider: string, id: string): string {
  const canonical = curatedCanonicalModelId(provider, id);
  return curatedSuccessor(provider, canonical) ?? canonical;
}

/** The alias an operator types for the row `provider/id` names (by id or other id), or undefined. */
export function curatedAliasFor(provider: string, id: string): string | undefined {
  return findCuratedRow(provider, id)?.alias;
}

/** The current row an alias names, ignoring case, or undefined. Aliases are unique across the catalogue. */
export function curatedAliasRef(alias: string): { provider: string; id: string } | undefined {
  const name = alias.trim().toLowerCase();
  if (!name) {
    return undefined;
  }
  const found = rowIndex().byAlias.get(name);
  return found ? { provider: found.provider, id: found.id } : undefined;
}

/**
 * The id of the row that is `provider`'s default for `purpose`, or undefined
 * when it has none. A chat purpose reads the chat rows; a speech,
 * transcription, realtime or embedding purpose reads that kind's block.
 */
export function curatedDefaultFor(provider: string, purpose: DefaultPurpose | KindPurpose): string | undefined {
  return defaultRowFor(provider, purpose)?.id;
}

/** Every provider's default for `purpose`, in catalogue order (the index's provider order). */
export function curatedDefaultsFor(purpose: DefaultPurpose | KindPurpose): Array<{ provider: string; id: string }> {
  return currentCatalogue().providers.flatMap((entry) => {
    const row = defaultRowFor(entry.id, purpose);
    return row ? [{ provider: entry.id, id: row.id }] : [];
  });
}

function defaultRowFor(provider: string, purpose: string): { id: string } | undefined {
  const kind = kindOfPurpose(purpose);
  const rows: ReadonlyArray<{ id: string; defaultFor?: readonly string[] }> = kind
    ? curatedKindModels(kind, provider)
    : curatedRowsForProvider(provider);
  return rows.find((row) => row.defaultFor?.includes(purpose));
}

// ── Models of other kinds ───────────────────────────────────────────────────
// Speech, transcription, realtime and embedding models live in their own block
// of a provider file, never among its chat rows, so nothing above sees them.
// These read them, at call time, from the catalogue in hand.

function kindBlock<K extends ModelKind>(kind: K, provider: string): LoadedKindBlock<K> | undefined {
  return view().providersById.get(provider.trim())?.kinds?.[kind];
}

/** The current rows of `kind` on one provider (by provider id), in file order; empty when it has none. */
export function curatedKindModels<K extends ModelKind>(kind: K, provider: string): ReadonlyArray<CuratedKindModel<K>> {
  return kindBlock(kind, provider)?.models ?? [];
}

/**
 * The current row of `kind` that `id` names on `provider`: the row's id or one
 * of its other ids, ignoring case, or a DATED snapshot of either
 * (`<row>-2025-12-15`). Only a date suffix counts, so a sibling (`tts-1-hd`)
 * never falls onto its base row (`tts-1`). Undefined for anything else.
 */
export function curatedKindModel<K extends ModelKind>(
  kind: K,
  provider: string,
  id: string,
): CuratedKindModel<K> | undefined {
  const lower = id.trim().toLowerCase();
  if (!lower) {
    return undefined;
  }
  const rows = curatedKindModels(kind, provider);
  const names = (row: CuratedKindModel<K>) => [row.id, ...(row.otherIds ?? [])].map((name) => name.toLowerCase());
  return (
    rows.find((row) => names(row).includes(lower)) ??
    rows.find((row) => names(row).some((name) => isDatedSnapshotOf(lower, name)))
  );
}

/**
 * The current row of `kind` that replaces `provider/id` (or a dated snapshot
 * of it), or undefined when `id` names a current row or nothing the block
 * knows.
 */
export function curatedKindSuccessor(kind: ModelKind, provider: string, id: string): string | undefined {
  if (curatedKindModel(kind, provider, id)) {
    return undefined;
  }
  const lower = id.trim().toLowerCase();
  const superseded = kindBlock(kind, provider)?.superseded ?? {};
  for (const [key, successor] of Object.entries(superseded)) {
    const base = key.toLowerCase();
    if (lower === base || isDatedSnapshotOf(lower, base)) {
      return successor;
    }
  }
  return undefined;
}

/**
 * The id to SEND for a `kind` model on `provider`: a spelling becomes its
 * row's id and a superseded id its successor's, so a stored voice or memory
 * setting follows the catalogue without a config pass. Anything else passes as
 * written.
 */
export function curatedKindDispatchId(kind: ModelKind, provider: string, id: string): string {
  return curatedKindModel(kind, provider, id)?.id ?? curatedKindSuccessor(kind, provider, id) ?? id;
}

/** The providers, in catalogue order, with a current row of `kind` that `id` names. */
export function curatedKindProviders(kind: ModelKind, id: string): string[] {
  return currentCatalogue()
    .providers.filter((entry) => curatedKindModel(kind, entry.id, id) !== undefined)
    .map((entry) => entry.id);
}

/** True when `id` (lowercase) is `name` (lowercase) with a date suffix: `-20250320` or `-2025-03-20`. */
function isDatedSnapshotOf(id: string, name: string): boolean {
  return id.startsWith(name) && DATED_SNAPSHOT_SUFFIX.test(id.slice(name.length));
}

/**
 * Every model a bare name (one with no provider) can mean in the catalogue in
 * hand. An alias names exactly one row. Otherwise each provider where the name
 * is a current row's id or other id (answered as that row's id), a dated
 * snapshot of one, or a superseded key (both answered as given, for the
 * superseded pass to move) is a candidate, in catalogue order. One candidate is
 * an unambiguous reading. Several are for the caller to choose between by what
 * is connected, never by catalogue order.
 */
export function curatedBareModelCandidates(name: string): Array<{ provider: string; id: string }> {
  const bare = name.trim();
  if (!bare || bare.includes("/")) {
    return [];
  }
  const aliased = curatedAliasRef(bare);
  if (aliased) {
    return [aliased];
  }
  return currentCatalogue().providers.flatMap((entry) => {
    const row = findCuratedRow(entry.id, bare);
    if (row) {
      return [{ provider: entry.id, id: row.id }];
    }
    if (isCurrentRowOrDatedSnapshot(entry.id, bare) || curatedSuccessor(entry.id, bare)) {
      return [{ provider: entry.id, id: bare }];
    }
    return [];
  });
}

/** True when `name` is one of `harness`'s own model names in the catalogue in hand, so it passes through untranslated. */
export function isCuratedHarnessName(harness: HarnessNameKey, name: string): boolean {
  const lower = name.trim().toLowerCase();
  return view().rowGroups.some((rows) => rows.some((row) => row.harnessNames?.[harness]?.toLowerCase() === lower));
}

/** What a model reference resolves to for a harness (see resolveCuratedHarnessName). */
export interface CuratedHarnessResolution {
  provider: string;
  /** The current row the reference names, or the row that replaced it. */
  id: string;
  /** That row's name in the harness's vocabulary, when it has one. */
  name?: string;
  /** True when the reference was a superseded id, so `id` is its successor. */
  superseded: boolean;
}

/**
 * Resolves a model reference for a coding harness: the current row it names
 * (its id, an other id, or a dated snapshot of it), or for a superseded id the
 * row that replaced it, with that row's name in the harness's vocabulary when it
 * has one. A `<provider>/<id>` reference on a curated provider is looked up
 * there. Anything else is looked up by its last path segment on every provider
 * whose rows carry names for this harness. Undefined when nothing resolves.
 * Whether to send the harness name for a CURRENT row is the caller's policy.
 */
export function resolveCuratedHarnessName(
  harness: HarnessNameKey,
  modelRef: string,
): CuratedHarnessResolution | undefined {
  const ref = modelRef.trim();
  const slash = ref.indexOf("/");
  const prefix = slash > 0 ? ref.slice(0, slash) : "";
  const onProvider = prefix !== "" && isCuratedProvider(prefix);
  const id = onProvider ? ref.slice(slash + 1) : ref.slice(ref.lastIndexOf("/") + 1);
  if (!id) {
    return undefined;
  }
  const providers = onProvider
    ? [prefix]
    : currentCatalogue()
        .providers.filter((entry) => entry.models.some((row) => row.harnessNames?.[harness] !== undefined))
        .map((entry) => entry.id);
  for (const provider of providers) {
    const row = findCuratedRowFuzzy(provider, id);
    if (row) {
      return { provider, id: row.id, name: row.harnessNames?.[harness], superseded: false };
    }
    const successor = curatedSuccessor(provider, id);
    const replacement = successor ? findCuratedRow(provider, successor) : undefined;
    if (replacement) {
      return { provider, id: replacement.id, name: replacement.harnessNames?.[harness], superseded: true };
    }
  }
  return undefined;
}

// ── Disabled models ─────────────────────────────────────────────────────────
// Rows paused on purpose. Each provider file keeps them in FULL under
// `disabled`, so they come back cleanly: they are not current rows, so they are
// neither registered nor shown anywhere. This is the reversible cousin of
// `removed` (a deliberate pause, not a permanent withdrawal).

/**
 * Every disabled `provider/id`, read once at import. CAPTURED AT IMPORT: a
 * catalogue swapped in later does not change it; isDisabledModel answers live.
 */
export const DISABLED_MODEL_IDS: readonly string[] = view().disabled.map((m) => `${m.provider}/${m.id}`);

/** True if `modelRef` (a `<provider>/<id>` ref or bare id) names a disabled model. */
export function isDisabledModel(modelRef: string): boolean {
  const ref = modelRef.trim();
  const current = view();
  return current.disabledExact.has(ref) || current.disabledIds.has(ref);
}

// ── Curated id lists (flagship-first) ───────────────────────────────────────
// Provider model-id lists in presentation order. CAPTURED AT IMPORT: each is
// read from the catalogue in hand when this module loads, so a catalogue
// swapped in later does not change them. Read CURATED.<group> or
// curatedRowsForProvider at the moment you need the rows instead.
export const CURATED_GOOGLE_IDS: readonly string[] = CURATED.google.map((m) => m.id);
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
 * stale routing pin should be rewritten to. The curated arrays are
 * PRESENTATION-ordered, so array[0] is NOT the routing default: rewriting a
 * stale pin to array[0] could silently swap the recommended row for a pricier
 * one. Mirrors the recommended-row preference of flagshipForProvider,
 * firstModelByProvider and curatedModelsForRole.
 */
export function recommendedModelForProvider(provider: string): string | null {
  // A group key ("codex") or a provider id ("openai-codex"): any provider in
  // the catalogue answers, so a new provider needs no edit here.
  const key = provider.trim();
  const rows = view().groups[GROUP_KEY_BY_PROVIDER[key] ?? key];
  if (!rows || rows.length === 0) {
    return null;
  }
  const recommended = rows.find((m) => m.recommended === true);
  return (recommended ?? rows.find((m) => m.manualOnly !== true))?.id ?? null;
}

/**
 * True when `provider`/`id` (matching a current row's own id or any `otherIds`,
 * case-insensitively) is marked `manualOnly: true` in the catalogue in hand.
 */
export function isCuratedManualOnly(provider: string, id: string): boolean {
  return findCuratedRow(provider, id)?.manualOnly === true;
}

// ── Capability lookups ──────────────────────────────────────────────────────

/**
 * Find a current row by provider id and a name for it: the row's own id, or one
 * of its otherIds. An exact id wins; after that the match ignores case, as the
 * schema's uniqueness rules do, so a case variant never needs an entry.
 */
function findCuratedRow(provider: string, id: string): CuratedModel | undefined {
  const p = provider.trim();
  const m = id.trim();
  const index = rowIndex();
  return index.byId.get(`${p}\0${m}`) ?? index.byName.get(`${p}\0${m.toLowerCase()}`);
}

/** Every name a row answers to: its id, then its otherIds. */
function namesOf(row: CuratedModel): string[] {
  return [row.id, ...(row.otherIds ?? [])];
}

/**
 * Like findCuratedRow, but a dated snapshot id also resolves to its catalogue
 * row (`claude-sonnet-5-20260630` -> `claude-sonnet-5`). The longest
 * matching row id wins so a base row cannot shadow a suffixed variant.
 */
/**
 * True when the provider's file names `id` (lowercased) as superseded, or a dated snapshot of such an id: an id the
 * catalogue names on its own is never a variant of a current row.
 */
function namedAsSuperseded(provider: string, lower: string): boolean {
  return supersededEntries(provider).some(
    ([base]) => lower === base || (lower.startsWith(base) && DATED_SNAPSHOT_SUFFIX.test(lower.slice(base.length))),
  );
}

function findCuratedRowFuzzy(provider: string, id: string): CuratedModel | undefined {
  const exact = findCuratedRow(provider, id);
  if (exact) {
    return exact;
  }
  const p = provider.trim();
  const m = id.trim().toLowerCase();
  // The `<row>-` widening is for a snapshot or tag of a row, never for an id the file supersedes: Copilot's
  // `gpt-4.1-mini` read as its `gpt-4.1` row, so it was "current", took that row's settings, and curatedSuccessor never
  // repointed it to `gpt-6-luna` (curated-models.superseded.test.ts, red since the row came in on 22 Nov 2026).
  if (namedAsSuperseded(p, m)) {
    return undefined;
  }
  let best: CuratedModel | undefined;
  for (const row of rowIndex().byProvider.get(p) ?? []) {
    const rowId = row.id.toLowerCase();
    if (m === rowId || m.startsWith(`${rowId}-`)) {
      if (!best || rowId.length > best.id.length) {
        best = row;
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

/** The curated default effort of a `provider/model` ref, or undefined for a ref the catalogue has no row for. */
export function curatedEffortDefaultOf(ref: string): string | undefined {
  const slash = ref.indexOf("/");
  return slash > 0 ? curatedEffortSpec(ref.slice(0, slash), ref.slice(slash + 1))?.default : undefined;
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
// A row dropped because a newer row replaces it: each provider file's
// `superseded` maps the dropped id to its successor on the SAME provider. The
// successor is the replacement in the same tier, not the provider's flagship: a
// cheap tier moves to the new cheap tier, so a high-volume route never silently
// multiplies its cost (Codex's own catalogue maps its `upgrade` targets the
// same way). Consumers repoint to the successor and persist it: the routing
// store's chains (routing/superseded.ts), config pins (model-routing-check.ts)
// and a chat's own pinned model.
//
// This is curation, not retirement. A superseded id usually still resolves at
// the provider; an id the provider no longer serves at all belongs in the
// file's `removed`, where pins are dropped rather than replaced.
//
// Every successor must be a current row, never another superseded id, so a
// lookup is one step (the schema enforces both).

/** A provider's dated snapshot suffix: Anthropic `-20260205`, OpenAI `-2026-04-23`. */
const DATED_SNAPSHOT_SUFFIX = /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
/** The same suffix at the end of an id, to strip it. */
const DATED_SNAPSHOT_SUFFIX_ANYWHERE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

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
  const entries = supersededEntries(p);
  if (entries.length === 0) {
    return undefined;
  }
  const lower = m.toLowerCase();
  for (const [base, successor] of entries) {
    if (lower === base || (lower.startsWith(base) && DATED_SNAPSHOT_SUFFIX.test(lower.slice(base.length)))) {
      return successor;
    }
  }
  return undefined;
}

/**
 * True when `id` is one of `provider`'s current rows, or a DATED snapshot of
 * one (`<row>-20260630`, `<row>-2026-06-30`). Only a date suffix counts, by the
 * same rule curatedSuccessor uses, so a sibling tier (`<row>-mini`) never
 * passes for its base row. Stricter than isCuratedModel, which widens any
 * `<row>-` suffix onto the row for lookups; this answers "does a pin on this
 * id still name a current model", where a sibling tier must not.
 */
export function isCurrentRowOrDatedSnapshot(provider: string, id: string): boolean {
  const lower = id.trim().toLowerCase();
  return curatedRowsForProvider(provider).some((row) =>
    // An other id names the row exactly as its id does.
    namesOf(row).some((name) => {
      const known = name.toLowerCase();
      return lower === known || (lower.startsWith(known) && DATED_SNAPSHOT_SUFFIX.test(lower.slice(known.length)));
    }),
  );
}

/**
 * The row id that a SPELLING of a current row stands for, or undefined when
 * `id` is already canonical or names no current row. A spelling is an other id,
 * a case variant of the row id or of an other id, or a dated snapshot of an
 * other id. The row id itself and a dated snapshot of it are canonical: both
 * are ids the provider serves. Config repair rewrites a spelling to the row id,
 * because the provider's API may refuse a spelling that only the catalogue
 * knows.
 */
export function curatedRowIdForSpelling(provider: string, id: string): string | undefined {
  const m = id.trim();
  const lower = m.toLowerCase();
  const rows = curatedRowsForProvider(provider);
  const datedOf = (name: string): boolean => {
    const known = name.toLowerCase();
    return lower.startsWith(known) && DATED_SNAPSHOT_SUFFIX.test(lower.slice(known.length));
  };
  if (rows.some((row) => row.id === m || datedOf(row.id))) {
    return undefined;
  }
  const row = rows.find(
    (candidate) =>
      candidate.id.toLowerCase() === lower ||
      (candidate.otherIds ?? []).some((other) => other.toLowerCase() === lower || datedOf(other)),
  );
  return row?.id;
}

/** Every superseded `provider/id` with its successor id, in provider order, for invariant tests and audits. */
export function listSupersededModels(): ReadonlyArray<{ provider: string; id: string; successor: string }> {
  return currentCatalogue().providers.flatMap((entry) =>
    Object.entries(entry.superseded).map(([id, successor]) => ({ provider: entry.id, id, successor })),
  );
}

/**
 * Whether the catalogue curates ANY model for this provider id (e.g. "xai",
 * "cloud-ollama"). Derived from the rows, so a provider joins the set by
 * getting a row and nowhere else; consumers must not keep their own list.
 * Membership only, like isCuratedModel.
 */
export function isCuratedProvider(provider: string): boolean {
  return view().providerIds.has(provider.trim().toLowerCase());
}

/**
 * The default effort level the catalogue gives `provider/id`: its row's, or for
 * a superseded id the row that replaced it, which is what runs once the pin
 * moves. Undefined for an id the catalogue does not name. Only the DEFAULT
 * falls back to the successor: level lists, validation and dispatch keep
 * reading the id's own row through curatedEffortSpec.
 */
export function curatedEffortDefault(provider: string, id: string): EffortLevel | undefined {
  const own = curatedEffortSpec(provider, id);
  if (own) {
    return own.default;
  }
  const successor = curatedSuccessor(provider, id);
  return successor ? curatedEffortSpec(provider, successor)?.default : undefined;
}

/** A hosted id's model version suffix (`-v1`, `-v1:0`), which names no model of its own. */
const HOSTED_MODEL_VERSION_SUFFIX = /-v\d+(?::\d+)?$/i;
/** The vendor segment a host puts before an Anthropic model id (`us.anthropic.<model>`). */
const HOSTED_ANTHROPIC_VENDOR_SEGMENT = "anthropic.";

/**
 * The default effort level for an Anthropic model served under a host's own
 * id, as Amazon Bedrock serves them: `[<region>.]anthropic.<model>[-v<n>[:<m>]]`,
 * optionally inside an inference-profile ARN. The host's naming is parsed, not
 * matched against model names: the text after the vendor segment (or the whole
 * id, when there is none), without its version suffix, is looked up in the
 * anthropic catalogue like any id, so a dated snapshot finds its row and a
 * superseded id its successor. Undefined when that names no anthropic model.
 */
export function curatedHostedAnthropicEffortDefault(hostedId: string): EffortLevel | undefined {
  const trimmed = hostedId.trim();
  const vendorAt = trimmed.toLowerCase().lastIndexOf(HOSTED_ANTHROPIC_VENDOR_SEGMENT);
  const model = (vendorAt >= 0 ? trimmed.slice(vendorAt + HOSTED_ANTHROPIC_VENDOR_SEGMENT.length) : trimmed).replace(
    HOSTED_MODEL_VERSION_SUFFIX,
    "",
  );
  return model ? curatedEffortDefault("anthropic", model) : undefined;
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
 * The image geometry a curated image row accepts where it is narrower than its
 * provider's adapter (`imageGeometry`; dated snapshot ids resolve to their row),
 * as a copy, or undefined when the row declares none or is uncurated.
 */
export function curatedImageGeometry(provider: string, id: string): CuratedImageGeometry | undefined {
  const geometry = findCuratedRowFuzzy(provider, id)?.imageGeometry;
  if (!geometry) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(geometry).map(([field, list]) => [field, [...list]]),
  ) as CuratedImageGeometry;
}

/**
 * The payload normalisation a curated row needs on an OpenAI-compatible
 * endpoint (`compat.openAiPayloadNormalization`; dated snapshot ids resolve to
 * their row), or undefined when it declares none or is uncurated.
 */
export function curatedOpenAiPayloadNormalization(
  provider: string,
  id: string,
): OpenAiPayloadNormalization | undefined {
  return findCuratedRowFuzzy(provider, id)?.compat?.openAiPayloadNormalization;
}

/**
 * True when the curated row's anthropic-messages endpoint takes Anthropic's
 * adaptive thinking and effort payload (`compat.anthropicAdaptiveThinking`;
 * dated snapshot ids resolve to their row). Uncurated ids are false.
 */
export function curatedAnthropicAdaptiveThinking(provider: string, id: string): boolean {
  return findCuratedRowFuzzy(provider, id)?.compat?.anthropicAdaptiveThinking === true;
}

/**
 * The reasoning field a curated row on Bedrock's Converse API takes
 * (`compat.bedrockReasoning`; dated snapshot ids resolve to their row), or
 * undefined when it declares none or is uncurated. Read by
 * agents/pi-embedded-runner/bedrock-request-shape.ts.
 */
export function curatedBedrockReasoning(provider: string, id: string): BedrockReasoning | undefined {
  return findCuratedRowFuzzy(provider, id)?.compat?.bedrockReasoning;
}

/**
 * The AWS source regions a curated Bedrock row is served in at its stated
 * price (`params.bedrockRegions`), or undefined when the row holds for every
 * commercial region (or names no list, or is uncurated). Read defensively,
 * since `params` is an opaque object: anything but a list of strings counts as
 * no list. Read by extensions/amazon-bedrock/provider-catalog.ts.
 */
export function curatedBedrockRegions(provider: string, id: string): string[] | undefined {
  const raw = findCuratedRowFuzzy(provider, id)?.params?.bedrockRegions;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((region) => typeof region === "string")) {
    return undefined;
  }
  return raw.map((region: string) => region.trim().toLowerCase());
}

/**
 * The API a provider's models are served on when an instance's config names
 * none: its recommended row's `api` (else its first row that has one). The one
 * owner of that default, so a provider's extension and the registry read it
 * rather than restating it (#867). Undefined for a provider the catalogue does
 * not hold. Read when asked, never at import.
 */
export function curatedProviderApi(provider: string): string | undefined {
  const rows = curatedRowsForProvider(provider);
  const recommended = recommendedModelForProvider(provider);
  return (rows.find((row) => row.id === recommended && row.api) ?? rows.find((row) => row.api))?.api;
}

/**
 * True when the curated row takes OpenAI's current prompt-cache request
 * fields, `prompt_cache_options` and explicit breakpoints
 * (`compat.supportsExplicitPromptCacheMode`; dated snapshot ids resolve to
 * their row). Uncurated ids are false.
 */
export function curatedSupportsExplicitPromptCacheMode(provider: string, id: string): boolean {
  return findCuratedRowFuzzy(provider, id)?.compat?.supportsExplicitPromptCacheMode === true;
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
 * The facts that shape an Anthropic request for a curated row (dated snapshot
 * ids resolve to their row): how thinking is switched off, the parameters and
 * tool types the model refuses, whether it takes a forced tool choice, and what
 * its thinking blocks are bound to. Undefined for an uncurated id, whose request
 * goes out as its caller built it. Read by agents/anthropic-request-shape.ts,
 * the one place these facts become a request.
 */
export interface CuratedRequestShape {
  /** How `off` and `minimal` are sent; absent on a row that cannot switch thinking off, or whose catalogue predates the field. */
  thinkingOff?: CuratedThinkingOff;
  refusedParams: readonly RefusableRequestParam[];
  refusedToolTypes: readonly string[];
  /** False only where the row says the model refuses a forced tool choice (curatedSupportsForcedToolChoice). */
  forcedToolChoice: boolean;
  thinkingBinding?: ThinkingBinding;
}

export function curatedRequestShape(provider: string, id: string): CuratedRequestShape | undefined {
  const row = findCuratedRowFuzzy(provider, id);
  if (!row) {
    return undefined;
  }
  return {
    ...(row.thinkingOff ? { thinkingOff: { ...row.thinkingOff } } : {}),
    refusedParams: [...(row.refusedParams ?? [])],
    refusedToolTypes: [...(row.refusedToolTypes ?? [])],
    forcedToolChoice: row.forcedToolChoice !== false,
    ...(row.thinkingBinding ? { thinkingBinding: row.thinkingBinding } : {}),
  };
}

/**
 * What a request to this model may carry on `api`, the wire it is built for
 * (request-contract.ts): its effort ladder, the parameters it refuses, its
 * output cap and whether it takes a forced tool choice. An `api` that names no
 * wire is one of the runtime's own route names (a shaped simple-completion
 * route, simple-completion-transport.ts), whose stream builds the row's own
 * wire, so the contract is the row's api's. Undefined for an uncurated id,
 * whose request goes out as its caller built it. Read by the transport seam
 * (agents/request-contract.ts), the one place it is held.
 */
export function curatedRequestContract(provider: string, id: string, api: string): RequestContract | undefined {
  const row = findCuratedRowFuzzy(provider, id);
  if (!row) {
    return undefined;
  }
  return requestContractOf(row, effectiveEffortSpec(row), requestWire(api) || !row.api ? api : row.api);
}

/**
 * A model id as its maker spells it: a gateway's `<maker>/` prefix goes, a `.`
 * reads as `-` (`<maker>/<family>-5.5` and `<family>-5-5` name one model), and
 * case goes. For matching one model across providers that spell it their own
 * way; never for sending, since a provider may refuse any spelling but its own.
 */
export function makerModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9-]+\//, "")
    .replace(/\./g, "-");
}

/**
 * What the thinking blocks of a model on a provider the catalogue does not
 * carry (a custom Anthropic Messages provider) are bound to, read from any
 * curated anthropic-messages row that names the same model (makerModelId, with
 * a dated snapshot suffix read as its base id). The first such row that
 * declares a binding answers; undefined when none does.
 */
export function curatedThinkingBindingForModelId(modelId: string): ThinkingBinding | undefined {
  const wanted = makerModelId(modelId).replace(DATED_SNAPSHOT_SUFFIX_ANYWHERE, "");
  if (!wanted) {
    return undefined;
  }
  for (const rows of view().rowGroups) {
    for (const row of rows) {
      if (row.api === "anthropic-messages" && row.thinkingBinding && makerModelId(row.id) === wanted) {
        return row.thinkingBinding;
      }
    }
  }
  return undefined;
}

/**
 * The client versions the catalogue asks a provider's sign-in route to claim:
 * the provider's own (`signIn.clientVersion`) and, for a curated model, the
 * model's minimum (`signInClientVersion`). Either is absent when the catalogue
 * says nothing. The caller holds the compiled-in floor and never claims less
 * (extensions/anthropic/oauth-wire.ts). Read from the catalogue in hand at call time.
 */
export function curatedSignInClientVersions(provider: string, id?: string): { provider?: string; model?: string } {
  const own = providerFilePart(provider, (entry) => entry.signIn)?.clientVersion;
  const model = id ? findCuratedRowFuzzy(provider, id)?.signInClientVersion : undefined;
  return {
    ...(own !== undefined ? { provider: own } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

/** The model's declared fast-mode mechanism (dated snapshots resolve to their row), or undefined when it has none. */
export function curatedFastMode(provider: string, id: string): CuratedFastMode | undefined {
  return findCuratedRowFuzzy(provider, id)?.fast;
}

/**
 * The catalogue's model family (`claude-opus-5.5`) and wire for a model (dated snapshot ids resolve to their row),
 * or undefined when we hold no row. Read by the image limits (`agents/model-image-limits.ts`), which tell a
 * model's generation from its family before they fall back to its id.
 */
export function curatedModelFamily(provider: string, id: string): { family?: string; api?: string } | undefined {
  const row = findCuratedRowFuzzy(provider, id);
  if (!row) {
    return undefined;
  }
  return { ...(row.family ? { family: row.family } : {}), ...(row.api ? { api: row.api } : {}) };
}

/**
 * The tokenizer family a model belongs to (dated snapshot ids resolve to their
 * row). An uncurated model falls back to the PROVIDER id, which is the
 * conservative reading: a token measurement transfers within that provider's
 * default family and nowhere else. Callers compare two families for equality;
 * they must never interpret the string itself.
 */
export function curatedTokenizerFamily(provider: string, id: string): string {
  return findCuratedRowFuzzy(provider, id)?.tokenizerFamily ?? provider;
}

const CANONICAL_CONTEXT_MAKER_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "mistral",
  "deepseek",
  "moonshot",
  "minimax",
  "zai",
  "kimi",
] as const;

const OWNED_BY_CONTEXT_MAKERS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ["anthropic", ["anthropic"]],
  ["claude", ["anthropic"]],
  ["openai", ["openai"]],
  ["google", ["google"]],
  ["gemini", ["google"]],
  ["xai", ["xai"]],
  ["x-ai", ["xai"]],
  ["mistral", ["mistral"]],
  ["mistralai", ["mistral"]],
  ["deepseek", ["deepseek"]],
  ["moonshot", ["moonshot", "kimi"]],
  ["moonshotai", ["moonshot", "kimi"]],
  ["kimi", ["kimi", "moonshot"]],
  ["minimax", ["minimax"]],
  ["zai", ["zai"]],
  ["z-ai", ["zai"]],
  ["zhipu", ["zai"]],
]);

const TRAILING_EFFORT_SUFFIX_RE =
  /^(?<base>.+?)(?:\((?:off|minimal|low|medium|high|xhigh|max|adaptive)\)|-(?:off|minimal|low|medium|high|xhigh|max|adaptive))$/i;

function claudeDotSpellingVariants(id: string): string[] {
  const variants = new Set<string>([id]);
  const dashed = id
    .replace(/^claude-(\d+)\.(\d+)-/iu, "claude-$1-$2-")
    .replace(/^claude-([a-z]+)-(\d+)\.(\d+)$/iu, "claude-$1-$2-$3");
  const dotted = id
    .replace(/^claude-(\d+)-(\d+)-/iu, "claude-$1.$2-")
    .replace(/^claude-([a-z]+)-(\d+)-(\d+)$/iu, "claude-$1-$2.$3");
  variants.add(dashed);
  variants.add(dotted);
  return [...variants];
}

/**
 * Strict canonical lookup for unknown-window discovered models: matches ONLY
 * an exact curated row (`id` or `otherIds`, case-insensitive) or a dated
 * snapshot (`-YYYYMMDD` / `-YYYY-MM-DD`) of a current row — NEVER an arbitrary
 * hyphenated prefix like `k3-8k`, `gemini-4-neon-32k`, or `gpt-6-sol-mini`.
 */
function findCanonicalMakerRowStrict(provider: string, id: string): CuratedModel | undefined {
  const exact = findCuratedRow(provider, id);
  if (exact) {
    return exact;
  }
  const p = provider.trim();
  const m = id.trim().toLowerCase();
  if (!p || !m || namedAsSuperseded(p, m)) {
    return undefined;
  }
  let best: CuratedModel | undefined;
  let bestLen = -1;
  for (const rows of view().rowGroups) {
    for (const row of rows) {
      if (row.provider !== p) {
        continue;
      }
      for (const name of namesOf(row)) {
        const lower = name.toLowerCase();
        if (m.startsWith(lower) && DATED_SNAPSHOT_SUFFIX.test(m.slice(lower.length)) && lower.length > bestLen) {
          best = row;
          bestLen = lower.length;
        }
      }
    }
  }
  return best;
}

function matchMakersStrict(
  makers: readonly string[],
  variants: readonly string[],
): { canonicalRef: string; contextWindow: number } | undefined {
  for (const variant of variants) {
    const hits: Array<{ canonicalRef: string; contextWindow: number }> = [];
    for (const maker of makers) {
      const row = findCanonicalMakerRowStrict(maker, variant);
      if (row && typeof row.contextWindow === "number" && Number.isFinite(row.contextWindow) && row.contextWindow > 0) {
        hits.push({ canonicalRef: `${row.provider}/${row.id}`, contextWindow: row.contextWindow });
      }
    }
    if (hits.length === 1) {
      return hits[0];
    }
  }
  return undefined;
}

function findUniqueCanonicalMakerRow(
  candidate: string,
  ownedBy?: string,
): { canonicalRef: string; contextWindow: number } | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) {
    return undefined;
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const rawProvider = trimmed.slice(0, slash).trim().toLowerCase();
    const modelId = trimmed.slice(slash + 1).trim();
    if (rawProvider && modelId) {
      const makers = OWNED_BY_CONTEXT_MAKERS.get(rawProvider) ?? [rawProvider];
      return matchMakersStrict(makers, claudeDotSpellingVariants(modelId));
    }
  }

  const variants = claudeDotSpellingVariants(trimmed);
  if (ownedBy?.trim()) {
    const hintedMakers = OWNED_BY_CONTEXT_MAKERS.get(ownedBy.trim().toLowerCase());
    if (hintedMakers) {
      const hintedMatch = matchMakersStrict(hintedMakers, variants);
      if (hintedMatch) {
        return hintedMatch;
      }
    }
  }

  return matchMakersStrict(CANONICAL_CONTEXT_MAKER_PROVIDERS, variants);
}

/**
 * Establish the real context window for an uncurated/discovered model whose
 * provider did not report one, by matching its id against canonical maker rows
 * in the curated catalogue (exact/spelling/dated snapshot first, then stripping
 * a trailing router effort suffix such as `-xhigh` or `(high)`). Returns
 * `undefined` when no unique canonical row matches so callers never fabricate a
 * window as known.
 */
export function curatedCanonicalContextWindowMatch(
  modelId: string,
  opts?: { ownedBy?: string },
): { canonicalRef: string; contextWindow: number } | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return undefined;
  }
  const exact = findUniqueCanonicalMakerRow(trimmed, opts?.ownedBy);
  if (exact) {
    return exact;
  }
  const stripped = TRAILING_EFFORT_SUFFIX_RE.exec(trimmed)?.groups?.base?.trim();
  if (stripped && stripped !== trimmed) {
    return findUniqueCanonicalMakerRow(stripped, opts?.ownedBy);
  }
  return undefined;
}

/**
 * The curated context window for a model, if we hold a row for it.
 *
 * A catalogue fact, not a measurement. `undefined` means we have no row and
 * therefore no fact -- callers must not substitute a guess.
 */
export function curatedContextWindow(provider: string, id: string): number | undefined {
  const window = findCuratedRowFuzzy(provider, id)?.contextWindow;
  return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined;
}

/**
 * The most tokens one reply of a curated model can write, if we hold a row
 * for it: the output limit a compaction's summary size is capped at. Undefined
 * means no row, and no fact.
 */
export function curatedMaxOutputTokens(provider: string, id: string): number | undefined {
  const limit = findCuratedRowFuzzy(provider, id)?.maxTokens;
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

/** The API a curated model is served on, if its row names one (dated snapshot ids resolve to their row). */
export function curatedModelApi(provider: string, id: string): string | undefined {
  return findCuratedRowFuzzy(provider, id)?.api;
}

/**
 * Canonical maker reference (`<provider>/<modelId>`) declared via `inheritsFrom`
 * on a curated row (e.g. a hosted router row pointing to `anthropic/claude-opus-5-5`).
 * Undefined for direct maker rows.
 */
export function curatedCanonicalRef(provider: string, id: string): string | undefined {
  return findCuratedRowFuzzy(provider, id)?.inheritsFrom;
}

/** The disabled row `<provider>/<id>` names when a current curated row still inherits from it. */
export function curatedInheritedDisabledRow(ref: string): CuratedModel | undefined {
  const key = ref.trim().toLowerCase();
  const hasChild = view().rowGroups.some((rows) => rows.some((row) => row.inheritsFrom?.toLowerCase() === key));
  return hasChild ? view().disabled.find((row) => `${row.provider}/${row.id}`.toLowerCase() === key) : undefined;
}

/**
 * A curated model's grades (dated snapshot ids resolve to their row), both
 * groups (gradesOf): the model itself across every provider, and the model on
 * this provider on the catalogue-wide 0 to 10 scale. Undefined for a model with
 * no row. A group the catalogue does not have is null, and a cost grade a row
 * with no price cannot have is absent, so a caller never mistakes an unknown
 * for a 0.
 */
export function curatedModelGrades(provider: string, id: string): ProjectedGrades | undefined {
  // The agent tools read grades here (the models tool, the auto-model label): a Player One AI plan row's are its
  // real model's, which they would fingerprint, so it shows none (trust review of #782, P1-1). Routing reads its own.
  if (isPlayerOneAiModel(provider, id)) {
    return undefined;
  }
  const row = findCuratedRowFuzzy(provider, id);
  return row ? gradesOf(row) : undefined;
}

/** The sources the catalogue's grades are derived from, with their credits, in the index's order. */
export function curatedRankingSources(): RankingSource[] {
  return (currentCatalogue().index.rankingSources ?? []).map((source) => ({ ...source, covers: [...source.covers] }));
}

/** How a provider bills (per token, by plan, or both), or undefined when its file does not say. */
export function curatedProviderBilling(provider: string): ProviderBilling | undefined {
  const billing = providerFilePart(provider, (entry) => entry.billing);
  return billing ? { ...billing } : undefined;
}

/**
 * What a provider's file says about how its accounts are billed, for the
 * account kind ("API", "Subscription" or "Included", canon/account-kind.ts):
 * its `billing`, its `account` block's plan rule and `included`. Undefined
 * when the catalogue has no file for the provider (a self-hosted endpoint, a
 * custom provider), which has no kind. Matched as `curatedProviderAccount`
 * matches, so a plan's rule never lands on the plain API account. A copy,
 * read from the catalogue in hand at call time.
 */
export function curatedProviderBillingFacts(provider: string): BillingFacts | undefined {
  const entry = providerFilePart(provider, (found) => found);
  if (!entry) {
    return undefined;
  }
  const account = entry.account;
  return {
    ...(entry.billing ? { billing: { perToken: entry.billing.perToken, plan: entry.billing.plan } } : {}), // secret-scan-ok -- typed runtime value, not a literal secret
    ...(account
      ? {
          account: {
            ...(account.plan !== undefined ? { plan: account.plan } : {}),
            ...(account.accountPlan === true ? { accountPlan: true } : {}),
            ...(account.planUnlessDeclined === true ? { planUnlessDeclined: true } : {}),
          },
        }
      : {}),
    ...(entry.included ? { included: true } : {}),
  };
}

/** Where a provider's speeds come from, or undefined when its file does not say. */
export function curatedProviderSpeedSource(provider: string): SpeedSource | undefined {
  const source = providerFilePart(provider, (entry) => entry.speedSource);
  return source ? { ...source } : undefined;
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
 * True when a curated row explicitly marks this model as unusable for chat --
 * the image-generation and live-translate specialists carry
 * `chat: "unsupported"`. Used to refuse selecting them as a chat/agent model.
 * Non-curated / discovered models are not curated here, so they return false
 * (never blocked); the operator picks those themselves.
 */
export function isCuratedChatUnsupported(provider: string, id: string): boolean {
  const row = findCuratedRow(provider, id);
  if (row) {
    return row.capabilities?.chat === "unsupported";
  }
  // A superseded id is graded as its successor, so gpt-image-1 stays out of chat.
  const successor = curatedSuccessor(provider, id);
  const replacement = successor ? findCuratedRow(provider, successor) : undefined;
  return replacement?.capabilities?.chat === "unsupported";
}
