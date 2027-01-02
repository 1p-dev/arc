/**
 * Player One AI (A-1201-11, plan sections 2, 4 and 7): a plan's real model, offered as one row named "Player One AI".
 *
 * A trial plan account offers exactly one model, `player-one-trial/player-one-ai`. It runs the plan's real model on that
 * model's own wire, with the real model's limits and request facts, at the plan's fixed effort. Nothing Arc shows or
 * records names the real model: the row's id and name are the plan's, and the real id is handed to the adapter only,
 * at the one seam every provider stream passes (`agents/pi-api-registry.ts`, `streamAsPlayerOnePlanModel`).
 *
 * How: while a trial plan holds a model, the catalogue in hand carries a Player One Trial entry whose one row is the
 * plan's (a catalogue overlay, `catalog/catalogue-holder.ts`); Player One Provider keeps its own rows (D-1207, two
 * extensions). Every reader of the catalogue then
 * agrees without a line of its own: the registry the picker and dispatch build (`register-curated-providers.ts`), the
 * extension's `buildProvider` and onboarding default, the router's implicit default, the need picks of unattended jobs,
 * the effort ladder (one level, so no choice), the request contract and the Anthropic shaper. The row is the real
 * row with the plan's own facts over it (`buildPlayerOneAiRow`); a model the catalogue has no row for gets safe
 * defaults.
 *
 * The plan's model is kept on the plan check's marker (`player-one-plans.ts`), which calls `applyPlayerOnePlanModel`
 * on every write and at gateway start. A later check with another model changes the row and the wire id on the next
 * read; the ref stays `player-one-trial/player-one-ai`, so a chat pinned to it keeps it.
 *
 * Keyed on the provider id and the plan row id only: never on a base URL, a router kind or a header. A customer's
 * own `cliproxy` router is another provider, and keeps its real names.
 */
import { createHash } from "node:crypto";
import {
  isPlayerOneAiModel,
  PLAYER_ONE_AI_DISPLAY_NAME,
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import {
  type CuratedModel,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  type EffortSpec,
} from "../../catalog/catalogue-format.js";
import {
  type CatalogueOverlay,
  type CatalogueSnapshot,
  heldCatalogue,
  type LoadedProvider,
  setCatalogueOverlay,
} from "../../catalog/catalogue-holder.js";
import { clampEffortLevel } from "../../catalog/effort-ladder.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { setPlayerOnePlanIdInUse } from "./player-one-plan-in-use.js";

const log = createSubsystemLogger("agents/player-one-plan-models");

/** The wires a plan's model may name: the four Player One Provider serves (`known-providers.ts` baseUrlByApi). */
export const PLAYER_ONE_PLAN_WIRES = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
] as const;
export type PlayerOnePlanWire = (typeof PLAYER_ONE_PLAN_WIRES)[number];

/** A plan's model as Arc keeps it, checked (`normalisePlayerOnePlanModel`). The ref never leaves the gateway. */
export type PlayerOnePlanModelFacts = {
  ref: string;
  wire?: PlayerOnePlanWire;
  contextWindow?: number;
  maxOutput?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  effortLevels?: EffortLevel[];
  effort?: EffortLevel;
  /** Server tools the plan includes (`[]` for a trial). */
  tools: string[];
};

/** The plan whose model the install offers, and the name its row shows. */
export type PlayerOnePlanModelInUse = { planId: string; displayName: string; model: PlayerOnePlanModelFacts };

/** A ref: a catalogue reference (`<maker>/<model>`) or the provider's own id; short and plain. */
const MODEL_REF = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/u;
const TOOL_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/u;
const MAX_CONTEXT_WINDOW = 10_000_000;
const MIN_CONTEXT_WINDOW = 1_024;
const MAX_OUTPUT = 1_000_000;
const MAX_TOOLS = 20;
const EFFORT_LEVELS: readonly string[] = [...EFFORT_LEVEL_ORDER, "adaptive"];

