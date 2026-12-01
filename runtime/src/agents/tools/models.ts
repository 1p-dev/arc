/**
 * models -- list, search, switch, and configure effort defaults for the
 * models this instance can actually run.
 *
 * Completes the runtime model surface next to whoami (what am I on) and
 * providers_info (what providers/accounts exist): this one answers "what
 * MODELS are available, on which provider, and put me on that one".
 *
 * Deliberately thin over the same paths the UI uses -- no reimplementation
 * of catalogue or switch logic:
 *   - `models.list` runtime RPC: the allowed model catalogue (config +
 *     plugin-curated provider hooks, allowlist applied) -- exactly what the
 *     UI model picker shows. Called over the loopback client.
 *   - `sessions.patch { key, model?, thinkingLevel? }`: the validated switch
 *     path the picker uses (alias resolution, allowlist and effort checks,
 *     override semantics, UI broadcast via sessions.changed). A null setting
 *     resets that override to its configured default.
 *   - `config.get` + `config.patch`: the runtime's hashed, atomic config path
 *     for instance-wide global and per-model effort defaults. This remains
 *     separate from session switching and never writes the config file
 *     directly.
 *   - checkOnboardStatus / getSessionContextUsage (in-process): credential
 *     presence per provider, and this session's live model + context fit.
 *   - curatedModelGrades (in-process): each row's power, cost and speed from
 *     the catalogue in hand, as curatedEffortSpec is read for levels.
 *   - `routing.test { context: { need } }`: `pick`, the router's own answer
 *     for a job with that need, the same simulation the routing tool runs.
 *
 * Switching only ever targets the CALLING session (ctx.sessionKey) -- the
 * same thing the operator could do in the picker. Other sessions' models are
 * out of scope here on purpose.
 *
 * WHO MAY CALL WHAT. Since 2026-09-09 this tool is in TOOLS_ANY_ACTIVE, so
 * every active (non-sandbox, non-passthrough) agent has it: the operator's
 * ruling is that every such agent chooses its own model and effort. Three of
 * the actions are not about the caller's session at all -- `ignore`,
 * `unignore` and `set_effort_default` change what the WHOLE INSTANCE routes
 * and reasons at -- so they are refused in-tool for anyone but the main
 * (default) agent, the same shape `avatar_set` uses for retargeting another
 * agent. `list`, `pick`, `levels`, `effort_defaults` and `switch` stay open to
 * every agent that has the tool.
 *
 * `set` changes an instance default too (the model defaults the admin model
 * pages write), but it is not refused: the main agent writes it as the page
 * does, and any other agent raises a `model-default` permission request, a
 * card the operator approves in that chat, and writes nothing itself
 * (agents/tools/model-defaults.ts; canon/permission-requests.ts).
 */

import { listThinkingLevels, resolveThinkingDefaultForModel } from "../../auto-reply/thinking.js";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { ACCOUNT_LEGEND, accountField } from "../../canon/account-kind.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { DecidingLevel } from "../../canon/model-routability.js";
import { resolvePlayerOneStateDir as getStateDir } from "../../canon/paths.js";
import { MODEL_DEFAULT_SETTINGS, MODEL_DEFAULT_SETTING_PHRASES } from "../../canon/permission-requests.js";
import { isRoutingKind, ROUTING_KIND_LABELS, ROUTING_KINDS, type RoutingKind } from "../../canon/routing-kinds.js";
import { VOICE_GENDERS } from "../../catalog/catalogue-format.js";
import {
  curatedModelGrades,
  GRADE_MAX,
  NEED_POWER_FLOOR,
  type ProjectedGrades,
  NEED_SPEED_FLOOR,
  type RankedModelNeed,
} from "../../catalog/curated-models.js";
import { loadConfig } from "../../config/config.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import type { ModelPurposesPayload } from "../../gateway/server-methods/model-purposes.js";
import { getSessionContextUsage } from "../../sessions/context-usage.js";
import { resolveAgentModelChoice } from "../agent-model-choice.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import { checkOnboardStatus } from "../auth-profiles/onboard-status.js";
import { accountKindOfProfile, accountKindServed, isSubscriptionServed } from "../model-billing.js";
import { modelKey } from "../model-key.js";
import { configuredModelPick } from "../model-picks.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { offerRunModelSwitch } from "../pi-embedded-runner/run/model-switch-seam.js";
import { resolveEffectiveEffortSpec } from "../providers/delegated-effort.js";
import { resolveProviderDisplay } from "../providers/provider-display.js";
import { readChatRowJudge } from "../routing/chat-row-routability.js";
import { isListedKind, LISTED_KINDS, type ListedKind, turnedOffRefusal } from "../routing/kind-resolver.js";
import { grantModelPin, hasModelPinGrant, redeemModelPinGrant, setModelSwitch } from "../routing/store.js";
import { modelRefusalFromResolverError, resolveNamedEffortChoice } from "../session-model-authority.js";
import { applyResolvedModelDefault, resolveModelDefault } from "./model-defaults.js";
import {
  compactGradeTokens,
  compareGrades,
  GRADE_SORT_KEYS,
  GRADES_LEGEND,
  gradesField,
  hasGradeBounds,
  isGradeSortKey,
  matchesGradeBounds,
  readGradeBounds,
} from "./model-grades-view.js";
import {
  automaticRoutingStatus,
  indexRoutingUnavailable,
  modelRoutingKey,
  readRoutingUnavailableModels,
  type RoutingUnavailableModel,
  type RoutingUnavailableReason,
} from "./model-routing-status.js";
import { executeAskOnce } from "./models-ask-once.js";
import { executeListKind, isModelListKind, kindListsOf, MODEL_LIST_KINDS } from "./models-kinds.js";
import { executeReorder, executeVoiceRoute } from "./models-voice.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { toolRefusalResult } from "./registry/tool-result.js";
import {
  BILLING_FLAGS,
  billingWords,
  DECIDING_LEVEL_WORDS,
  decidingLevelFlag,
  instructionNotCountedNote,
  NEEDS_OK_FLAG,
  OUTSIDE_ROUTING_INSTRUCTION_PARAM,
  OUTSIDE_ROUTING_TOOL_RULE,
  outsideRoutingSwitchOffRefusal,
  outsideRoutingWarning,
  ROW_DECISION_LEGEND,
} from "./routing-row-words.js";
import { getResolvedSessionEffort } from "./session-effort.js";

/** The kinds one call of an agent's names a model for (ask_pin): never a call's own lists, which no call names. */
const ASK_ONCE_KINDS: readonly ListedKind[] = LISTED_KINDS.filter(
  (kind) => kind !== "call-listening" && kind !== "realtime",
);

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** Shape of entries returned by the `models.list` runtime RPC. */
interface CatalogModel {
  id: string;
  name?: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
  input?: string[];
  /** Role suitability grades (Model Router roles); see capability field docs below. */
  capabilities?: Record<string, "native" | "limited" | "unsupported">;
  /** The provider's default pick; routing leads with it when nothing is set. */
  recommended?: boolean;
  releasedAt?: string;
  tagline?: string;
  description?: string;
  /** Catalogue effort surface: which thinking levels this model accepts, its
   *  default, and extra toggles (fast). Stamped by loadModelCatalog. */
  effort?: {
    levels?: string[];
    native?: string;
    default?: string;
    adaptive?: boolean;
    binary?: boolean;
    toggles?: { fast?: boolean; verbosity?: boolean };
    note?: string;
  };
  /** Effective instance default after per-model and global configuration. */
  configuredEffort?: string;
  /** Availability annotation (operator ruling 23 / #488): why this entry
   *  cannot be picked right now, at the level the reason lives. Absent means
   *  available. `level: "provider"` + `reason: "provider_disabled"` is the
   *  operator's switch -- visible here, unusable everywhere. */
  availability?: {
    state: "available" | "cooled" | "unavailable";
    level?: "model" | "account" | "provider";
    reason?: string;
    source?: "operator" | "automatic";
    until?: number;
  };
  /** Kept out of automatic use (routable model lists plan): every account of
   *  this model's provider (`level: "account"`) or the model itself, in the
   *  Not routable list on Agent Models (`level: "model"`). Still selectable,
   *  and serves when chosen on purpose; Player One never picks it by itself. */
  notRoutable?: { level: "account" | "model"; reason: string; needsOk?: true; needsOkAccount?: string };
  /** How the row bills, in one of the five phrases (canon `billing-phrase.ts`), as the runtime says it. */
  billing?: BillingPhrase;
  /** The level that decided the row's place, in the canon's order (off, allowed, account, blocked, nothing). */
  decidedBy?: DecidingLevel;
}

interface SessionsPatchPayload {
  ok?: boolean;
  entry?: Record<string, unknown>;
  resolved?: {
    modelProvider?: string;
    model?: string;
    thinkingLevel?: string;
    thinkingLevelIsOverride?: boolean;
  };
  /** The runtime refused the model part of the patch (context fit, or the
   *  provider is switched off -- #488); the session keeps its previous model
   *  and the tool must say so instead of reporting done. */
  modelRefused?: {
    candidate?: string;
    message?: string;
    required?: number;
    candidateContextWindow?: number;
  };
}

/** One flag per availability verdict, rendered in the compact row (#488). */
function availabilityFlag(availability: CatalogModel["availability"]): string | null {
  if (!availability || availability.state === "available") {
    return null;
  }
  if (availability.state === "cooled") {
    return "cooled";
  }
  switch (availability.level) {
    case "provider":
      return "off:provider";
    case "account":
      return "off:account";
    case "model":
      return "off:model";
    default:
      return "off";
  }
}

interface ConfigSnapshot {
  hash?: string;
  config?: {
    agents?: {
      defaults?: {
        thinkingDefault?: string;
        models?: Record<string, { params?: { thinking?: string } }>;
      };
    };
  };
}

const THINKING_LEVELS = ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive"] as const;

type ThinkingLevel = (typeof THINKING_LEVELS)[number];

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

async function fetchCatalog(): Promise<CatalogModel[]> {
  return withLoopbackGateway(async (client) => {
    const payload = await client.request<{ models?: CatalogModel[] }>("models.list", {});
    return Array.isArray(payload?.models) ? payload.models : [];
  });
}

/** Provider ids with a usable credential (auth profile, env var, or config). */
function connectedProviderIds(): Set<string> {
  const ids = new Set<string>();
  try {
    for (const p of checkOnboardStatus(getStateDir()).providers) {
      ids.add(p.provider.toLowerCase());
    }
  } catch {
    // Best-effort; an empty set just means no `connected` flags.
  }
  return ids;
}

function matchesSearch(model: CatalogModel, display: string, needle: string): boolean {
  const haystack =
    `${model.provider} ${display} ${model.id} ${model.name ?? ""} ${model.tagline ?? ""} ${model.description ?? ""}`.toLowerCase();
  return haystack.includes(needle);
}

// Paging bounds. Compact rows are ~80 chars, full entries ~600, so the
// defaults land both formats at a similar result size.
const COMPACT_PAGE_SIZE = 60;
const FULL_PAGE_SIZE = 12;
const MAX_PAGE_SIZE = 200;

/** A row's two groups of grades, read in-process from the catalogue in hand. */
function rowGrades(model: { provider: string; id: string }): ProjectedGrades | undefined {
  return curatedModelGrades(model.provider, model.id);
}

function readPositiveInt(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

function formatContextWindow(n: number | undefined): string | null {
  if (!n || n <= 0) {
    return null;
  }
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}m`;
  }
  if (n < 1000) {
    return String(n);
  }
  return `${Math.round(n / 1000)}k`;
}

// One line per model; the legend in the list response explains the segments.
function compactModelRow(m: CatalogModel, pid: string, routingReason?: RoutingUnavailableReason): string {
  const flags: string[] = [];
  if (m.recommended) {
    flags.push("rec");
  }
  if (m.reasoning) {
    flags.push("think");
  }
  const agentic = m.capabilities?.agentic;
  if (agentic === "native") {
    flags.push("agentic");
  } else if (agentic === "limited") {
    flags.push("agentic:ltd");
  } else if (agentic === "unsupported") {
    flags.push("agentic:no");
  }
  if (m.capabilities?.["tool-use"] === "native") {
    flags.push("tools");
  }
  if (m.capabilities?.coding === "native") {
    flags.push("code");
  }
  if (m.capabilities?.vision === "native" || (m.input ?? []).includes("image")) {
    flags.push("vision");
  }
  if ((m.input ?? []).includes("audio")) {
    flags.push("audio");
  }
  if ((m.input ?? []).includes("video")) {
    flags.push("video");
  }
  if (m.capabilities?.image === "native") {
    flags.push("image");
  }
  if (routingReason === "operator_ignored") {
    flags.push("route:ignored");
  } else if (routingReason) {
    flags.push("route:quarantined");
  }
  const offFlag = availabilityFlag(m.availability);
  if (offFlag) {
    flags.push(offFlag);
  }
  // The row's place and the level that decided it, as the runtime says them.
  const levelFlag = decidingLevelFlag(m.decidedBy);
  if (levelFlag) {
    flags.push(levelFlag);
  } else if (m.notRoutable) {
    flags.push("not-routable");
  }
  if (m.notRoutable?.level === "account" && m.notRoutable.needsOk) {
    flags.push(NEEDS_OK_FLAG);
  }
  if (m.billing) {
    flags.push(BILLING_FLAGS[m.billing]);
  }

  const name = m.name ?? m.id;
  const parts = [name && name !== m.id ? `${m.id} (${name})` : m.id];
  const ctx = formatContextWindow(m.contextWindow);
  if (ctx) {
    parts.push(ctx);
  }
  if (flags.length > 0) {
    parts.push(flags.join(" "));
  }
  parts.push(...compactGradeTokens(rowGrades(m)));
  const effort = m.configuredEffort ?? m.effort?.default;
  if (effort) {
    parts.push(`eff:${effort}`);
  }
  return parts.join(" · ");
}

const COMPACT_LEGEND =
  "Row: id (name) · context · flags · P C S rc · ov re cd ag sp · eff:default-effort. " +
  GRADES_LEGEND +
  " No grades = uncurated or ungraded. Flags: bill:plan, bill:included and bill:free cost nothing more " +
  "(STRONGLY prefer them for routing; bill:per-use and bill:plan+extra can add to a bill and need operator " +
  "confirmation) · rec=provider's default pick · think=reasoning · agentic=drives tool-using agent loops " +
  "(agentic:ltd / agentic:no = do NOT route autonomous work here; no agentic flag = " +
  "uncurated, no grades) · tools/code=native tool-use/coding · vision/audio/video=accepted " +
  "inputs · image=GENERATES images. route:ignored=operator ignore; route:quarantined=automatic routing " +
  "currently skips the model after an availability failure. Both remain manually selectable. " +
  "off:provider=the operator switched this PROVIDER off (no model of it can be picked, pinned or " +
  "routed -- you cannot change that; point at Admin → Accounts) · off:account=every account " +
  "of the provider is off · off:model=model unavailable · cooled=temporarily cooling. " +
  ROW_DECISION_LEGEND +
  " A row that is not routable is still selectable and serves when chosen on purpose; routing never picks it or fails " +
  "over to it by itself, and an agent's pin or one call that names it asks the operator first. " +
  "format:'full' adds capability grades, both groups of grades as fields (with the evidence for each global " +
  "grade and the speed's basis), accepted effort levels, taglines and input modes. " +
  ACCOUNT_LEGEND;

/** A row's grades as a field: each group the catalogue has (a pick's own inputs, `powerOff` and `onPlan`, left out). */
function rowGradesField(m: CatalogModel): { grades?: NonNullable<ReturnType<typeof gradesField>> } {
  const grades = gradesField(rowGrades(m));
  return grades ? { grades } : {};
}

function fullModelEntry(m: CatalogModel, pid: string, routingReason?: RoutingUnavailableReason): object {
  return {
    id: m.id,
    name: m.name ?? m.id,
    contextWindow: m.contextWindow ?? null,
    reasoning: m.reasoning ?? false,
    subscription: isSubscriptionServed(pid),
    ...(m.input && m.input.length > 0 ? { input: m.input } : {}),
    // Curated routing/selection metadata. `agentic` is the master flag:
    // capabilities.agentic === "limited" => do NOT route autonomous
    // tool-using work at this model (it is specialised or weak); it is also
    // skipped as an implicit default. Other capability keys grade specific
    // roles (tool-use / coding / reasoning / vision / chat / passthrough)
    // as native|limited|unsupported. recommended = the provider's default
    // pick.
    ...(m.capabilities ? { capabilities: m.capabilities } : {}),
    // Both groups of grades on the catalogue-wide 0 to 10 scale (10 = most
    // capable, dearest, fastest). Absent on a row the catalogue does not grade.
    ...rowGradesField(m),
    ...(m.recommended ? { recommended: true } : {}),
    ...(m.tagline ? { tagline: m.tagline } : {}),
    // Effort surface: the thinking levels this model accepts + its default,
    // so an agent can see what /think-style control is available per model.
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.configuredEffort ? { configuredEffort: m.configuredEffort } : {}),
    automaticRouting: automaticRoutingStatus(routingReason),
    // Why this entry cannot be picked right now, at the level the reason
    // lives (#488); absent means available.
    ...(m.availability && m.availability.state !== "available" ? { availability: m.availability } : {}),
    // Kept out of automatic use, with the reason at its level; still selectable.
    ...(m.notRoutable ? { notRoutable: m.notRoutable } : {}),
    // The row's place, the level that decided it and how it bills, as the runtime answered them.
    ...(m.decidedBy === "off" ? {} : { place: m.notRoutable ? "not_routable" : "routable" }),
    ...(m.decidedBy ? { decidedBy: m.decidedBy, decided: DECIDING_LEVEL_WORDS[m.decidedBy] } : {}),
    ...(billingWords(m.billing) ? { billing: billingWords(m.billing) } : {}),
  };
}

// Capability filter keys -- the SAME set the UI model picker offers
// (ui/src/components/ModelPickerModal.tsx matchesCapabilityFilters). Keep the
// two in step. Each selects a FACT off the curated grades, so an uncurated row
// (no grades) is excluded the moment any capability filter is set -- filters
// select facts, not guesses.
export const MODELS_CAPABILITY_FILTERS = [
  "subscription",
  "agentic",
  "recommended",
  "reasoning",
  "tools",
  "coding",
  "vision",
  "translate",
  "image",
] as const;

function toFilterList(value: unknown): string[] {
  const raw = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  return raw
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

function matchesCapability(model: CatalogModel, pid: string, key: string): boolean {
  switch (key) {
    case "subscription":
      return isSubscriptionServed(pid);
    case "agentic":
      return model.capabilities?.agentic === "native";
    case "recommended":
      return model.recommended === true;
    case "reasoning":
      return model.reasoning === true;
    case "tools":
      return model.capabilities?.["tool-use"] === "native";
    case "coding":
      return model.capabilities?.coding === "native";
    case "vision":
      // vision = accepts image INPUT (distinct from `image` = generates images).
      return model.capabilities?.vision === "native" || (model.input ?? []).includes("image");
    case "translate":
      return model.capabilities?.translate === "native";
    case "image":
      // image = GENERATES images (e.g. fal/FLUX, Gemini image, gpt-image-2).
      return model.capabilities?.image === "native";
    default:
      return true;
  }
}

/**
 * The three actions that change the INSTANCE, not the caller's session.
 *
 * `ignore` / `unignore` decide whether automatic routing may pick a model for
 * anybody, and `set_effort_default` writes the global or per-model effort
 * default every agent's turn then inherits. None of them is a session choice,
 * so none of them travels with the ruling that put this tool in every active
 * agent's policy.
 */
const INSTANCE_WIDE_ACTIONS = new Set(["ignore", "unignore", "block", "reorder", "set_effort_default"]);

/** What the caller is told instead, per action. Names the alternative, once. */
const INSTANCE_WIDE_ALTERNATIVE: Record<string, string> = {
  ignore: "Ask the operator, or the main agent, to take a model out of automatic routing for this instance.",
  unignore: "Ask the operator, or the main agent, to put a model back into automatic routing for this instance.",
  block:
    "Ask the operator, or the main agent, to block a model for this instance; models(action=switch) changes only your own session's model.",
  reorder: "Ask the operator, or the main agent, to reorder the voice list (Admin > Voice Models).",
  set_effort_default:
    "Ask the operator, or the main agent, to change an instance-wide effort default; models(action=switch) sets the level for your own session.",
};

/**
 * Main-only, derived from the caller's own session key.
 *
 * The key carries the agent (`agent:<id>:...`), and the config says which
 * agent is the default -- that pair IS "am I the operator's agent", and it is
 * the same pair `avatar_set` asks before letting a caller retarget somebody
 * else. A key we cannot parse resolves to the default agent id, which would
 * open the gate, so an unreadable or absent key is refused too: the caller
 * has not shown it is main.
 *
 * Returns the refusal to send back, or `null` when the caller may proceed.
 */
/**
 * Who the caller is, from its own session key: its agent, and whether that is
 * the instance's default (main) agent. An unreadable or absent key is never
 * main: it resolves to the default agent id, which would open the gate.
 */
function callerOf(sessionKey: string): { agentId: string; isMain: boolean } {
  const trimmed = sessionKey.trim();
  const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({ config: loadConfig(), sessionKey: trimmed });
  return { agentId: sessionAgentId, isMain: !!trimmed && sessionAgentId === defaultAgentId };
}

function refuseInstanceWideForNonMain(sessionKey: string, action: string) {
  if (callerOf(sessionKey).isMain) {
    return null;
  }
  return toolRefusalResult(
    "main_agent_only",
    `models(action=${action}) changes this whole instance, so it belongs to the main agent. ${
      INSTANCE_WIDE_ALTERNATIVE[action] ?? "Ask the operator, or the main agent, to make an instance-wide change."
    }`,
  );
}

export function createModelsTool(registrationCtx?: {
  sessionKey?: string;
  /** The run's own facts, so a card is raised only from the operator's own chats (as permission_request raises one). */
  operatorDeviceTurn?: OperatorDeviceTurn;
}) {
  const registrationSessionKey = typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  return {
    name: "models",
    label: "Models (list / switch / routing availability / effort defaults)",
    description:
      "The live model catalogue, this session's model switch, automatic-routing availability, and instance-wide effort defaults. action=list (default): CONNECTED providers' models, grouped by provider and paged (page/pageSize). Compact rows (default) carry the routing essentials -- `id (name) · context · flags · P C S · eff:default` -- with a legend in the reply; format='full' returns complete metadata per model (capability grades, accepted thinking levels + effort defaults, automatic-routing status, tagline, input modes) -- combine it with provider/search to keep the result small. The `action=list` reply's `current` field (not an action; chat list only; use `whoami` for live session identity) carries this session's model, effective thinkingLevel with override provenance, and fastMode. Each row says how it bills (compact `bill:` flags; format='full' `billing`: In your plan, Included, Free, Pay per use, or Plan, can cost extra) and its place with the level that decided it (format='full' `place` routable = used automatically or not_routable = only when picked, and `decidedBy`: off, allowed, account, blocked or nothing), exactly as the pages list it: answer from those, never your own reading. Routing rules: STRONGLY prefer rows that cost nothing more (bill:plan, bill:included, bill:free) -- bill:per-use and bill:plan+extra rows can add to a bill and need explicit operator confirmation; do NOT route autonomous tool-using work at a model graded `agentic` limited or unsupported (a model with no agentic flag is simply uncurated -- no grades exist for it). Only providers with active credentials list by default; any provider/search/capabilities/grade filter searches the full catalogue regardless of connection state (search also matches names and taglines). action=switch changes only THIS session's model and/or thinkingLevel, within the running turn: you carry on on the new model or effort; use model='default' or thinkingLevel='default' to clear a session override. A row flagged `not-routable:blocked` is a model the operator switched off for the kind, and `not-routable:account` one whose account's switch for the kind is off in its Used for panel on Accounts: either is used only when picked, and serves when chosen on purpose. Pinning one for yourself or for what you start (switch, a spawn, a teammate, a job) is a choice that lasts and can bill, so it may need the operator's yes: a pin that needs it is refused and says so, and action=ask_pin model=<provider/model> reason=<one sentence for the card> asks on a card in this chat (or answers that the pin needs no approval) and you are told the answer; the yes covers one pin in the next 30 minutes, and a single call of another kind (decide, image_generate, image, pdf, audio_say, a TTS directive) that names a model or provider whose account can bill and is not allowed for that kind, held (flagged `needs-ok`) or never allowed, is refused, and the way to it is providers(action=use_for) for that account and kind, never ask_pin; any other model or provider used only when picked for that kind is refused with the way to ask, action=ask_pin model=<row key> kind=<kind> reason=<one sentence>, whose yes covers one call in the next 30 minutes, and the refusal says the operator can add it to the kind's list so it is used without asking next time. action=block model=<model> kind=<kind> (chat when left out) blocks one model for a kind: only when picked from then on. Moving down never bills, so no card is needed, but it changes the whole instance and is the MAIN agent's alone. Allowing a model, or lifting a block, makes it used automatically and can bill, so it is the operator's, on the kind's page (Agent Models for chat), which asks once: action=allow model=<model> kind=<kind> reason=<one sentence for the card> asks them on a card, or writes it at once when their own instruction names it (instruction), and only while they let agents ask for models outside routing: models(action=set) refuses to make a row used only when picked the one for a kind, and asks the operator on a card before such a row becomes the cheap or fast pick, even for the main agent. Tell the operator, or ask_pin for a lasting choice of your own. action=reorder kind=spoken-replies|realtime|call-listening order=[row keys] reorders the Speech, Realtime or Listening on calls list (Admin > Voice Models; the Live calls order decides no call now) as a drag on the page does: the rows named go first, in that order, and the other rows used automatically keep theirs after them; a row below the line stays the operator's to move up. It changes the whole instance and is the MAIN agent's alone. action=voice agent=<agent id> (you when left out) answers what that agent's voice uses and why: transcription (voice notes, the Transcription list), speech (spoken replies and audio_say: the agent's own speech provider, else the Speech list) and call (a live call: listensWith, speaksWith with its voice, and realtime, the realtime model and voice when one runs the call), each with decidedBy, the level that decided it (agent, list, call-mode, config; agent on a realtime call is its Realtime with). Answer 'why did it speak with that voice' from it, never your own reading of the lists. action=ignore makes automatic routing skip one model INSTANCE-WIDE; action=unignore makes it eligible again. Both require model, leave explicit manual selection available, and are the MAIN agent's alone -- every other agent is refused and told to ask. action=effort_defaults reads INSTANCE-WIDE global and per-model effort defaults. action=set_effort_default changes an INSTANCE-WIDE default and is likewise the MAIN agent's alone: omit model for the global default, or pass provider/model for one model; thinkingLevel='default' clears that setting. action=levels answers the thinking levels one or more models accept (`model`, or `models` for several) with each model's catalogue default and the instance's configured default, without listing the catalogue: the read to make before writing a level on a routing chain entry (`provider/model[level]`) or switching a session's level. Precedence of a turn's level: the chat/session's own level, then the level on the routing chain entry that names the model, then the per-agent default, the per-model default, the global default, the catalogue default; the model's own list clamps last. Every active agent has this tool and may run list, levels, effort_defaults, ask_pin and switch; switch only ever changes YOUR OWN session, exactly as an operator pinning it from the dashboard would, and a model this instance's catalogue does not carry is refused by name rather than substituted. Switching is NOT the normal course: leave the routing alone unless the operator asked for a particular model or effort, or a skill, brief, AGENTS.md or team page you are following names one for this work. Do not switch because the task feels hard or a dearer model might do better; a dearer model is the operator's call. kind: list defaults to chat models; kind=image-generation, image-description, audio-description, transcription, realtime-transcription, speech, narration, realtime-voice, embedding, web-search or judgement lists the models for that job instead (kind=live-voice lists the Live calls providers, whose switches still hold for calls; kind=call-listening lists Listening on calls, what a chained call listens with), per provider: usable or why not, the catalogue default, what this instance uses now and where that is set, the price, and for voices the gender and accent the provider states (filters gender, accent); a kind with lists also gives its order (`routable`, used automatically) and what is used only when picked (`notRoutable`), each row with how it bills and the level that decided it. Grades: each curated chat model carries two groups, 0 to 10 on ONE scale: the model itself across every provider (overall, reasoning, coding, agent, reference speed, each marked independent or maker-reported) and the model on this provider (power, cost, speed, relative cost against the provider's other models); compact rows show them as `P C S rc` and `ov re cd ag sp`, format='full' as a grades field. minPower, maxCost, minSpeed, maxRelativeCost, minOverall, minReasoning, minCoding and minAgent filter on them, and sortBy orders by one, best first. To choose a model for a kind of work yourself, read the model's own grades (coding for code, agent for tool-using work) beside its grades on the provider. action=recommend work='<the work>' recommends a model and an effort for a piece of work when the operator asks you to find one: the decision model's choice with the top options' probabilities, or, with none connected, a chat model's answer to the same question, asked separately. It never switches anything; say what you recommend and why, and switch only when the operator asks. action=pick need=cheap|fast|default answers what a job with that need gets on this instance, on the account provider names (else the default route's; a pick stays on its job's account), each model with its effort and why it was chosen: it is the router's own answer, so use it rather than ranking rows yourself. action=set changes one of the instance's model defaults, the settings the admin model pages write (setting + model; cheap and fast also take effort): the model is resolved through the catalogue and refused where this installation cannot use it. The main agent's set is applied at once, except a model that bills per use made the first of a kind ahead of the rows in the operator's plan (it changes what bills first), which asks the operator on a card like any other agent's set; any other agent's set asks the operator on a card in this chat (give reason) and you are told the answer. Your own voice, and everything else about voice, is the voice tool's; your own model is action=switch. Each provider, each pick entry, and the `action=list` reply's `current` field say what kind of account is behind the provider in `account`: API (an API key, billed per token by the provider), Subscription (a plan or sign-in, not a pay-per-token key) or Included (provided with Player One, at no cost to you). Use providers_info for account/plan detail and whoami for current identity. " +
      OUTSIDE_ROUTING_TOOL_RULE,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "pick",
            "recommend",
            "set",
            "switch",
            "ask_pin",
            "ignore",
            "unignore",
            "block",
            "allow",
            "reorder",
            "voice",
            "levels",
            "effort_defaults",
            "set_effort_default",
          ],
          description: "What to do. Defaults to 'list'.",
        },
        kind: {
          type: "string",
          enum: [...new Set<string>([...MODEL_LIST_KINDS, ...ROUTING_KINDS])],
          description:
            "list: which models to list. chat (default) = chat models, as below. Any other kind lists the models for that job, as the admin model pages do: image-generation, image-description, video-description, pdf-reading, audio-description, transcription, realtime-transcription, speech, narration, realtime-voice, embedding, web-search, judgement; live-voice lists the Live calls providers, whose order decides no call now; realtime (Realtime) lists the speech-to-speech models a realtime call runs on, and call-listening (Listening on calls) the streaming transcribers a chained call listens with, each in their order. reorder: spoken-replies (Speech), realtime or call-listening. block: the kind the block is for (chat when left out): chat, judgement, web-search, image-generation, image-description, video-description, pdf-reading, transcription, spoken-replies, live-voice, realtime, call-listening or embedding. ask_pin: the kind one call of yours names the model for (any listed kind but chat): the card asks for that one call.",
        },
        order: {
          type: "array",
          items: { type: "string" },
          description:
            "reorder only: the list's row keys (provider ids such as microsoft, elevenlabs, openai for Speech; provider/model for Realtime and Listening on calls), first first, as models(action=list, kind=speech|realtime|call-listening) gives them under routable.",
        },
        agent: {
          type: "string",
          description: "voice only: the agent whose voice to explain, by id. Absent: you.",
        },
        gender: {
          type: "string",
          enum: [...VOICE_GENDERS],
          description:
            "list kind=speech|narration|realtime-voice only: keep voices of this gender, as the provider states it.",
        },
        accent: {
          type: "string",
          description:
            "list kind=speech|narration|realtime-voice only: keep voices whose stated accent contains this (e.g. 'British').",
        },
        provider: {
          type: "string",
          description:
            "list: limit to one provider id (e.g. 'anthropic', 'openai-codex', 'xai'). pick: the account the job runs on (a pick by need stays on its chat's account); absent, the account of the instance's default route.",
        },
        search: {
          type: "string",
          description:
            "list only: case-insensitive substring matched against provider id/brand and model id/name/tagline/description (e.g. 'opus', 'grok', 'gpt').",
        },
        format: {
          type: "string",
          enum: ["compact", "full"],
          description:
            "list only: 'compact' (default) = one line per model with flags; 'full' = complete metadata (capability grades, accepted thinking levels, tagline, input modes). Use 'full' with provider/search to keep the result small.",
        },
        page: {
          type: "number",
          description: "list only: 1-based page number (default 1).",
        },
        pageSize: {
          type: "number",
          description: "list only: models per page (default 60 compact / 12 full, max 200).",
        },
        capabilities: {
          type: "array",
          items: { type: "string", enum: [...MODELS_CAPABILITY_FILTERS] },
          description:
            "list only: keep only models matching ALL of these curated capability facts. image = GENERATES images (fal/FLUX, Gemini image, gpt-image-2); vision = accepts image INPUT; agentic = drives tool-using agent loops; tools = strong tool-use; coding / translate / reasoning; recommended = the provider's default pick; subscription = plan-billed. Same set as the UI model picker. Uncurated models (no grades) are excluded when any capability filter is set.",
        },
        minPower: {
          type: "number",
          description: `list only: keep models whose power grade is at least this (0 to ${GRADE_MAX}; ${GRADE_MAX} = most capable).`,
        },
        maxCost: {
          type: "number",
          description: `list only: keep models whose cost grade is at most this (0 to ${GRADE_MAX}, from the list price; 0 = free).`,
        },
        minSpeed: {
          type: "number",
          description: `list only: keep models whose speed grade is at least this (0 to ${GRADE_MAX}, at the model's quickest setting).`,
        },
        maxRelativeCost: {
          type: "number",
          description: `list only: keep models whose relative cost is at most this (0 to ${GRADE_MAX} against their provider's cheapest model, 0 = its cheapest; on a plan, how fast it draws the quota).`,
        },
        minOverall: {
          type: "number",
          description: `list only: keep models whose overall grade (the model itself, across every provider) is at least this (0 to ${GRADE_MAX}).`,
        },
        minReasoning: {
          type: "number",
          description: `list only: keep models whose reasoning grade (the model itself) is at least this (0 to ${GRADE_MAX}).`,
        },
        minCoding: {
          type: "number",
          description: `list only: keep models whose coding grade (the model itself) is at least this (0 to ${GRADE_MAX}).`,
        },
        minAgent: {
          type: "number",
          description: `list only: keep models whose agent grade (the model itself: tool-using, multi-step work) is at least this (0 to ${GRADE_MAX}).`,
        },
        sortBy: {
          type: "string",
          enum: [...GRADE_SORT_KEYS],
          description:
            "list only (chat models): order by one grade, best first (highest for overall, reasoning, coding, agent, power and speed; lowest for cost and relativeCost), before paging, so page 1 holds the best rows whatever their provider. A row without that grade comes last.",
        },
        setting: {
          type: "string",
          enum: [...MODEL_DEFAULT_SETTINGS],
          description:
            "set only: the instance default to change: image-generation, image-description, web-search (a provider), embedding (the installation's embedding model), speech, narration, realtime-transcription, realtime-voice, judgement, or cheap and fast (the model picks for background jobs).",
        },
        effort: {
          type: "string",
          description:
            "set setting=cheap|fast only: the effort the pick runs at, one of the model's levels; left out, its quickest setting.",
        },
        reason: {
          type: "string",
          description:
            "set, for any agent but main, and ask_pin: why, in one sentence the operator reads on the approval card.",
        },
        work: {
          type: "string",
          description:
            "recommend only: the work a model is wanted for, in the operator's words or the brief itself (the first 12,000 characters are read).",
        },
        need: {
          type: "string",
          enum: ["cheap", "fast", "default"],
          description:
            "pick only: cheap (as low as cost goes while still doing text work and categorisation), fast (very quick, OK quality) or default (the ordinary route).",
        },
        models: {
          type: "array",
          items: { type: "string" },
          description: "levels only: several models at once, as provider/model-id (or unique bare ids). Up to 20.",
        },
        model: {
          type: "string",
          description:
            "ask_pin: the not-routable model to pin, as provider/model-id; with kind (not chat), the row of that kind's list one call of yours names, as models(action=list, kind=<kind>) lists it. block: the model to block, as provider/model-id for chat (a unique bare id works) or the row's key as models(action=list, kind=<kind>) lists it. levels: one model as provider/model-id (or a unique bare id). switch: target model as provider/model-id, a bare model id, or 'default' to clear the session override. ignore/unignore: model to change; a unique bare id works, while a full provider/model reference can also clear a stale unavailable row that has left the catalogue. set_effort_default: omit this for the global default, or pass provider/model-id (a unique bare id also works) for a per-model default. set: provider/model-id, as models(action=list, kind=<setting>) lists it (web-search also takes a provider on its own).",
        },
        instruction: {
          type: "string",
          description: `switch, ask_pin and allow, for a model outside routing: ${OUTSIDE_ROUTING_INSTRUCTION_PARAM}`,
        },
        thinkingLevel: {
          type: "string",
          // No `enum` here, on purpose. The runner validates arguments against
          // the schema before execute runs, and a schema refusal reaches the
          // agent as "Validation failed for tool", a FAULT with the failure
          // banner and the save-a-memory nudge behind it (0.3.220 shakedown,
          // A1). The tool answers an unknown level itself, as a refusal, so
          // the list lives in the description, where it informs without
          // refusing.
          description: `switch: thinking level for this session, one of ${THINKING_LEVELS.join(", ")}. set_effort_default: instance-wide global or per-model default. Use 'default' to clear the relevant setting. An unknown level is refused by name; unsupported per-model levels fail without changing config; use action=list with format:'full' to inspect effort.levels first.`,
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
      const action = typeof params.action === "string" ? params.action : "list";
      try {
        // Before anything reads a catalogue or opens a connection: the three
        // instance-wide actions are the main agent's alone.
        if (INSTANCE_WIDE_ACTIONS.has(action)) {
          const refusal = refuseInstanceWideForNonMain(sessionKey, action);
          if (refusal) {
            return refusal;
          }
        }
        if (action === "switch") {
          return await executeSwitch(sessionKey, params, registrationCtx?.operatorDeviceTurn);
        }
        if (action === "ask_pin") {
          return await executeAskPin(sessionKey, params, registrationCtx?.operatorDeviceTurn);
        }
        if (action === "ignore") {
          return await executeRoutingAvailability(params, true);
        }
        if (action === "unignore") {
          return await executeRoutingAvailability(params, false);
        }
        if (action === "block") {
          return await executeBlock(params);
        }
        if (action === "allow") {
          return await executeAllow(sessionKey, params, registrationCtx?.operatorDeviceTurn);
        }
        if (action === "reorder") {
          return await executeReorder(params);
        }
        if (action === "voice") {
          const named = typeof params.agent === "string" ? params.agent.trim() : "";
          return await executeVoiceRoute(named || callerOf(sessionKey).agentId);
        }
        if (action === "effort_defaults") {
          return await executeEffortDefaults();
        }
        if (action === "levels") {
          return await executeLevels(params);
        }
        if (action === "pick") {
          return await executePick(params);
        }
        if (action === "recommend") {
          return await executeRecommend(sessionKey, params);
        }
        if (action === "set") {
          return await executeSet(sessionKey, params, registrationCtx?.operatorDeviceTurn);
        }
        if (action === "set_effort_default") {
          return await executeSetEffortDefault(params);
        }
        return await executeList(sessionKey, params);
      } catch (e) {
        return err("models_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

function catalogRef(model: CatalogModel): string {
  return `${model.provider}/${model.id}`;
}

function resolveCatalogModel(
  catalog: CatalogModel[],
  requested: string,
): { model: CatalogModel; ref: string } | { error: ReturnType<typeof err> } {
  const needle = requested.trim().toLowerCase();
  const matches = catalog.filter((model) => {
    const ref = catalogRef(model).toLowerCase();
    return needle.includes("/") ? ref === needle : model.id.toLowerCase() === needle;
  });
  if (matches.length === 0) {
    return {
      error: err(
        "unknown_model",
        `Model '${requested}' is not in the live model catalogue. Use action=list to choose a valid model.`,
      ),
    };
  }
  if (matches.length > 1) {
    return {
      error: err(
        "ambiguous_model",
        `Model id '${requested}' exists on more than one provider. Pass the full provider/model reference.`,
      ),
    };
  }
  const model = matches[0];
  return { model, ref: catalogRef(model) };
}

function resolveUnavailableModel(
  unavailable: RoutingUnavailableModel[],
  requested: string,
): { ref: string } | { error: ReturnType<typeof err> } {
  const needle = requested.trim().toLowerCase();
  const matches = unavailable.filter((row) => {
    const ref = row.modelKey.toLowerCase();
    const id = ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref;
    return needle.includes("/") ? ref === needle : id === needle;
  });
  if (matches.length === 0) {
    return {
      error: err(
        "unknown_model",
        `Model '${requested}' is neither in the live catalogue nor currently unavailable for routing.`,
      ),
    };
  }
  if (matches.length > 1) {
    return {
      error: err(
        "ambiguous_model",
        `Model id '${requested}' has more than one unavailable provider match. Pass the full provider/model reference.`,
      ),
    };
  }
  return { ref: matches[0].modelKey };
}

/** How long the pin the operator's own instruction allows stays open: the switch makes it at once. */
const TOLD_PIN_GRANT_TTL_MS = 2 * 60 * 1000;

/**
 * An agent's pin of a model outside routing, through the one gate (agents/agent-model-choice.ts, canon
 * agent-model-choice.ts): `free` when the rule lets it run by itself; with the switch off, refused, and no card;
 * with it on, `told` when the operator's recorded instruction names it (one grant, so the pin writer lets this pin
 * through), else the `model-pin` card. Every answer that lands on such a model carries the billing warning.
 */
async function gatePinOutsideRouting(params: {
  sessionKey: string;
  model: CatalogModel;
  ref: string;
  instruction?: string;
  reason: string;
  /** How long a `told` grant stays open, for the pin that follows at once; 0 opens none (ask_pin, which pins nothing). */
  toldGrantMs: number;
  operatorDeviceTurn?: OperatorDeviceTurn;
}): Promise<
  { go: true; warning?: string; granted?: "card" | "told"; toldBy?: string } | { answer: Record<string, unknown> }
> {
  const row = { provider: params.model.provider, model: params.model.id };
  if (readChatRowJudge()(row).routable) {
    return { go: true };
  }
  const choice = await resolveAgentModelChoice({
    ...row,
    names: params.model.name ? [params.model.name] : [],
    routable: false,
    caller: { runId: params.operatorDeviceTurn?.runId ?? undefined, sessionKey: params.sessionKey },
    instruction: params.instruction,
  });
  if (choice.outcome === "refused") {
    return { answer: err("outside_routing_off", outsideRoutingSwitchOffRefusal(`Model "${params.ref}"`)) };
  }
  const warning = outsideRoutingWarning({
    subject: params.ref,
    agentsMayAsk: choice.agentsMayAsk,
    ...(choice.toldBy ? { toldBy: choice.toldBy } : {}),
  });
  const key = modelKey(row.provider, row.model);
  // The operator's yes on a card already waits for this pin: the pin writer spends it.
  if (hasModelPinGrant(key)) {
    return { go: true, warning, granted: "card" };
  }
  if (choice.outcome === "told") {
    if (params.toldGrantMs > 0) {
      grantModelPin(key, Date.now() + params.toldGrantMs);
    }
    return { go: true, warning, granted: "told", ...(choice.toldBy ? { toldBy: choice.toldBy } : {}) };
  }
  const caller = callerOf(params.sessionKey);
  const asked = await askForAccess({
    requesterId: caller.agentId,
    change: {
      kind: "model-pin",
      provider: params.model.provider,
      model: params.model.id,
      label: params.model.name ?? params.model.id,
      ...(accountKindServed(params.model.provider) ? { accountKind: accountKindServed(params.model.provider) } : {}),
    },
    reason: params.reason,
    sessionKey: params.sessionKey,
    operatorDeviceTurn: params.operatorDeviceTurn ?? { sessionKey: params.sessionKey, agentId: caller.agentId },
  });
  if (!asked.ok) {
    return { answer: { ...err("ask_pin_refused", asked.message), warning } };
  }
  const notCounted = instructionNotCountedNote(params.instruction ? choice.notTold : undefined);
  return {
    answer: ok({
      asked: true,
      pending: true,
      model: params.ref,
      requestId: asked.requestId,
      question: asked.question,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
      warning,
      note: [asked.message, notCounted].filter(Boolean).join(" "),
    }),
  };
}

/**
 * `ask_pin`: ask the operator, on a card, to let an agent pin a model the
 * operator keeps out of automatic use (the Not routable list on Agent Models),
 * for itself or for something it starts. Decision 3 of the routable model lists
 * plan: a pin lasts, so it is the operator's to allow. The yes is one pin,
 * within half an hour (agents/model-pin-approval.ts). With `kind` (not chat),
 * it asks for one call of that kind instead (models-ask-once.ts, the one-call
 * gate of agents/one-call-model.ts).
 */
async function executeAskPin(
  sessionKey: string,
  params: Record<string, unknown>,
  operatorDeviceTurn: OperatorDeviceTurn | undefined,
) {
  const requested = typeof params.model === "string" ? params.model.trim() : "";
  if (!requested) {
    return err("model_required", "ask_pin needs model: the provider/model-id you want to pin.");
  }
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  if (!reason) {
    return err("reason_required", "Pass reason: one sentence the operator reads on the card. Nothing was asked.");
  }
  // One call of another kind that names a model used only when picked (agents/one-call-model.ts): its own card.
  const kindRaw = typeof params.kind === "string" ? params.kind.trim() : "";
  if (kindRaw && kindRaw !== "chat") {
    if (!isListedKind(kindRaw) || !ASK_ONCE_KINDS.includes(kindRaw)) {
      return err("invalid_kind", `ask_pin takes kind, one of chat, ${ASK_ONCE_KINDS.join(", ")} (chat when left out).`);
    }
    return executeAskOnce({
      kind: kindRaw,
      requested,
      reason,
      ...(typeof params.instruction === "string" ? { instruction: params.instruction } : {}),
      sessionKey,
      agentId: callerOf(sessionKey).agentId,
      operatorDeviceTurn,
    });
  }
  const catalog = await withLoopbackGateway(async (client) => {
    const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
    return Array.isArray(list?.models) ? list.models : [];
  });
  const resolved = resolveCatalogModel(catalog, requested);
  if ("error" in resolved) {
    return resolved.error;
  }
  const gated = await gatePinOutsideRouting({
    sessionKey,
    model: resolved.model,
    ref: resolved.ref,
    instruction: typeof params.instruction === "string" ? params.instruction : undefined,
    reason,
    toldGrantMs: 0,
    operatorDeviceTurn,
  });
  if ("answer" in gated) {
    return gated.answer;
  }
  if (gated.granted === "card") {
    return ok({
      asked: false,
      model: resolved.ref,
      warning: gated.warning,
      note: `The operator's yes to one pin of ${resolved.ref} is waiting: pin it now, with models(action=switch) or the call that starts the work on it.`,
    });
  }
  if (gated.granted === "told") {
    // The operator's recorded words name it: no card. The pin is made by switch, which reads them again.
    return ok({
      asked: false,
      model: resolved.ref,
      warning: gated.warning,
      note: `No card is needed: ${gated.toldBy ?? "the operator's recorded words"} names ${resolved.ref}. Pin it with models(action=switch) in this turn.`,
    });
  }
  return ok({
    asked: false,
    model: resolved.ref,
    note: `A pin of ${resolved.ref} needs no approval now: use models(action=switch) or name it where you start the work.`,
  });
}

/**
 * `allow`: a model's "always" switch for one kind (canon/model-routability.ts), so Player One uses it by itself
 * there although it is outside routing. An agent's choice outside routing, so it goes through the one gate
 * (agents/agent-model-choice.ts): refused while the operator has not let agents ask; written at once when the
 * operator's recorded instruction names the model; else asked on the `model-allow` card, whose yes writes the
 * switch. The answer carries the billing warning.
 */
async function executeAllow(
  sessionKey: string,
  params: Record<string, unknown>,
  operatorDeviceTurn: OperatorDeviceTurn | undefined,
) {
  const requested = typeof params.model === "string" ? params.model.trim() : "";
  if (!requested) {
    return err("model_required", "allow needs model: provider/model-id, as models(action=list) lists it for the kind.");
  }
  const kindRaw = typeof params.kind === "string" && params.kind.trim() ? params.kind.trim() : "chat";
  if (!isRoutingKind(kindRaw)) {
    return err("invalid_kind", `allow takes kind, one of ${ROUTING_KINDS.join(", ")} (chat when left out).`);
  }
  const kind: RoutingKind = kindRaw;
  const kindWords = ROUTING_KIND_LABELS[kind];
  const found = await withLoopbackGateway(async (client) => {
    if (kind === "chat") {
      const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
      const resolved = resolveCatalogModel(Array.isArray(list?.models) ? list.models : [], requested);
      if ("error" in resolved) {
        return resolved;
      }
      const routable = readChatRowJudge()({ provider: resolved.model.provider, model: resolved.model.id }).routable;
      return {
        rowKey: resolved.ref,
        provider: resolved.model.provider,
        model: resolved.model.id,
        label: resolved.model.name ?? resolved.model.id,
        routable,
      };
    }
    const lists = kindListsOf(await client.request<ModelPurposesPayload>("models.purposes", {}), kind);
    const wanted = requested.toLowerCase();
    // A row turned off for the kind is in neither list: turning it back on is the operator's, on the kind's page.
    const turnedOff = lists?.off.find((row) => row.key.toLowerCase() === wanted);
    if (turnedOff) {
      return { error: err("turned_off", turnedOffRefusal(kind, turnedOff.key)) };
    }
    const outside = lists?.notRoutable.find((row) => row.key.toLowerCase() === wanted);
    const inside = lists?.routable.find((row) => row.key.toLowerCase() === wanted);
    const row = outside ?? inside;
    if (!row) {
      return { error: err("unknown_model", `${requested} is not a row of the ${kindWords} list.`) };
    }
    return { rowKey: row.key, provider: row.provider, model: row.id, label: row.name, routable: !outside };
  });
  if ("error" in found) {
    return found.error;
  }
  if (found.routable) {
    return ok({
      allowed: false,
      kind,
      model: found.rowKey,
      note: `${found.rowKey} is already used automatically for ${kindWords}.`,
    });
  }
  const instruction = typeof params.instruction === "string" ? params.instruction : undefined;
  const choice = await resolveAgentModelChoice({
    provider: found.provider,
    ...(found.model ? { model: found.model } : {}),
    names: [found.label],
    routable: false,
    caller: { runId: operatorDeviceTurn?.runId ?? undefined, sessionKey },
    instruction,
  });
  if (choice.outcome === "refused") {
    return err("outside_routing_off", outsideRoutingSwitchOffRefusal(found.rowKey));
  }
  const warning = outsideRoutingWarning({
    subject: found.rowKey,
    agentsMayAsk: choice.agentsMayAsk,
    ...(choice.toldBy ? { toldBy: choice.toldBy } : {}),
  });
  if (choice.outcome === "told") {
    setModelSwitch(kind, found.rowKey, "always");
    return ok({
      allowed: true,
      kind,
      model: found.rowKey,
      warning,
      note: `${found.rowKey} is now used automatically for ${kindWords}, as the operator's instruction says.`,
    });
  }
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  if (!reason) {
    return err("reason_required", "Pass reason: one sentence the operator reads on the card. Nothing was asked.");
  }
  const caller = callerOf(sessionKey);
  const asked = await askForAccess({
    requesterId: caller.agentId,
    change: {
      kind: "model-allow",
      routingKind: kind,
      provider: found.provider,
      rowKey: found.rowKey,
      label: found.label,
      ...(accountKindServed(found.provider) ? { accountKind: accountKindServed(found.provider) } : {}),
    },
    reason,
    sessionKey,
    operatorDeviceTurn: operatorDeviceTurn ?? { sessionKey, agentId: caller.agentId },
  });
  if (!asked.ok) {
    return { ...err("ask_refused", asked.message), warning };
  }
  return ok({
    allowed: false,
    asked: true,
    pending: true,
    kind,
    model: found.rowKey,
    requestId: asked.requestId,
    question: asked.question,
    ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    warning,
    note: [asked.message, instructionNotCountedNote(instruction ? choice.notTold : undefined)]
      .filter(Boolean)
      .join(" "),
  });
}

/**
 * `block`: a model's "never" switch for one kind (canon/model-routability.ts), the operator's "not this one model":
 * only when picked from then on, still serving when chosen on purpose. Moving down never bills, so the runtime takes
 * it from an agent; this tool keeps it, like every instance-wide write, to the main agent. Allowing a model, or
 * lifting a block, is the operator's alone, on the kind's page: the runtime refuses it from an agent, so this tool
 * has no action for it. The row is named as its kind's list names it, so a typo blocks nothing silently.
 */
async function executeBlock(params: Record<string, unknown>) {
  const requested = typeof params.model === "string" ? params.model.trim() : "";
  if (!requested) {
    return err("model_required", "block needs model: provider/model-id, as models(action=list) lists it for the kind.");
  }
  const kindRaw = typeof params.kind === "string" && params.kind.trim() ? params.kind.trim() : "chat";
  if (!isRoutingKind(kindRaw)) {
    return err("invalid_kind", `block takes kind, one of ${ROUTING_KINDS.join(", ")} (chat when left out).`);
  }
  const kind: RoutingKind = kindRaw;
  const kindWords = ROUTING_KIND_LABELS[kind];
  const outcome = await withLoopbackGateway(async (client) => {
    let key: string;
    if (kind === "chat") {
      const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
      const resolved = resolveCatalogModel(Array.isArray(list?.models) ? list.models : [], requested);
      if ("error" in resolved) {
        return resolved;
      }
      key = resolved.ref;
    } else {
      const lists = kindListsOf(await client.request<ModelPurposesPayload>("models.purposes", {}), kind);
      if (!lists) {
        return { error: err("invalid_kind", `${kindWords} has no list of models to block yet.`) };
      }
      const wanted = requested.toLowerCase();
      // Turned off is more than a block: it serves nothing for the kind, named or not. Nothing to write.
      const turnedOff = lists.off.find((candidate) => candidate.key.toLowerCase() === wanted);
      if (turnedOff) {
        return { error: err("turned_off", turnedOffRefusal(kind, turnedOff.key)) };
      }
      const rows = [...lists.routable, ...lists.notRoutable];
      const row = rows.find((candidate) => candidate.key.toLowerCase() === wanted);
      if (!row) {
        return {
          error: err(
            "unknown_model",
            `${requested} is not a row of the ${kindWords} list. Its rows: ${rows.map((candidate) => candidate.key).join(", ") || "none"}.`,
          ),
        };
      }
      key = row.key;
    }
    try {
      const written = await client.request<{ changed?: boolean }>("routing.model.setSwitch", {
        kind,
        modelKey: key,
        switch: "never",
      });
      return { key, changed: written?.changed !== false };
    } catch (error) {
      // The runtime's own words.
      return {
        error: err("models_failed", `${error instanceof Error ? error.message : String(error)} Nothing was changed.`),
      };
    }
  });
  if ("error" in outcome) {
    return outcome.error;
  }
  return ok({
    blocked: true,
    kind,
    model: outcome.key,
    changed: outcome.changed,
    note: `${outcome.changed ? `${outcome.key} is now blocked for ${kindWords}` : `${outcome.key} was already blocked for ${kindWords}`}: Arc no longer picks it by itself or fails over to it there, and it still serves when chosen on purpose: the operator's own pick, and an agent's pin or one call only once the operator says yes. Lifting the block is the operator's, on the kind's page.`,
  });
}

async function executeRoutingAvailability(params: Record<string, unknown>, ignored: boolean) {
  const requested = typeof params.model === "string" ? params.model.trim() : "";
  if (!requested) {
    return err("model_required", `${ignored ? "ignore" : "unignore"} needs model.`);
  }

  return withLoopbackGateway(async (client) => {
    const [list, routing] = await Promise.all([
      client.request<{ models?: CatalogModel[] }>("models.list", {}),
      client.request<{ unavailable?: RoutingUnavailableModel[] }>("routing.get", {}),
    ]);
    const catalog = Array.isArray(list?.models) ? list.models : [];
    const unavailable = Array.isArray(routing?.unavailable) ? routing.unavailable : [];
    const resolved = resolveCatalogModel(catalog, requested);
    let modelRef: string;
    let inCatalogue = true;
    if ("error" in resolved) {
      if (ignored) {
        return resolved.error;
      }
      const unavailableMatch = resolveUnavailableModel(unavailable, requested);
      if ("error" in unavailableMatch) {
        return unavailableMatch.error;
      }
      modelRef = unavailableMatch.ref;
      inCatalogue = false;
    } else {
      modelRef = resolved.ref;
    }

    const result = await client.request<{ changed?: boolean }>("routing.model.setIgnored", {
      modelKey: modelRef,
      ignored,
    });
    const changed = result?.changed === true;
    return ok({
      model: modelRef,
      ignored,
      changed,
      automaticRouting: ignored
        ? automaticRoutingStatus("operator_ignored")
        : inCatalogue
          ? automaticRoutingStatus()
          : automaticRoutingStatus("not_in_catalog"),
      note: ignored
        ? changed
          ? `Automatic routing now skips ${modelRef}. It remains available for explicit manual selection.`
          : `${modelRef} was already ignored by the operator.`
        : changed
          ? inCatalogue
            ? `${modelRef} is eligible for automatic routing again.`
            : `The routing ignore for ${modelRef} was cleared, but the model is not in the live catalogue.`
          : `${modelRef} was already eligible for automatic routing.`,
    });
  });
}

function readEffortOverrides(snapshot: ConfigSnapshot, catalog: CatalogModel[]) {
  const byRef = new Map(catalog.map((model) => [catalogRef(model).toLowerCase(), model]));
  const configured = snapshot.config?.agents?.defaults?.models ?? {};
  return Object.entries(configured)
    .flatMap(([ref, value]) => {
      const thinkingLevel = value?.params?.thinking;
      if (typeof thinkingLevel !== "string" || !thinkingLevel) {
        return [];
      }
      const model = byRef.get(ref.toLowerCase());
      return [
        {
          model: ref,
          thinkingLevel,
          ...(model
            ? {
                name: model.name ?? model.id,
                provider: model.provider,
                recommended: model.recommended === true,
                catalogueDefault: model.effort?.default ?? null,
                supportedLevels: model.effort?.levels ?? [],
              }
            : { catalogueStatus: "not_found" }),
        },
      ];
    })
    .toSorted((a, b) => a.model.localeCompare(b.model));
}

function resolveConfiguredOverrideRef(
  snapshot: ConfigSnapshot,
  requested: string,
): { ref: string } | { error: ReturnType<typeof err> } {
  const needle = requested.trim().toLowerCase();
  const configured = Object.entries(snapshot.config?.agents?.defaults?.models ?? {})
    .filter(([, value]) => typeof value?.params?.thinking === "string")
    .map(([ref]) => ref);
  const matches = configured.filter((ref) => {
    const normalised = ref.toLowerCase();
    const id = normalised.includes("/") ? normalised.slice(normalised.indexOf("/") + 1) : normalised;
    return needle.includes("/") ? normalised === needle : id === needle;
  });
  if (matches.length === 0) {
    return {
      error: err(
        "unknown_model",
        `Model '${requested}' is neither in the live catalogue nor an existing effort override.`,
      ),
    };
  }
  if (matches.length > 1) {
    return {
      error: err(
        "ambiguous_model",
        `Model id '${requested}' has more than one configured override. Pass the full provider/model reference.`,
      ),
    };
  }
  return { ref: matches[0] };
}

async function executeEffortDefaults() {
  const { snapshot, catalog } = await withLoopbackGateway(async (client) => {
    const [config, list] = await Promise.all([
      client.request<ConfigSnapshot>("config.get", {}),
      client.request<{ models?: CatalogModel[] }>("models.list", {}),
    ]);
    return {
      snapshot: config,
      catalog: Array.isArray(list?.models) ? list.models : [],
    };
  });

  const rawGlobal = snapshot.config?.agents?.defaults?.thinkingDefault;
  return ok({
    globalDefault: typeof rawGlobal === "string" && rawGlobal ? rawGlobal : null,
    perModel: readEffortOverrides(snapshot, catalog),
    precedence: EFFORT_PRECEDENCE,
  });
}

/** The ruled order of a turn's thinking level (canon/thinking-precedence.ts), in the words the agent reads. */
const EFFORT_PRECEDENCE =
  "A chat/session's own level wins, then the level on the routing chain entry that names the model (`provider/model[level]`), then the per-agent default, the per-model default, the global default, and finally the catalogue default; the model's own list clamps last.";

/** What one requested model accepts: the catalogue row when it is live, the curated surface otherwise. */
export function describeModelLevels(catalog: CatalogModel[], requested: string) {
  const resolved = resolveCatalogModel(catalog, requested);
  if (!("error" in resolved)) {
    const { model, ref } = resolved;
    return {
      model: ref,
      name: model.name ?? model.id,
      levels: model.effort?.levels ?? [],
      catalogueDefault: model.effort?.default ?? null,
      native: model.effort?.native ?? null,
      configuredDefault: model.configuredEffort ?? null,
      ...(model.effort?.adaptive ? { adaptive: true } : {}),
      ...(model.effort?.binary ? { binary: true } : {}),
      ...(model.effort?.note ? { note: model.effort.note } : {}),
    };
  }
  const slash = requested.indexOf("/");
  if (slash <= 0) {
    return { model: requested, error: resolved.error.message };
  }
  // Not in the live catalogue: answer from the same surface the runtime clamps
  // with (the curated spec when the catalogue knows the model, the generic
  // list otherwise), so the levels named here are the levels that will run.
  const provider = requested.slice(0, slash);
  const model = requested.slice(slash + 1);
  const spec = resolveEffectiveEffortSpec({ provider, modelId: model });
  return {
    model: requested,
    catalogueStatus: "not_live",
    levels: spec ? spec.levels : listThinkingLevels(provider, model),
    catalogueDefault: spec ? spec.default : resolveThinkingDefaultForModel({ provider, model }),
    native: spec?.native ?? null,
    configuredDefault: null,
    ...(spec?.adaptive ? { adaptive: true } : {}),
    ...(spec?.binary ? { binary: true } : {}),
    ...(spec?.note ? { note: spec.note } : {}),
  };
}

const LEVELS_MAX_MODELS = 20;

async function executeLevels(params: Record<string, unknown>) {
  const requested = [
    ...(typeof params.model === "string" ? [params.model] : []),
    ...(Array.isArray(params.models) ? params.models.map((m) => String(m ?? "")) : []),
  ]
    .map((m) => m.trim())
    .filter(Boolean);
  if (requested.length === 0) {
    return err("model_required", "Pass model (one) or models (several) to read the levels they accept.");
  }
  if (requested.length > LEVELS_MAX_MODELS) {
    return err("too_many_models", `Pass at most ${LEVELS_MAX_MODELS} models per call.`);
  }
  const catalog = await withLoopbackGateway(async (client) => {
    const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
    return Array.isArray(list?.models) ? list.models : [];
  });
  return ok({
    models: requested.map((ref) => describeModelLevels(catalog, ref)),
    precedence: EFFORT_PRECEDENCE,
    note: "`levels` is the complete list a model accepts; a level outside it is clamped to the nearest one. `off` appears only where reasoning can genuinely be switched off.",
  });
}

async function executeSetEffortDefault(params: Record<string, unknown>) {
  const requestedLevel = typeof params.thinkingLevel === "string" ? params.thinkingLevel.trim().toLowerCase() : "";
  if (!requestedLevel) {
    return err("thinking_level_required", "Pass thinkingLevel. Use 'default' to clear the relevant effort default.");
  }
  if (!isThinkingLevel(requestedLevel)) {
    return err(
      "invalid_thinking_level",
      `Unknown thinkingLevel '${requestedLevel}'. Valid values: ${THINKING_LEVELS.join(", ")}.`,
    );
  }

  const requestedModel = typeof params.model === "string" ? params.model.trim() : "";
  const clear = requestedLevel === "default";

  return withLoopbackGateway(async (client) => {
    let modelRef: string | null = null;
    let catalogModel: CatalogModel | null = null;
    let snapshot: ConfigSnapshot | null = null;
    if (requestedModel) {
      const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
      const catalog = Array.isArray(list?.models) ? list.models : [];
      const resolved = resolveCatalogModel(catalog, requestedModel);
      if ("error" in resolved) {
        if (!clear || resolved.error.error !== "unknown_model") {
          return resolved.error;
        }
        snapshot = await client.request<ConfigSnapshot>("config.get", {});
        const configured = resolveConfiguredOverrideRef(snapshot, requestedModel);
        if ("error" in configured) {
          return configured.error;
        }
        modelRef = configured.ref;
      } else {
        modelRef = resolved.ref;
        catalogModel = resolved.model;
      }

      if (!clear && catalogModel) {
        const supported = catalogModel.effort?.levels ?? [];
        if (!supported.includes(requestedLevel)) {
          return err(
            "unsupported_thinking_level",
            supported.length > 0
              ? `${modelRef} does not support '${requestedLevel}'. Supported levels: ${supported.join(", ")}.`
              : `${modelRef} does not expose an adjustable effort level in the live catalogue.`,
          );
        }
      }
    }

    snapshot ??= await client.request<ConfigSnapshot>("config.get", {});
    const patch = modelRef
      ? {
          agents: {
            defaults: {
              models: { [modelRef]: { params: { thinking: clear ? null : requestedLevel } } },
            },
          },
        }
      : { agents: { defaults: { thinkingDefault: clear ? null : requestedLevel } } };
    await client.request("config.patch", {
      raw: JSON.stringify(patch),
      acknowledged_skills_loaded: true,
      ...(snapshot.hash ? { baseHash: snapshot.hash } : {}),
    });

    return ok({
      scope: modelRef ? "model" : "global",
      model: modelRef,
      thinkingLevel: clear ? null : requestedLevel,
      catalogueDefault: catalogModel?.effort?.default ?? null,
      note: modelRef
        ? clear
          ? `The instance-wide override for ${modelRef} was cleared.`
          : `${modelRef} now defaults to '${requestedLevel}' unless a chat/session override is set.`
        : clear
          ? "The instance-wide global effort default was cleared; models without overrides fall through to agent-specific or catalogue defaults."
          : `The instance-wide global effort default is now '${requestedLevel}'; per-model and chat/session overrides still win.`,
    });
  });
}

/**
 * `set`: one of the instance's model defaults. The main agent writes it as the
 * admin page does; any other agent asks the operator, on a card in its chat,
 * and never writes. Either way the model is resolved first, so what is written
 * or asked for is what the catalogue names now.
 */
async function executeSet(
  sessionKey: string,
  params: Record<string, unknown>,
  operatorDeviceTurn: OperatorDeviceTurn | undefined,
) {
  const resolved = await resolveModelDefault({ setting: params.setting, model: params.model, effort: params.effort });
  if (!resolved.ok) {
    return err("set_refused", `${resolved.reason}. Nothing was changed.`);
  }
  const { change, replaced, note } = resolved.resolved;
  const subject = change.effort ? `${change.label} at ${change.effort}` : change.label;
  const target = MODEL_DEFAULT_SETTING_PHRASES[change.setting];
  const ref =
    change.setting === "web-search" && change.model === change.provider
      ? change.provider
      : `${change.provider}/${change.model}`;
  const replacedNote = replaced
    ? `The catalogue has replaced ${replaced} with ${change.model}, so that is the one named here.`
    : undefined;
  const summary = {
    setting: change.setting,
    model: ref,
    label: change.label,
    ...(change.effort ? { effort: change.effort } : {}),
    ...accountField(change.accountKind),
  };
  const caller = callerOf(sessionKey);
  // The cheap and fast picks are what background jobs take by themselves. A row
  // used only when picked (its model blocked, or its account kept out of chat, as
  // models.list answers it) is the operator's to allow there, even for the main agent.
  const keptOutPick =
    (change.setting === "cheap" || change.setting === "fast") && resolved.resolved.keptOutBy !== undefined;
  // Making a row that bills per use the first of a kind, ahead of the kind's rows in the operator's plan, changes what
  // bills first: a surprise bill, so the operator approves it on the card, even for the main agent, and the approval
  // writes the order. A plan row made first stays free.
  const billsAhead = resolved.resolved.putsAhead !== undefined;
  const billsAheadWarning = billsAhead
    ? `${ref} bills per use, and making it ${target} puts it ahead of the rows in the operator's plan, which changes what bills first.`
    : undefined;

  if (caller.isMain && !keptOutPick && !billsAhead) {
    await applyResolvedModelDefault(resolved.resolved);
    return ok({
      applied: true,
      ...summary,
      note: [`${subject} is now ${target}.`, replacedNote, note].filter(Boolean).join(" "),
    });
  }

  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  if (!reason) {
    return err(
      "reason_required",
      keptOutPick
        ? `${ref} is used only when picked (${resolved.resolved.keptOutBy === "blocked" ? "the operator blocked it" : "its account is kept out of chat"}), so making it a background pick needs their yes. Pass reason: one sentence they read on the card. Nothing was asked.`
        : billsAhead
          ? `${billsAheadWarning} That is the operator's yes to give, even for the main agent. Pass reason: one sentence they read on the card. Nothing was asked.`
          : "Only the main agent sets an instance default itself. To ask the operator, pass reason: one sentence they read on the card. Nothing was asked.",
    );
  }
  const asked = await askForAccess({
    requesterId: caller.agentId,
    change,
    reason,
    sessionKey,
    operatorDeviceTurn: operatorDeviceTurn ?? { sessionKey, agentId: caller.agentId },
  });
  if (!asked.ok) {
    return err("set_refused", asked.message);
  }
  return ok({
    applied: false,
    pending: true,
    ...summary,
    requestId: asked.requestId,
    question: asked.question,
    ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    note: [asked.message, replacedNote, billsAheadWarning].filter(Boolean).join(" "),
  });
}

/** What `routing.test` answers, as far as a pick reads it. */
interface RouteSimulation {
  route?: {
    primary?: { provider: string; model: string };
    fallbacks?: string[];
    source?: string;
    matchedRuleId?: string;
    /** A pick by need: its account, where its model came from, and why it fell back when it did. */
    needPick?: { account: { provider: string; profileId?: string }; source: string; fellBack?: string };
    /** A job by need that must not run, and the sentence it fails with. */
    refused?: { message: string };
  };
  effort?: { model: string; level?: string; source?: string }[];
}

/**
 * The kind of the account a chain entry runs on: the pinned account's own for
 * `provider/model@profile` (an API key reads "API" even beside a sign-in of the
 * same provider), else, or when no such account is stored, the provider's.
 */
function entryAccountKind(provider: string, ref: string) {
  const { profile } = splitTrailingAuthProfile(ref);
  return (profile ? accountKindOfProfile(provider, profile) : undefined) ?? accountKindServed(provider);
}

/** Why one model is in a need's chain, in a line. */
function pickReason(params: {
  need: RankedModelNeed;
  ref: string;
  provider: string;
  grades: ProjectedGrades | undefined;
  operatorPick: string | undefined;
}): string {
  if (params.operatorPick && params.operatorPick.toLowerCase() === params.ref.toLowerCase()) {
    return `the operator's own pick for ${params.need} (agents.defaults.modelPicks.${params.need})`;
  }
  // A pick is made on the provider group: the model on this provider.
  const g = params.grades?.provider ?? undefined;
  const billing = isSubscriptionServed(params.provider)
    ? "on a plan here, so it costs nothing per token"
    : `billed per token, cost ${g?.cost ?? "unknown"}`;
  return g ? `${billing}; speed ${g.speed}, power ${g.power}` : billing;
}

/**
 * `pick`: what a job with a need gets on this instance. The router's own
 * answer, through the same simulation the routing tool runs (`routing.test`
 * with the need in its context), so it is never a second ranking: each entry
 * with its effort and a line saying why it is there.
 */
/**
 * Recommend a model and effort for a piece of work (agents/auto-model/
 * recommend.ts): the decision model's answer, or, with none connected, the
 * eligible models for the agent to choose from itself. Loaded on use, so the
 * decision service and the routing store stay out of the tool's import graph.
 */
async function executeRecommend(sessionKey: string, params: Record<string, unknown>) {
  const work = typeof params.work === "string" ? params.work.trim() : "";
  if (!work) {
    return err("work_required", "recommend needs work: what the model is for, in a sentence or the brief itself.");
  }
  const [{ recommendModel }, { autoModelInputs }, { judge }, { MODEL_RECOMMEND_ROUTING_SCOPE }] = await Promise.all([
    import("../auto-model/recommend.js"),
    import("../auto-model/run.js"),
    import("../../judge/service.js"),
    import("../routing/needs.js"),
  ]);
  const cfg = loadConfig();
  const { sessionAgentId } = resolveSessionAgentIds({ config: cfg, sessionKey: sessionKey || undefined });
  // The agent's own directory holds the accounts the decision service reads:
  // without it a connected decision model is not found and the chat fallback
  // answers instead (mai, 2026-11-09).
  const agentDir = resolveAgentDir(cfg, sessionAgentId);
  const result = await recommendModel(
    {
      cfg,
      agentDir,
      work,
      chatFallback: {
        context: { agentId: sessionAgentId, ...(sessionKey ? { sessionKey } : {}), config: cfg, agentDir },
        job: { scope: MODEL_RECOMMEND_ROUTING_SCOPE, label: "model recommendations" },
      },
    },
    { judge, inputs: (config) => autoModelInputs({ cfg: config }) },
  );
  return result.status === "error" ? result : ok(result);
}

async function executePick(params: Record<string, unknown>) {
  const need = typeof params.need === "string" ? params.need.trim().toLowerCase() : "";
  if (need !== "cheap" && need !== "fast" && need !== "default") {
    return err("need_required", "pick needs need: 'cheap', 'fast' or 'default'.");
  }
  // A pick by need stays on the account its chat uses: the one named here,
  // else the instance's default route's (agents/model-picks.ts).
  const accountProvider = typeof params.provider === "string" ? params.provider.trim() : "";
  const context =
    need === "default"
      ? {}
      : { need, attended: true, ...(accountProvider ? { account: { provider: accountProvider } } : {}) };
  const { simulation, catalog } = await withLoopbackGateway(async (client) => {
    const [test, list] = await Promise.all([
      client.request<RouteSimulation>("routing.test", { context }),
      client.request<{ models?: CatalogModel[] }>("models.list", {}),
    ]);
    return { simulation: test, catalog: Array.isArray(list?.models) ? list.models : [] };
  });
  const route = simulation?.route;
  const refs = route?.primary
    ? [`${route.primary.provider}/${route.primary.model}`, ...(route.fallbacks ?? [])]
    : (route?.fallbacks ?? []);
  const effortByModel = new Map((simulation?.effort ?? []).map((entry) => [entry.model.toLowerCase(), entry]));
  const operatorPick = need === "default" ? undefined : configuredModelPick(loadConfig(), need);
  const operatorRef = operatorPick ? splitTrailingThinkingLevel(operatorPick).ref : undefined;
  const picks = refs.map((ref) => {
    const slash = ref.indexOf("/");
    const provider = slash > 0 ? ref.slice(0, slash) : ref;
    const id = slash > 0 ? ref.slice(slash + 1) : ref;
    const row = catalog.find((m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id === id);
    const grades = rowGrades({ provider, id });
    const shown = gradesField(grades);
    const effort = effortByModel.get(ref.toLowerCase());
    return {
      model: ref,
      name: row?.name ?? id,
      effort: effort?.level ?? null,
      ...(shown ? { grades: shown } : {}),
      subscription: isSubscriptionServed(provider),
      ...accountField(entryAccountKind(provider, ref)),
      ...(need === "default" || route?.source !== "need"
        ? {}
        : { why: pickReason({ need, ref, provider, grades, operatorPick: operatorRef }) }),
    };
  });

  const notes: string[] = [];
  if (route?.refused) {
    notes.push(route.refused.message);
  } else if (!route?.primary) {
    notes.push("No connected provider can serve a job here, so nothing is picked. Connect a provider first.");
  } else if (need !== "default" && route.needPick?.source === "session-model") {
    notes.push(
      `${route.needPick.fellBack ?? "The account has no model for the need"}, so the job runs on its chat's own model on the same account.`,
    );
  } else if (need !== "default" && route.source !== "need") {
    notes.push(
      route.source === "rule"
        ? `Operator rule "${route.matchedRuleId ?? "?"}" matches and decides before the need is considered, so this is its chain.`
        : `Nothing connected can serve the ${need} need (a graded model with power at least ${NEED_POWER_FLOOR[need]}${NEED_SPEED_FLOOR[need] ? ` and speed at least ${NEED_SPEED_FLOOR[need]}` : ""}, on a provider whose terms allow unattended work), so a job asking for it gets the ordinary route shown here.`,
    );
  }
  if (need !== "default") {
    notes.push(
      "The first model is used; the rest are its fallbacks, on the same account: a pick by need never moves a job to another provider or account on its own. Each runs at the effort shown, its quickest setting, which is where its speed grade is measured; power is graded at the model's default effort. The operator can choose the model for a need with agents.defaults.modelPicks, which may name another account, or with a routing rule.",
    );
  }
  return ok({
    need,
    source: route?.source ?? "none",
    ...(route?.matchedRuleId ? { matchedRuleId: route.matchedRuleId } : {}),
    ...(route?.needPick ? { account: route.needPick.account, pickSource: route.needPick.source } : {}),
    ...(route?.needPick?.fellBack ? { fellBack: route.needPick.fellBack } : {}),
    ...(route?.refused ? { refused: route.refused.message } : {}),
    picks,
    note: notes.join(" "),
  });
}

async function executeList(sessionKey: string, params: Record<string, unknown>) {
  const kind = params.kind === undefined || params.kind === "" ? "chat" : params.kind;
  if (!isModelListKind(kind)) {
    const named = typeof kind === "string" ? kind : JSON.stringify(kind);
    return err("invalid_kind", `Unknown kind '${named}'. Valid kinds: ${MODEL_LIST_KINDS.join(", ")}.`);
  }
  if (kind !== "chat") {
    return await executeListKind({
      kind,
      ...(typeof params.provider === "string" ? { provider: params.provider } : {}),
      ...(typeof params.search === "string" ? { search: params.search } : {}),
      ...(typeof params.gender === "string" ? { gender: params.gender } : {}),
      ...(typeof params.accent === "string" ? { accent: params.accent } : {}),
      format: params.format === "full" ? "full" : "compact",
      gradeBounds: readGradeBounds(params),
      ...(params.sortBy !== undefined ? { sortBy: params.sortBy } : {}),
    });
  }
  if (params.gender !== undefined || params.accent !== undefined) {
    return err("invalid_filter", "gender and accent filter voices: pass kind=speech, narration or realtime-voice.");
  }
  const providerFilter = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
  const needle = typeof params.search === "string" ? params.search.trim().toLowerCase() : "";
  const capabilityFilters = toFilterList(params.capabilities);
  const gradeBounds = readGradeBounds(params);
  const gradeFiltered = hasGradeBounds(gradeBounds);
  if (params.sortBy !== undefined && !isGradeSortKey(params.sortBy)) {
    return err("invalid_filter", `sortBy takes one of ${GRADE_SORT_KEYS.join(", ")}.`);
  }
  const sortBy = isGradeSortKey(params.sortBy) ? params.sortBy : undefined;
  const format = params.format === "full" ? "full" : "compact";
  const requestedPage = readPositiveInt(params.page) ?? 1;
  const pageSize = Math.min(
    readPositiveInt(params.pageSize) ?? (format === "full" ? FULL_PAGE_SIZE : COMPACT_PAGE_SIZE),
    MAX_PAGE_SIZE,
  );

  const [catalog, usage, resolvedEffort, unavailable] = await Promise.all([
    fetchCatalog(),
    sessionKey ? getSessionContextUsage(sessionKey) : Promise.resolve(null),
    sessionKey ? getResolvedSessionEffort(sessionKey) : Promise.resolve(null),
    readRoutingUnavailableModels(),
  ]);
  const unavailableByModel = indexRoutingUnavailable(unavailable);
  const connected = connectedProviderIds();
  // Unfiltered list: CONNECTED providers only. pi ships a baked-in catalogue
  // of ~40 providers / 1,000+ models the instance has no credentials for;
  // listing it blew a ~400K-char tool result (~100K tokens) into the context
  // for one "what models are available?" question. The catalogue stays
  // reachable explicitly: any provider/search/capabilities/grade filter
  // lists matching models regardless of connection state.
  const hasFilters = !!providerFilter || !!needle || capabilityFilters.length > 0 || gradeFiltered;

  // Filter first (catalogue order -- the curated ordering is deliberate),
  // page across the flat list, then group the page by provider.
  const matched: { model: CatalogModel; pid: string }[] = [];
  let catalogueOnlyProviders = 0;
  let catalogueOnlyModels = 0;
  const countedCatalogueProviders = new Set<string>();
  for (const m of catalog) {
    const pid = m.provider.toLowerCase();
    if (providerFilter && pid !== providerFilter) {
      continue;
    }
    const display = resolveProviderDisplay(m.provider);
    if (needle && !matchesSearch(m, display.name, needle)) {
      continue;
    }
    if (capabilityFilters.length > 0 && !capabilityFilters.every((k) => matchesCapability(m, pid, k))) {
      continue;
    }
    if (gradeFiltered && !matchesGradeBounds(rowGrades(m), gradeBounds)) {
      continue;
    }
    if (!hasFilters && !connected.has(pid)) {
      catalogueOnlyModels += 1;
      if (!countedCatalogueProviders.has(pid)) {
        countedCatalogueProviders.add(pid);
        catalogueOnlyProviders += 1;
      }
      continue;
    }
    matched.push({ model: m, pid });
  }

  // Sorted by a grade, best first, before paging, so the first page holds the
  // best rows whatever their provider; ties keep catalogue order.
  if (sortBy) {
    matched.sort((a, b) => compareGrades(sortBy, rowGrades(a.model), rowGrades(b.model)));
  }
  const totalModels = matched.length;
  const totalPages = Math.max(1, Math.ceil(totalModels / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const pageRows = matched.slice((page - 1) * pageSize, page * pageSize);

  const groups = new Map<
    string,
    {
      provider: string;
      name: string;
      vendor: string | null;
      connected: boolean;
      subscription: boolean;
      /** The kind of account behind the provider, in the words every surface shows: "API", "Subscription" or "Included". */
      account?: string;
      /** The operator switched this PROVIDER off (#488): every model below is
       *  listed (visible) but none can be picked, pinned or routed. Present
       *  only when true, so "connected" (a credential exists) can never be
       *  read as "usable" -- the two fields disagreeing is exactly what sent
       *  a job agent to escalate on 2026-08-20. */
      switchedOff?: true;
      models: (string | object)[];
    }
  >();
  for (const { model: m, pid } of pageRows) {
    let group = groups.get(pid);
    if (!group) {
      const display = resolveProviderDisplay(m.provider);
      group = {
        provider: m.provider,
        name: display.name,
        vendor: display.vendor ?? null,
        connected: connected.has(pid),
        // Plan-billed (ChatGPT/Claude/X Premium subscription, Ollama Cloud
        // flat plan): using these models costs plan quota, NOT per-token
        // dollars. STRONGLY prefer subscription models in routing.
        subscription: isSubscriptionServed(pid),
        ...accountField(accountKindServed(pid)),
        models: [],
      };
      groups.set(pid, group);
    }
    if (m.availability?.level === "provider" && m.availability.state !== "available") {
      group.switchedOff = true;
    }
    const routingReason = unavailableByModel.get(catalogRef(m).toLowerCase());
    group.models.push(
      format === "full" ? fullModelEntry(m, pid, routingReason) : compactModelRow(m, pid, routingReason),
    );
  }

  const currentModel = usage?.modelOverride ?? usage?.model ?? null;
  const currentProvider =
    (usage?.modelOverride ? (usage?.providerOverride ?? usage?.modelProvider) : usage?.modelProvider) ?? null;
  const currentRoutingReason =
    currentModel && currentProvider
      ? unavailableByModel.get(modelRoutingKey(currentProvider, currentModel).toLowerCase())
      : undefined;

  const notes: string[] = [];
  if (!hasFilters && catalogueOnlyProviders > 0) {
    notes.push(
      `Connected providers only. The catalogue holds ${catalogueOnlyProviders} more provider(s) ` +
        `(${catalogueOnlyModels} models) this instance has no credentials for; pass ` +
        "provider:'<id>' or a search/capabilities filter to inspect them, or use providers_info " +
        "for connection options.",
    );
  }
  if (requestedPage > totalPages) {
    notes.push(`Page ${requestedPage} is past the end; showing the last page (${totalPages}).`);
  }
  if (totalPages > 1) {
    notes.push(
      `Page ${page} of ${totalPages} (${totalModels} models, ${pageSize} per page).` +
        (page < totalPages ? ` Pass page:${page + 1} for the next page.` : ""),
    );
  }
  if (totalModels === 0) {
    const available = [...new Set(catalog.map((m) => m.provider))].toSorted();
    notes.push(
      hasFilters
        ? `No models matched. Providers in the catalogue: ${available.join(", ") || "none"}.`
        : "The model catalogue is empty -- no providers are configured on this instance.",
    );
  }

  return ok({
    current: currentModel
      ? {
          provider: currentProvider,
          ...(currentProvider ? accountField(accountKindServed(currentProvider)) : {}),
          model: currentModel,
          contextPct: usage?.pct ?? null,
          thinkingLevel: resolvedEffort?.thinkingLevel ?? usage?.thinkingLevel ?? null,
          thinkingLevelIsOverride: resolvedEffort?.isOverride ?? (usage?.thinkingLevel ? true : null),
          thinkingLevelSource: resolvedEffort?.source ?? null,
          fastMode: usage?.fastMode ?? null,
          automaticRouting: automaticRoutingStatus(currentRoutingReason),
        }
      : null,
    format,
    providers: [...groups.values()],
    totalModels,
    page: { page, pageSize, totalPages },
    ...(format === "compact" && totalModels > 0 ? { legend: COMPACT_LEGEND } : {}),
    note: notes.length > 0 ? notes.join(" ") : undefined,
  });
}

function effortRefusalFromPatchError(rawThinking: string): { candidate: string; message: string } {
  const named = resolveNamedEffortChoice(rawThinking);
  if (!named.ok) {
    return { candidate: named.refusal.candidate, message: `${named.refusal.message} Nothing was changed.` };
  }
  // A level the resolver reads but this model refuses (rejectUnsupportedThinkingLevel).
  return {
    candidate: rawThinking,
    message: `Effort level "${rawThinking}" is not one this model takes. Check models(action=levels) for what it supports; nothing was changed.`,
  };
}

/**
 * `switch`, through the gate an agent's pin of a model outside routing takes (gatePinOutsideRouting): such a model is
 * switched to only when the operator's recorded instruction names it, or asked for on a card, never while the switch
 * is off. The answer carries the billing warning whenever it lands on one.
 */
async function executeSwitch(
  sessionKey: string,
  params: Record<string, unknown>,
  operatorDeviceTurn?: OperatorDeviceTurn,
) {
  const rawModel = typeof params.model === "string" ? params.model.trim() : "";
  if (!sessionKey || !rawModel || rawModel.toLowerCase() === "default") {
    return await executeSwitchChecked(sessionKey, params);
  }
  let catalog: CatalogModel[];
  try {
    catalog = await withLoopbackGateway(async (client) => {
      const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
      return Array.isArray(list?.models) ? list.models : [];
    });
  } catch {
    // No catalogue to judge by: the switch goes to sessions.patch, which judges an agent's pin by the same rule.
    return await executeSwitchChecked(sessionKey, params);
  }
  const resolved = resolveCatalogModel(catalog, splitTrailingThinkingLevel(rawModel).ref);
  if ("error" in resolved) {
    // The runtime's own refusal of a model it cannot resolve, word for word, below.
    return await executeSwitchChecked(sessionKey, params);
  }
  const gated = await gatePinOutsideRouting({
    sessionKey,
    model: resolved.model,
    ref: resolved.ref,
    instruction: typeof params.instruction === "string" ? params.instruction : undefined,
    reason:
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `switch this chat to ${resolved.model.name ?? resolved.ref}`,
    toldGrantMs: TOLD_PIN_GRANT_TTL_MS,
    operatorDeviceTurn,
  });
  if ("answer" in gated) {
    return { ...gated.answer, switched: null };
  }
  const result = await executeSwitchChecked(sessionKey, params);
  if (gated.granted === "told" && result.status !== "ok") {
    // The pin was not written: the one pin the operator's message opened goes with it, so no other pin spends it.
    redeemModelPinGrant(modelKey(resolved.model.provider, resolved.model.id));
  }
  return gated.warning ? { ...result, warning: gated.warning } : result;
}

async function executeSwitchChecked(sessionKey: string, params: Record<string, unknown>) {
  if (!sessionKey) {
    return err("no_session", "No session key for this tool call, so there is nothing to switch.");
  }
  const rawModel = typeof params.model === "string" ? params.model.trim() : "";
  const rawThinking = typeof params.thinkingLevel === "string" ? params.thinkingLevel.trim() : "";
  if (!rawModel && !rawThinking) {
    return err("change_required", "Pass model and/or thinkingLevel. Use 'default' to clear either override.");
  }
  const resetModelToDefault = rawModel.toLowerCase() === "default";
  const resetThinkingToDefault = rawThinking.toLowerCase() === "default";

  // Snapshot before the patch: what we are on, and how full the context is,
  // so we can warn when the target window is smaller than the live prompt.
  const usage = await getSessionContextUsage(sessionKey);
  const previousModel = usage?.modelOverride ?? usage?.model ?? null;
  const previousProvider =
    (usage?.modelOverride ? (usage?.providerOverride ?? usage?.modelProvider) : usage?.modelProvider) ?? null;

  // A refusal the gateway RETURNS is handled below; one it THROWS used to fall
  // to the blanket catch at the end of `execute` and come back as
  // `models_failed`, which is a fault -- so the most obvious way an agent meets
  // this release's strictness, asking to switch to a model the catalogue does
  // not carry, still raised the failure banner and the save-a-memory nudge
  // (mai probe int-12, 2026-09-10). Both halves answer with the same refusal
  // now. `resolveAllowedModelRef`'s wording is turned into the one sentence
  // every model-choice surface says, by the owner of that sentence.
  let loopback: { payload: SessionsPatchPayload; catalog: CatalogModel[] };
  try {
    loopback = await withLoopbackGateway(async (client) => {
      // Same connection for both calls; the catalogue is only needed to report
      // the target's context window after the runtime has validated the switch.
      const patched = await client.request<SessionsPatchPayload>("sessions.patch", {
        key: sessionKey,
        // The operator cannot otherwise tell this apart from their own picker
        // change: every path announces the same sentence. Say it was us
        // (old tracker #331).
        initiatedBy: "agent",
        ...(rawModel ? { model: resetModelToDefault ? null : rawModel } : {}),
        ...(rawThinking ? { thinkingLevel: resetThinkingToDefault ? null : rawThinking } : {}),
        ...(rawThinking && !resetThinkingToDefault ? { rejectUnsupportedThinkingLevel: true } : {}),
      });
      const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
      return { payload: patched, catalog: Array.isArray(list?.models) ? list.models : [] };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/^(invalid model|model not allowed|invalid thinkingLevel)/.test(message)) {
      throw error;
    }
    // The effort half of 8115d598c: the patch THROWS "invalid thinkingLevel"
    // the same way it throws a model refusal, and it fell to the blanket catch
    // as models_failed, a fault, while the resolver already carried the
    // effort_unknown refusal (tenant-1a2b3c4e 0.3.219 shakedown, A4).
    const refusal = message.startsWith("invalid thinkingLevel")
      ? effortRefusalFromPatchError(rawThinking)
      : modelRefusalFromResolverError(message, rawModel);
    return {
      status: "error",
      error: "switch_refused",
      message: refusal.message,
      switched: null,
      previous: previousModel ? { provider: previousProvider, model: previousModel } : null,
      candidate: refusal.candidate,
    };
  }
  const { payload, catalog } = loopback;

  // The runtime refused the model part (#488 -- the provider is switched off,
  // or the thread does not fit): the session KEEPS its previous model, so say
  // exactly that instead of reporting done. The whole finding in one line:
  // the switch action relays the runtime's refusal instead of reporting done.
  if (payload?.modelRefused) {
    return {
      status: "error",
      error: "switch_refused",
      message:
        payload.modelRefused.message ??
        `The gateway refused the switch to ${payload.modelRefused.candidate ?? rawModel ?? "that model"}.`,
      switched: null,
      previous: previousModel ? { provider: previousProvider, model: previousModel } : null,
      ...(payload.modelRefused.candidate ? { candidate: payload.modelRefused.candidate } : {}),
    };
  }

  const resolvedModel = payload?.resolved?.model ?? null;
  const resolvedProvider = payload?.resolved?.modelProvider ?? null;
  const entry = resolvedModel
    ? catalog.find(
        (m) =>
          m.id === resolvedModel && (!resolvedProvider || m.provider.toLowerCase() === resolvedProvider.toLowerCase()),
      )
    : undefined;

  // Offer the saved switch to this session's running turn: when the run can
  // take it, the turn stops at its next safe seam and resumes on the new model
  // or at the new effort (pi-embedded-runner/run/model-switch-seam.ts). Both
  // need a fresh attempt, so an effort-only switch moves the turn the same way.
  const switchedLevel =
    rawThinking && typeof payload?.resolved?.thinkingLevel === "string"
      ? (payload.resolved.thinkingLevel as ThinkLevel)
      : undefined;
  const offerProvider = resolvedProvider ?? previousProvider;
  const offerModel = resolvedModel ?? previousModel;
  const offer =
    (rawModel || switchedLevel) && offerProvider && offerModel
      ? offerRunModelSwitch(sessionKey, {
          provider: offerProvider,
          model: offerModel,
          ...(switchedLevel ? { thinkLevel: switchedLevel } : {}),
        })
      : undefined;
  const midTurn = offer?.accepted === true;
  const nowOn = rawModel
    ? `${offerProvider}/${offerModel}${switchedLevel ? ` at ${switchedLevel} effort` : ""}`
    : `${switchedLevel} effort`;
  const notes: string[] = [
    midTurn
      ? `The switch takes effect now: the rest of this turn runs on ${nowOn}, ` +
        "with this conversation and your loaded tools. Carry on with the task."
      : offer && !offer.accepted && offer.reason === "unchanged"
        ? "This turn is already running on that model and effort; the session keeps them."
        : "The switch applies from the next run; the turn currently executing finishes on the previous model. " +
          "Carry on with the task: do not stop to ask whether to continue.",
  ];
  if (resetModelToDefault) {
    notes.push("Override cleared -- the session is back on the agent default.");
  }
  if (resetThinkingToDefault) {
    notes.push("Thinking override cleared -- the session is back on its configured default.");
  }
  const targetWindow = entry?.contextWindow;
  if (targetWindow && usage && usage.effective > 0) {
    if (usage.effective >= targetWindow) {
      notes.push(
        `Warning: the current prompt (~${usage.effective} tokens) does not fit the target model's ` +
          `${targetWindow}-token window -- the next run will have to compact before it can reply.`,
      );
    } else if (usage.effective >= targetWindow * 0.8) {
      notes.push(
        `Note: the current prompt (~${usage.effective} tokens) is already over 80% of the target ` +
          `model's ${targetWindow}-token window.`,
      );
    }
  }

  return ok({
    switched: { provider: resolvedProvider, model: resolvedModel },
    thinkingLevel: payload?.resolved?.thinkingLevel ?? payload?.entry?.thinkingLevel ?? null,
    thinkingLevelIsOverride:
      payload?.resolved?.thinkingLevelIsOverride ??
      (payload?.entry?.thinkingLevel !== undefined ? payload.entry.thinkingLevel !== null : null),
    previous: previousModel ? { provider: previousProvider, model: previousModel } : null,
    contextWindow: targetWindow ?? null,
    appliesNow: midTurn,
    note: notes.join(" "),
  });
}