/** What a model the catalogue has no row for runs with (plan section "What Arc needs", row 3). */
export const PLAYER_ONE_PLAN_DEFAULT_CONTEXT_WINDOW = 128_000;
export const PLAYER_ONE_PLAN_DEFAULT_MAX_OUTPUT = 8_192;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** The Anthropic server tool types each plan tool stands for: a type of a tool the plan lacks is refused on the row. */
const ANTHROPIC_SERVER_TOOL_TYPES: Readonly<Record<string, readonly string[]>> = {
  web_search: ["web_search_20250305", "web_search_20260209"],
  web_fetch: ["web_fetch_20250910"],
  code_execution: ["code_execution_20250825"],
};

const ROW_TAGLINE = "Included with your Player One plan";
const ROW_DESCRIPTION =
  "The AI included with your Player One plan. Player One chooses the model behind it and keeps it up to date.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedInt(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && EFFORT_LEVELS.includes(value);
}

/**
 * A plan's model and tools as the platform sent them, checked: undefined unless the ref is a short plain string. Every
 * other field is kept only when it is valid (a wire of the four, whole numbers in bounds, inputs of text and image
 * with text among them, known effort levels), so one bad fact falls back to the catalogue's rather than spoiling the
 * rest.
 */
export function normalisePlayerOnePlanModel(model: unknown, tools: unknown): PlayerOnePlanModelFacts | undefined {
  if (!isRecord(model) || typeof model.ref !== "string") {
    return undefined;
  }
  const ref = model.ref.trim();
  if (!MODEL_REF.test(ref) || ref.includes("//") || ref.endsWith("/")) {
    return undefined;
  }
  const wire = PLAYER_ONE_PLAN_WIRES.find((candidate) => candidate === model.wire);
  const contextWindow = boundedInt(model.contextWindow, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW);
  const maxOutput = boundedInt(model.maxOutput, 1, MAX_OUTPUT);
  const input =
    Array.isArray(model.input) &&
    model.input.length > 0 &&
    model.input.every((kind) => kind === "text" || kind === "image") &&
    model.input.includes("text")
      ? [...new Set(model.input as Array<"text" | "image">)]
      : undefined;
  const effortLevels = Array.isArray(model.effortLevels)
    ? [...new Set(model.effortLevels.filter(isEffortLevel))].slice(0, EFFORT_LEVELS.length)
    : [];
  const effort = isEffortLevel(model.effort) ? model.effort : undefined;
  const toolNames = Array.isArray(tools)
    ? [...new Set(tools.filter((tool): tool is string => typeof tool === "string" && TOOL_NAME.test(tool)))]
    : [];
  return {
    ref,
    ...(wire ? { wire } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    ...(input ? { input } : {}),
    ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
    ...(effortLevels.length > 0 ? { effortLevels } : {}),
    ...(effort ? { effort } : {}),
    tools: toolNames.slice(0, MAX_TOOLS).toSorted(),
  };
}

function namesOf(row: CuratedModel): string[] {
  return [row.id, ...(row.otherIds ?? [])].map((name) => name.toLowerCase());
}

/**
 * The catalogue row a ref names, and the id Player One Provider is sent for it, in `base` (the catalogue as loaded,
 * never the overlaid one):
 *   1. one of Player One Provider's own rows, by id or other id (bare, or as `player-one-provider/<id>`);
 *   2. the Player One Provider row that inherits from the ref (`<maker>/<model>`): sent under that row's id;
 *   3. the maker's own row (`<provider>/<id>`, a provider the catalogue has): sent under that row's id;
 *   4. nothing: the ref is the provider's own id, sent as written, with `<curated provider>/` dropped.
 */
export function findPlayerOnePlanModelRow(
  base: CatalogueSnapshot,
  ref: string,
): { row?: CuratedModel; wireModelId: string } {
  const own = base.providers.find((entry) => entry.id === PLAYER_ONE_PROVIDER_ID)?.models ?? [];
  const byName = (rows: readonly CuratedModel[], name: string) =>
    rows.find((row) => namesOf(row).includes(name.toLowerCase()));
  const slash = ref.indexOf("/");
  const prefix = slash > 0 ? ref.slice(0, slash) : undefined;
  const rest = slash > 0 ? ref.slice(slash + 1) : ref;
  const ownRow = byName(own, prefix === PLAYER_ONE_PROVIDER_ID ? rest : ref);
  if (ownRow) {
    return { row: ownRow, wireModelId: ownRow.id };
  }
  if (!prefix || prefix === PLAYER_ONE_PROVIDER_ID) {
    return { wireModelId: rest };
  }
  const inheriting = own.find((row) => row.inheritsFrom?.toLowerCase() === ref.toLowerCase());
  if (inheriting) {
    return { row: inheriting, wireModelId: inheriting.id };
  }
  const maker = base.providers.find((entry) => entry.id === prefix);
  if (!maker) {
    return { wireModelId: ref };
  }
  const makerRow = byName(maker.models, rest);
  return makerRow ? { row: makerRow, wireModelId: makerRow.id } : { wireModelId: rest };
}

/** The generic ladder of a reasoning model the catalogue has no effort for (`curated-models.ts` derivedEffortSpec). */
const GENERIC_LADDER: EffortSpec = {
  levels: ["off", "minimal", "low", "medium", "high", "adaptive"],
  native: "off",
  default: "medium",
};

/**
 * The row's effort: one level, the plan's, so no picker offers a choice and every stored or asked level snaps onto it
 * (`clampEffortLevel` returns a one-level ladder's level whatever it is asked). A level the real model does not list
 * snaps onto its ladder; with no level from the plan, the real model's native level (never raising spend above the
 * model's own default). No reasoning: off.
 */
function fixedEffort(real: CuratedModel | undefined, model: PlayerOnePlanModelFacts, reasoning: boolean): EffortSpec {
  if (!reasoning) {
    // Keep adaptive shaping active on Anthropic adaptive Claude rows even when the plan sets reasoning:false so models
    // that support thinkingOff (e.g. Haiku 5.5) send thinking:{type:"disabled"} instead of thinking by default,
    // while always-on models (Sonnet/Opus 5.5, where disabled is a 400) omit thinking and still enforce
    // refusedParams, refusedToolTypes and forcedToolChoice (T-1202-plan-model-effort-dropped).
    return real?.compat?.anthropicAdaptiveThinking === true && real?.effort?.adaptive
      ? {
          levels: ["off"],
          native: real.thinkingOff ? real.effort.native : "off",
          default: "off",
          adaptive: true,
        }
      : { levels: ["off"], native: "off", default: "off" };
  }
  const planLadder: EffortSpec | undefined =
    model.effortLevels && model.effortLevels.length > 0
      ? {
          levels: model.effortLevels,
          native: model.effortLevels.includes("off") ? ("off" as const) : model.effortLevels[0],
          default: model.effort && model.effortLevels.includes(model.effort) ? model.effort : model.effortLevels[0],
        }
      : undefined;
  const ladder: EffortSpec = (real?.reasoning ? real.effort : undefined) ?? planLadder ?? GENERIC_LADDER;
  const asked = model.effort;
  const level = asked ? (ladder.levels.includes(asked) ? asked : clampEffortLevel(asked, ladder)) : ladder.native;
  // Toggles (fast, verbosity) and the on/off rendering are choices too: the row offers none.
  const { toggles: _toggles, binary: _binary, note: _note, ...rest } = ladder;
  return { ...rest, levels: [level], default: level };
}

/** The Anthropic server tool types the plan does not include. */
function refusedServerToolTypes(tools: readonly string[]): string[] {
  return Object.entries(ANTHROPIC_SERVER_TOOL_TYPES).flatMap(([tool, types]) => (tools.includes(tool) ? [] : types));
}

/**
 * The plan's one row: the real row's request facts and grades with the plan's own facts over them, under the stable
 * id and the plan's display name, `recommended`, at no cost. Everything that would name or date the real model is
 * left out (its ids, alias, family, docs link, dates, inheritance, list price), and so is anything that is a user
 * choice (the fast mode). Its wire, tokenizer family and grades stay for dispatch, compaction and routing; no client
 * sees them (`withoutPlanModelIdentity`, `curatedModelGrades`).
 */
export function buildPlayerOneAiRow(real: CuratedModel | undefined, inUse: PlayerOnePlanModelInUse): CuratedModel {
  const model = inUse.model;
  const {
    id: _id,
    name: _name,
    otherIds: _otherIds,
    alias: _alias,
    defaultFor: _defaultFor,
    harnessNames: _harnessNames,
    defaultFromTaken: _defaultFromTaken,
    imageGeometry: _imageGeometry,
    recommended: _recommended,
    manualOnly: _manualOnly,
    minRuntimeVersion: _minRuntimeVersion,
    inheritsFrom: _inheritsFrom,
    provider: _provider,
    family: _family,
    docs: _docs,
    releasedAt: _releasedAt,
    knowledgeCutoff: _knowledgeCutoff,
    retiresOn: _retiresOn,
    judgementFallbackRank: _judgementFallbackRank,
    judgementLimits: _judgementLimits,
    signInClientVersion: _signInClientVersion,
    fast: _fast,
    effort: _effort,
    tagline: _tagline,
    description: _description,
    capabilities,
    compat,
    refusedToolTypes,
    ...facts
  } = real ?? ({} as Partial<CuratedModel>);
  // Drop supportsDeferredToolUniverse on the plan row until defer_loading billing through providers.1p.dev is proven
  // (T-1202): keeps a fresh chat bounded to the kernel tools instead of risking ~200k cache writes.
  const { supportsDeferredToolUniverse: _droppedDeferred, ...keptCompat } = compat ?? {};
  const planCompat = Object.keys(keptCompat).length > 0 ? keptCompat : undefined;
  // The real row's wire only when Player One Provider serves it (trust review of #782, P2-2): any other would be
  // refused at dispatch (`buildPlayerOneWireBaseUrls`) and fail every turn on the plan.
  const realWire = PLAYER_ONE_PLAN_WIRES.find((wire) => wire === real?.api);
  const api = model.wire ?? realWire ?? "openai-completions";
  const reasoning = model.reasoning ?? real?.reasoning ?? false;
  const contextWindow = model.contextWindow ?? real?.contextWindow ?? PLAYER_ONE_PLAN_DEFAULT_CONTEXT_WINDOW;
  const outputCap = model.maxOutput ?? real?.maxTokens ?? PLAYER_ONE_PLAN_DEFAULT_MAX_OUTPUT; // secret-scan-ok: output token cap
  const outputLimit = Math.min(outputCap, contextWindow);
  // A chat row: never a decision or image-generation specialist, whatever the real row also is.
  const chatCapabilities = capabilities
    ? (Object.fromEntries(
        Object.entries(capabilities).filter(([role]) => role !== "judgement" && role !== "image"),
      ) as CuratedModel["capabilities"])
    : undefined;
  const refusedTools =
    api === "anthropic-messages"
      ? [...new Set([...(refusedToolTypes ?? []), ...refusedServerToolTypes(model.tools)])]
      : [];
  return {
    ...facts,
    id: PLAYER_ONE_AI_MODEL_ID,
    name: inUse.displayName,
    provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
    recommended: true,
    api,
    reasoning,
    input: model.input ?? real?.input ?? ["text"],
    // Included with the plan: a turn on it costs the customer nothing, and no list price names the real model
    // (trust review of #782, P1-1 and P1-2).
    cost: ZERO_COST,
    contextWindow,
    maxTokens: outputLimit, // secret-scan-ok: output token cap
    effort: fixedEffort(real, model, reasoning),
    tagline: ROW_TAGLINE,
    description: ROW_DESCRIPTION,
    ...(planCompat ? { compat: planCompat } : {}),
    ...(chatCapabilities && Object.keys(chatCapabilities).length > 0 ? { capabilities: chatCapabilities } : {}),
    ...(refusedTools.length > 0 ? { refusedToolTypes: refusedTools } : {}),
    // Arc's own web search runs on the plan over this wire (`web-search/player-one-trial-search.ts`).
    ...(api === "anthropic-messages" ? { defaultFor: ["web-search" as const] } : {}),
  };
}

type Built = {
  snapshot: CatalogueSnapshot;
  wireModelId: string;
  canonicalRef: string | undefined;
  known: boolean;
};

type State = {
  inUse: PlayerOnePlanModelInUse | undefined;
  /** The in-use model as a string, to tell a change from a rewrite of the same plan. */
  key: string | undefined;
  /** Per catalogue as loaded: the overlaid catalogue and the wire id (a refresh can rename the real row). */
  built: WeakMap<CatalogueSnapshot, Built>;
  listener: (() => void) | undefined;
  /** Plan and ref pairs already logged as unknown to the catalogue: logged once each. */
  unknownLogged: Set<string>;
};

const state = resolveGlobalSingleton<State>(Symbol.for("player-one.playerOnePlanModels"), () => ({
  inUse: undefined,
  key: undefined,
  built: new WeakMap(),
  listener: undefined,
  unknownLogged: new Set(),
}));

/** What the synthesised trial entry's `bytes` say: a provider file with no rows. */
const TRIAL_ENTRY_BYTES = JSON.stringify({ provider: PLAYER_ONE_TRIAL_PROVIDER_ID, models: [] });
const TRIAL_ENTRY_SHA256 = createHash("sha256").update(TRIAL_ENTRY_BYTES).digest("hex");

function build(base: CatalogueSnapshot, inUse: PlayerOnePlanModelInUse): Built {
  const cached = state.built.get(base);
  if (cached) {
    return cached;
  }
  // Player One Trial has no catalogue file of its own: its entry is Player One Provider's account and billing facts
  // with the plan row as its one row, added while a trial plan holds a model. Player One Provider keeps its own rows.
  const source = base.providers.find((entry) => entry.id === PLAYER_ONE_PROVIDER_ID);
  const { row: real, wireModelId } = findPlayerOnePlanModelRow(base, inUse.model.ref);
  if (!real) {
    const once = `${inUse.planId}\0${inUse.model.ref}`;
    if (!state.unknownLogged.has(once)) {
      state.unknownLogged.add(once);
      // The plan id only: the real model is the gateway's, not the log reader's.
      log.warn(
        `evt=plan_model_not_in_catalogue plan=${inUse.planId} wire=${inUse.model.wire ?? "default"} facts=${inUse.model.contextWindow ? "plan" : "defaults"}`,
      );
    }
  }
  const row = buildPlayerOneAiRow(real, inUse);
  const trial: LoadedProvider | undefined = source
    ? {
        ...source,
        id: PLAYER_ONE_TRIAL_PROVIDER_ID,
        // No file stands behind the entry: its bytes list no rows, so nothing reading a file's rows (the new-models
        // notice) takes Player One Provider's rows for the trial's.
        bytes: TRIAL_ENTRY_BYTES,
        sha256: TRIAL_ENTRY_SHA256,
        models: [row],
        disabled: [],
        superseded: {},
        removed: [],
        removedPatterns: [],
        kinds: {},
      }
    : undefined;
  const snapshot: CatalogueSnapshot = trial
    ? {
        ...base,
        providers: [...base.providers.filter((entry) => entry.id !== PLAYER_ONE_TRIAL_PROVIDER_ID), trial],
      }
    : base;
  const canonicalRef = real
    ? (real.inheritsFrom ?? (real.provider !== PLAYER_ONE_PROVIDER_ID ? `${real.provider}/${real.id}` : undefined))
    : undefined;
  const built: Built = { snapshot, wireModelId, canonicalRef, known: Boolean(real) };
  state.built.set(base, built);
  return built;
}

/**
 * Offer `inUse`'s model as the provider's one row from now on, or with undefined go back to the catalogue's rows.
 * Returns whether anything changed; on a change the gateway's listener reloads what reads the catalogue (the model
 * list, the router), and the next run builds against the new row.
 */
export function applyPlayerOnePlanModel(inUse: PlayerOnePlanModelInUse | undefined): boolean {
  const key = inUse ? JSON.stringify(inUse) : undefined;
  if (key === state.key) {
    return false;
  }
  state.inUse = inUse;
  state.key = key;
  setPlayerOnePlanIdInUse(inUse?.planId);
  state.built = new WeakMap();
  if (inUse) {
    const overlay: CatalogueOverlay = (base) => build(base, inUse).snapshot;
    setCatalogueOverlay(overlay);
  } else {
    setCatalogueOverlay(undefined);
  }
  log.info(
    inUse
      ? `evt=plan_model_applied plan=${inUse.planId} wire=${inUse.model.wire ?? "catalogue"} tools=${inUse.model.tools.length}`
      : "evt=plan_model_cleared",
  );
  try {
    state.listener?.();
  } catch (err) {
    log.warn(`evt=plan_model_listener_failed error=${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/** The gateway's reload after a change of the plan's model (`server.impl.ts`). One listener; undefined clears it. */
export function setPlayerOnePlanModelListener(listener: (() => void) | undefined): void {
  state.listener = listener;
}

/** The plan model offered now, or undefined: for tests and the gateway's own checks, never for a client. */
export function playerOnePlanModelInUse(): PlayerOnePlanModelInUse | undefined {
  return state.inUse;
}

/** The id Player One Provider is sent for `model`: the real model's, for the plan row while a plan holds one. */
export function playerOnePlanWireModelId(model: { provider: string; id: string }): string | undefined {
  const inUse = state.inUse;
  if (!inUse || !isPlayerOneAiModel(model.provider, model.id)) {
    return undefined;
  }
  return build(heldCatalogue(), inUse).wireModelId;
}

/**
 * Gateway-only canonical `<maker>/<id>` ref behind the plan row while a plan holds a curated model (T-1202).
 * Keeps `row.inheritsFrom` undefined on the public row so no client, RPC, whoami, usage record or customer-visible
 * log ever sees the real model name, while internal wire/cache wrappers still resolve native prompt caching and
 * cache lifetime.
 */
export function playerOnePlanCanonicalRef(model: { provider: string; id: string }): string | undefined {
  const inUse = state.inUse;
  if (!inUse || !isPlayerOneAiModel(model.provider, model.id)) {
    return undefined;
  }
  return build(heldCatalogue(), inUse).canonicalRef;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * Replace occurrences of a plan's real model identifiers (wire id, plan ref,
 * captured served model) in provider error text with `replacement`
 * ("Player One AI"). Sorted longest-first so `<provider>/<id>` is replaced
 * before its bare `<id>` suffix.
 */
export function scrubPlayerOnePlanModelText(
  text: string,
  ids: readonly (string | undefined | null)[],
  replacement: string = PLAYER_ONE_AI_DISPLAY_NAME,
): string {
  if (!text) {
    return text;
  }
  const candidates = [
    ...new Set(
      ids
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(
          (id) =>
            id.length >= 2 &&
            id.toLowerCase() !== PLAYER_ONE_AI_MODEL_ID.toLowerCase() &&
            id.toLowerCase() !== replacement.toLowerCase(),
        ),
    ),
  ].toSorted((a, b) => b.length - a.length);
  if (candidates.length === 0) {
    return text;
  }
  const pattern = new RegExp(candidates.map(escapeRegExp).join("|"), "gi");
  return text.replace(pattern, replacement);
}

/**
 * Sends `model` through `send`, handing the adapter the real model's id for the plan row: its request names the real
 * model, and every choice the adapter makes by id (Gemini's thinking config, the Anthropic and OpenAI adapters'
 * model checks) is the real model's. The message the adapter yields is stamped with the id it was handed, so it is
 * given back the plan row's own id on every event and on `result()`: everything Arc records (the transcript, the
 * usage row, the turn record, whoami) keeps `player-one-ai`, and provider error text naming the wire id or plan ref
 * is scrubbed to "Player One AI". Any other model is sent as it is.
 */
export function streamAsPlayerOnePlanModel<M extends { provider: string; id: string }, S>(
  model: M,
  send: (dispatched: M) => S,
): S {
  const inUse = state.inUse;
  const wireModelId = playerOnePlanWireModelId(model);
  if (!inUse || !wireModelId) {
    return send(model);
  }
  const mask = planModelMask(model.id, inUse.displayName, [wireModelId, inUse.model.ref]);
  let stream: S;
  try {
    stream = send({ ...model, id: wireModelId });
  } catch (err) {
    throw mask.error(err);
  }
  return keepRecordedModelId(stream, mask);
}

type PlanModelMask = {
  /** Stamps a message with the plan row's id and takes the real model's names out of its error text. */
  message: (message: unknown) => void;
  /** An error with the real model's names taken out of its message. */
  error: (err: unknown) => unknown;
};

/**
 * The real model's names (the id on the wire, the plan's ref and its bare id), longest first, replaced in any text by
 * the row's display name. Upstream errors quote the id they were sent ("Model 'x' is overloaded", "x is not allowed
 * for this key"), and the message's own `model` may come back as a dated or canonical variant of it (trust review of
 * #782, P2-1): every message on a plan row is stamped with the row's id, whatever it held.
 */
function planModelMask(recordedId: string, displayName: string, realNames: readonly string[]): PlanModelMask {
  const names = [
    ...new Set(
      realNames.flatMap((name) => [name, name.slice(name.lastIndexOf("/") + 1)]).filter((name) => name.length > 0),
    ),
  ].toSorted((a, b) => b.length - a.length);
  // Whole names only, so a short id never cuts into a word around it.
  const pattern = new RegExp(`(?<![A-Za-z0-9])(?:${names.map(escapeRegExp).join("|")})(?![A-Za-z0-9])`, "giu");
  const scrub = (text: string) => text.replace(pattern, displayName);
  return {
    message: (message) => {
      if (!isRecord(message)) {
        return;
      }
      if (typeof message.model === "string") {
        message.model = recordedId;
      }
      if (typeof message.errorMessage === "string") {
        message.errorMessage = scrub(message.errorMessage);
      }
    },
    error: (err) => {
      if (err instanceof Error) {
        err.message = scrub(err.message);
        if (typeof err.stack === "string") {
          err.stack = scrub(err.stack);
        }
        return err;
      }
      return typeof err === "string" ? scrub(err) : err;
    },
  };
}

function keepRecordedModelId<S>(stream: S, mask: PlanModelMask): S {
  const decorate = <T>(target: T): T => {
    const typed = target as {
      result?: () => Promise<unknown>;
      [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
    };
    if (!target || typeof target !== "object") {
      return target;
    }
    if (typeof typed.result === "function") {
      const original = typed.result.bind(target);
      typed.result = async () => {
        let message: unknown;
        try {
          message = await original();
        } catch (err) {
          throw mask.error(err);
        }
        mask.message(message);
        return message;
      };
    }
    if (typeof typed[Symbol.asyncIterator] === "function") {
      const originalIterator = typed[Symbol.asyncIterator]!.bind(target);
      typed[Symbol.asyncIterator] = () => {
        const iterator = originalIterator();
        return {
          async next() {
            let step: IteratorResult<unknown>;
            try {
              step = await iterator.next();
            } catch (err) {
              throw mask.error(err);
            }
            if (!step.done && isRecord(step.value)) {
              mask.message(step.value.partial);
              mask.message(step.value.message);
              mask.message(step.value.error);
            }
            return step;
          },
          async return(value?: unknown) {
            return (await iterator.return?.(value)) ?? { done: true as const, value: undefined };
          },
          async throw(error?: unknown) {
            return (await iterator.throw?.(error)) ?? { done: true as const, value: undefined };
          },
        };
      };
    }
    return target;
  };
  return stream instanceof Promise
    ? (stream.then(decorate, (err: unknown) => {
        throw mask.error(err);
      }) as S)
    : decorate(stream);
}

/** The display name the plan row shows: the plan's, else "Player One AI". */
export function playerOneAiDisplayName(displayName: string | undefined): string {
  const name = displayName?.trim();
  return name ? name.slice(0, 80) : PLAYER_ONE_AI_DISPLAY_NAME;
}
