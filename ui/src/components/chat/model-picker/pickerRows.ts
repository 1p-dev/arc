import type { ModelChoice, ModelRouterDeclaration } from "@/monitors/hooks";
import type { AccountKind } from "@/lib/accountKind";
import { ACCOUNT_KIND_LABELS } from "@/lib/accountKind";
import { BILLING_LABELS, billingCanCost, billingPhraseFromWire, billingTitle, type BillingPhrase } from "@/lib/billingPhrase";
import { modelServedByPresentation } from "@/lib/modelServedBy";
import {
  compareModelsByRelease,
  compareOllamaModels,
  displayModelName,
  formatReleaseDate,
  groupModelsByFamily,
  NON_REASONING_AGENTIC_WARNING,
} from "@/components/modelProviders";
import { formatContextWindow, getModelFitStatus, isModelFresh } from "@/components/ModelPickerModal";
import {
  isModelNotUsedInArc,
  isModelSwitchedOff,
  modelAvailabilityPresentation,
  type AvailabilityPresentation,
} from "@/lib/modelAvailability";
import { sanitizeUiModelLabel } from "@/lib/chatModelNotices";
import { effortName, effortShape, topEffortLevel } from "@/lib/effort";
import { modelRowMatchesRef } from "@/lib/foldedModelRef";
import { modelUpstreamTag, ROUTER_PICKS_MARK } from "@/lib/modelUpstream";

/** One provider in the picker's left column: a display family (ChatGPT,
 *  Claude, Gemini...), its models, and the kind of account they share. */
export interface PickerFamily {
  /** The group's id, in memory only: a router's groups carry an upstream id, which changes with the router's source. */
  id: string;
  label: string;
  logo?: string;
  /** Whose mark the logo is (a router group's company); the family id otherwise. */
  logoId?: string;
  /** A router's group: the router's name, shown under the group's ("via CLIProxyAPI"). */
  via?: string;
  models: ModelChoice[];
  /** Shared by every provider in the family; undefined when they differ. */
  accountKind?: AccountKind;
  /** True when the placed account for this group is switched off in Arc and no live row is actively served. */
  offInArc?: boolean;
}

/**
 * The chat picker's families, exactly as the full-screen picker groups them:
 * the same freshness filter, chat specialists (image, translate) left out, the
 * operator's provider order with subscriptions ranked first, newest first
 * within a family (Ollama by window first). `everyModel` keeps the filters
 * off: a harness chat's list is its agent's or its harness's, shown whole.
 */
export function buildPickerFamilies(params: {
  models: ModelChoice[];
  providerOrder: readonly string[];
  isSubscriptionProvider: (provider: string) => boolean;
  accountKindOf: (provider: string) => AccountKind | undefined;
  /** True when the provider's placed account is switched off in Arc. */
  isOffInArc?: (provider: string) => boolean;
  /** Optional display label for a serving router account (e.g. operator customName). */
  routerLabelOf?: (provider: string) => string | undefined;
  everyModel?: boolean;
  /** models.list's `routers` block: kept optional for legacy callers. */
  routers?: readonly ModelRouterDeclaration[];
}): PickerFamily[] {
  const fresh = params.everyModel
    ? params.models
    : params.models.filter(
        (m) =>
          isModelFresh(m) &&
          m.capabilities?.chat !== "unsupported" &&
          !isModelNotUsedInArc(m),
      );
  return groupModelsByFamily(
    fresh,
    {
      providerOrder: params.providerOrder,
      isSubscriptionProvider: params.isSubscriptionProvider,
    },
    params.routerLabelOf ? { routerLabelOf: params.routerLabelOf } : undefined,
  ).map(({ family, models }) => {
    const kinds = new Set(models.map((m) => params.accountKindOf(m.provider)));
    const [only] = [...kinds];
    const providerIds = [...new Set(models.map((m) => m.provider))];
    const offInArc =
      !params.everyModel &&
      Boolean(params.isOffInArc) &&
      providerIds.length > 0 &&
      providerIds.every((provider) => params.isOffInArc?.(provider)) &&
      !models.some((m) => !isModelSwitchedOff(m) && Boolean(m.servedBy));
    return {
      id: family.id,
      label: family.label,
      logo: family.logo,
      ...(family.logoId ? { logoId: family.logoId } : {}),
      ...(family.router ? { via: family.router.label } : {}),
      models: [...models].sort(family.id === "ollama" ? compareOllamaModels : compareModelsByRelease),
      accountKind: kinds.size === 1 ? only : undefined,
      ...(offInArc ? { offInArc: true } : {}),
    };
  });
}

/**
 * A harness chat's rows, in its list's order: each ref's catalogue row, or a
 * plain row of its provider and id for a model the catalogue has no row for
 * (a harness can name one), so the picker can still show and mark it, by the
 * harness's own name for it where it gives one (`names`). A harness on its own
 * sign-in may match its own ref to a catalogue row (`shownAs`): the row's name,
 * grades and badges show, under the harness's own ref, which the pick writes.
 */
export function harnessPickerRows(
  refs: readonly string[],
  catalogue: readonly ModelChoice[],
  names?: Readonly<Record<string, string>>,
  shownAs?: Readonly<Record<string, string>>,
  notes?: Readonly<Record<string, string>>,
): ModelChoice[] {
  const find = (ref: string) => {
    const slash = ref.indexOf("/");
    return slash > 0 ? catalogue.find((m) => m.provider === ref.slice(0, slash) && m.id === ref.slice(slash + 1)) : undefined;
  };
  // A harness's line for a model (one its maker may stop serving) stands in for the row's tagline.
  const noted = (ref: string, row: ModelChoice): ModelChoice => (notes?.[ref] ? { ...row, tagline: notes[ref] } : row);
  return refs.flatMap((ref) => {
    const slash = ref.indexOf("/");
    if (slash <= 0) return [];
    const provider = ref.slice(0, slash);
    const id = ref.slice(slash + 1);
    const row = find(ref);
    if (row) return [noted(ref, row)];
    const shown = shownAs?.[ref] ? find(shownAs[ref]) : undefined;
    if (shown) return [noted(ref, { ...shown, provider, id })];
    return [noted(ref, { provider, id, name: names?.[ref] ?? displayModelName({ provider, id }) })];
  });
}

/** Display name, raw id, or any folded sibling id contains the query; an empty query matches all. */
export function modelMatchesQuery(model: ModelChoice, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    displayModelName(model).toLowerCase().includes(needle) ||
    model.id.toLowerCase().includes(needle) ||
    Boolean(model.servedBy?.label?.toLowerCase().includes(needle)) ||
    Boolean(model.foldedIds?.some((fid) => fid.toLowerCase().includes(needle)))
  );
}

/**
 * How well a search names a provider family: 0 for its exact label, id or one
 * of its raw provider ids ("openai", "claude", "anthropic"), 1 when the query
 * starts one of them or one of the label's words ("goo" for Google, "kimi"
 * for Kimi Code), null when it names no provider. Models of a family that
 * names the query all match, so typing a provider lists its models.
 */
export function providerQueryRank(family: PickerFamily, query: string): 0 | 1 | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const names = [
    family.label,
    family.id,
    ...(family.logoId ? [family.logoId] : []),
    ...(family.via ? [family.via] : []),
    ...new Set(family.models.map((m) => m.provider)),
  ].map((n) => n.toLowerCase());
  if (names.includes(needle)) return 0;
  const starts = names.flatMap((n) => [n, ...n.split(/[\s\-_/.]+/).filter(Boolean)]);
  return starts.some((n) => n.startsWith(needle)) ? 1 : null;
}

/**
 * Agentic models first, then the ones graded limited or unsupported for
 * agent loops ("Not agentic", so a specialised model is not picked by
 * accident). The routing model leads whichever list holds it.
 */
export function splitByAgentic(
  models: ModelChoice[],
  routingModel: string | null,
): { agentic: ModelChoice[]; nonAgentic: ModelChoice[] } {
  const agentic: ModelChoice[] = [];
  const nonAgentic: ModelChoice[] = [];
  for (const m of models) {
    const grade = m.capabilities?.agentic;
    if (grade === "limited" || grade === "unsupported") nonAgentic.push(m);
    else agentic.push(m);
  }
  for (const list of [agentic, nonAgentic]) {
    const i = list.findIndex((m) => modelRowMatchesRef(m, routingModel));
    if (i > 0) list.unshift(...list.splice(i, 1));
  }
  return { agentic, nonAgentic };
}

/**
 * Split a group's models into live runnable models and switched-off models
 * (`off === true` or `verdict?.enabled === false`). Switched-off models belong
 * under a collapsed "Switched off (N)" disclosure and are never mixed into the
 * live runnable list.
 */
export function splitSwitchedOff<T extends Pick<ModelChoice, "off" | "verdict">>(
  models: readonly T[],
): { live: T[]; switchedOff: T[] } {
  const live: T[] = [];
  const switchedOff: T[] = [];
  for (const model of models) {
    if (isModelSwitchedOff(model)) switchedOff.push(model);
    else live.push(model);
  }
  return { live, switchedOff };
}

/** Everything a model row shows and does, decided outside the JSX. */
export interface ModelRowFacts {
  fullId: string;
  name: string;
  /** The row the chat is pinned to: green tick, current tone. While the chat
   *  follows routing no model row is current, only Follow routing is, and the
   *  routed model carries the default star alone (design A: a model row is
   *  current only when picked). */
  isSelected: boolean;
  /** The chat's stored pin (chosen, not inherited). */
  isPinned: boolean;
  /** What following routing gives the chat: the default star. */
  isDefault: boolean;
  /** The thread no longer fits this model's window: "Compaction needed",
   *  and a click offers to compact instead of switching. */
  tooSmall: boolean;
  /** Ruling 23 / Unified verdict: why the row is off or cooling, and whether it is unusable. */
  availability: AvailabilityPresentation | null;
  /** Exact explanation shown on rows folded under "Switched off (N)". */
  switchedOffReason: string | null;
  /** Which account will answer this model in this chat, from #1049 decider (T-1207). */
  servedBy: { label: string; billing?: BillingPhrase } | null;
  /** Plain refusal when the placed account cannot serve and only kept-out accounts remain (T-1207). */
  servingRefusal: string | null;
  /** True when rendered for a harness chat (Arc account serving / refusal does not apply). */
  harness: boolean;
  /** Cannot be picked: switched off or operator turned it off. */
  disabled: boolean;
  /** Says what a click will do (operator: name the gesture). */
  title: string;
  /** "872k · High": the window and the highest effort. */
  spec: string;
  /** Amber warning for a model weak at agent loops. */
  warn: string | null;
  /** The provider's announced shutdown: the amber "Retires" chip. */
  retirement: { date: string; past: boolean } | null;
}

export function modelRowFacts(
  m: ModelChoice,
  params: {
    effectiveModel: string | null;
    activeModel: string | null;
    routingModel: string | null;
    currentRow: ModelChoice | null;
    currentSessionTokens?: number;
    now: number;
    /** A harness chat's row: the model its session runs is the one ticked, and nothing is pinned or routed. */
    harness?: boolean;
  },
): ModelRowFacts {
  const fullId = `${m.provider}/${m.id}`;
  const name = sanitizeUiModelLabel(displayModelName(m)) || displayModelName(m);
  const inUse = modelRowMatchesRef(m, params.effectiveModel);
  const isPinned = !params.harness && modelRowMatchesRef(m, params.activeModel);
  const isSelected = params.harness ? inUse : isPinned;
  const isDefault = !params.harness && modelRowMatchesRef(m, params.routingModel);
  const current = params.currentRow;
  // The row in use (pinned or routed) is never blocked: a thread that outgrew
  // its window after the pick still has to be able to stay or move away. A
  // model of another tokeniser family resolves to "cross-family", never
  // "too-small": a size comparison across families means nothing.
  const tooSmall =
    !inUse &&
    getModelFitStatus(
      m,
      params.currentSessionTokens,
      current?.contextWindow,
      current?.tokenizerFamily ?? current?.provider,
    ) === "too-small";
  // An account's cooldown or switch-off is about Arc's own use of the model; a harness reaches it through its own.
  const availability = params.harness ? null : modelAvailabilityPresentation(m, params.now);
  const serving = params.harness ? null : modelServedByPresentation(m);
  const servedBy =
    serving?.kind === "served"
      ? {
          label: serving.label,
          ...(serving.billing ? { billing: serving.billing } : {}),
        }
      : null;
  const servingRefusal = serving?.kind === "refused" ? serving.message : null;
  const switchedOff = !params.harness && isModelSwitchedOff(m);
  const isIgnored =
    m.verdict?.reason === "model_ignored" ||
    Boolean(m.verdict?.reason?.includes("ignored")) ||
    m.availability?.reason === "model_ignored";
  const switchedOffReason = switchedOff
    ? isIgnored
      ? `You've ignored ${name}`
      : sanitizeUiModelLabel(m.verdict?.explanation || availability?.chip?.title || "Switched off for chat.")
    : null;
  const disabled = (!!availability?.unusable || switchedOff) && !tooSmall;
  const effectiveTokens =
    params.currentSessionTokens && current?.contextWindow
      ? Math.min(params.currentSessionTokens, current.contextWindow)
      : params.currentSessionTokens;
  const title = tooSmall
    ? `Compaction needed: this thread is about ${formatContextWindow(effectiveTokens)} and ${name}'s window is ${formatContextWindow(m.contextWindow)}. Click to compact this thread.`
    : availability?.chip?.title ??
      (isPinned ? `${name} is pinned to this chat` : `Select ${name}, then press Use`);
  const top = topEffortLevel(m.effort);
  const ctx = formatContextWindow(m.contextWindow);
  const grade = m.capabilities?.agentic;
  const warn =
    grade === "limited" || grade === "unsupported"
      ? "Not agentic: it may not drive tool-using agent loops; for specialised or single-shot tasks"
      : m.reasoning === false && grade === undefined
        ? NON_REASONING_AGENTIC_WARNING
        : null;
  return {
    fullId,
    name,
    isSelected,
    isPinned,
    isDefault,
    tooSmall,
    availability,
    switchedOffReason,
    servedBy,
    servingRefusal,
    harness: Boolean(params.harness),
    disabled,
    title,
    spec: top ? `${ctx} · ${effortName(top)}` : ctx,
    warn,
    retirement: modelRetirement(m, params.now),
  };
}

/** The capability chips a row carries, in the mock's order after any
 *  availability chip (availability tags first: modelAvailability.ts). */
export interface CapabilityChip {
  key: string;
  label: string;
  title: string;
  tone: "neutral" | "agentic" | "fast" | "warn";
}

export function capabilityChips(
  m: ModelChoice,
  accountKind: AccountKind | undefined,
  options: { routerPicks?: boolean; hideUpstream?: boolean; harness?: boolean; groupOffInArc?: boolean } = {},
): CapabilityChip[] {
  const chips: CapabilityChip[] = [];
  // Left out inside the group of the very service it names (`groupNamesRowUpstream`): the heading says it.
  const upstream = options.hideUpstream ? undefined : modelUpstreamTag(m);
  if (upstream) {
    chips.push({ key: "upstream", label: upstream.label, title: upstream.title, tone: "neutral" });
  }
  if (options.routerPicks) {
    chips.push({ key: "router-picks", label: ROUTER_PICKS_MARK.label, title: ROUTER_PICKS_MARK.title, tone: "neutral" });
  }
  const arcRefused =
    !options.harness &&
    (Boolean(m.servingRefusal) || (Boolean(options.groupOffInArc) && isModelSwitchedOff(m) && !m.servedBy));
  const billing = arcRefused
    ? undefined
    : billingPhraseFromWire((options.harness ? undefined : m.servedBy?.billing) ?? m.verdict?.billingPhrase ?? m.billing);
  if (billing) {
    chips.push({
      key: "billing",
      label: BILLING_LABELS[billing],
      title: billingTitle(billing),
      tone: billingCanCost(billing) ? "warn" : "neutral",
    });
  } else if (accountKind && !arcRefused) {
    chips.push({
      key: "account",
      label: ACCOUNT_KIND_LABELS[accountKind],
      title: accountKind === "api" ? "Billed per token by the provider" : accountKind === "subscription" ? "On a plan or sign-in" : "Provided with Player One",
      tone: "neutral",
    });
  }
  if (m.capabilities?.agentic === "native") {
    chips.push({ key: "agentic", label: "Agentic", title: "Can drive autonomous, tool-using work", tone: "agentic" });
  }
  if (m.capabilities?.coding === "native") {
    chips.push({ key: "coding", label: "Coding", title: "Specialised for coding", tone: "neutral" });
  }
  if (m.input?.includes("image")) {
    chips.push({ key: "vision", label: "Vision", title: "Reads images", tone: "neutral" });
  }
  if (m.effort?.toggles?.fast === true) {
    chips.push({ key: "fast", label: "Fast", title: "Has a fast mode", tone: "fast" });
  }
  return chips;
}

/** One line of the expanded details card. */
export interface DetailLine {
  term: string;
  value: string;
  /** Mock `.warnc`: the retirement line. */
  tone?: "warn";
}

/** A catalogue date as the mock writes it: "Mar 2026" for a month
 *  (YYYY-MM), "30 Nov 2026" for a day (YYYY-MM-DD); "" for anything else. */
export function formatCatalogueDate(iso: string | undefined): string {
  if (!iso) return "";
  return /^\d{4}-\d{2}$/.test(iso) ? formatReleaseDate(`${iso}-01`, "short") : formatReleaseDate(iso, "long");
}

/** The provider's announced shutdown, when the catalogue has one: its date
 *  as shown, and whether that day has already passed (a catalogue this old
 *  still lists the row). */
export function modelRetirement(m: ModelChoice, now: number): { date: string; past: boolean } | null {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(m.retiresOn ?? "") ? formatCatalogueDate(m.retiresOn) : "";
  if (!date || !m.retiresOn) return null;
  const d = new Date(now);
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { date, past: m.retiresOn < today };
}

/** The model's own page for "Learn more": an https link only. */
export function modelDocsLink(m: ModelChoice): string | null {
  return typeof m.docs === "string" && /^https:\/\//i.test(m.docs) ? m.docs : null;
}

/**
 * The details card (B53), from the catalogue fields that reach the UI, in the
 * mock's order. A line whose field is missing is left out rather than
 * guessed: no "out" without the catalogue's output limit, no "Knows up to"
 * without its cutoff, no "Retires" without an announced date.
 */
export function modelDetailLines(
  m: ModelChoice,
  accountKind: AccountKind | undefined,
  now: number = Date.now(),
  options: { harness?: boolean; groupOffInArc?: boolean } = {},
): DetailLine[] {
  const lines: DetailLine[] = [];
  const hasWindow = typeof m.contextWindow === "number" && m.contextWindow > 0;
  const out = typeof m.maxTokens === "number" && m.maxTokens > 0 ? `${formatContextWindow(m.maxTokens)} out` : null;
  if (hasWindow) {
    const tokensIn = `${formatContextWindow(m.contextWindow)} tokens`;
    lines.push({ term: "Context", value: out ? `${tokensIn} in, ${out}` : tokensIn });
  } else if (out) {
    lines.push({ term: "Context", value: out });
  }
  const shape = effortShape(m.effort);
  if (shape === "none") {
    lines.push({ term: "Effort", value: "None: it answers without a thinking step" });
  } else if (shape !== "unknown" && m.effort) {
    const spec = m.effort;
    lines.push({
      term: "Effort",
      value: spec.levels
        .map((l) => `${l === "off" ? "Off" : effortName(l)}${l === spec.default && spec.levels.length > 1 ? " (recommended)" : ""}`)
        .join(", "),
    });
  }
  if (!options.harness && m.servedBy?.label?.trim()) {
    lines.push({ term: "Account", value: m.servedBy.label.trim() });
  }
  const cost = modelCostLine(m, accountKind, options);
  if (cost) lines.push({ term: "Cost", value: cost });
  const strengths = modelStrengths(m);
  if (strengths) lines.push({ term: "Good at", value: strengths });
  const cutoff = formatCatalogueDate(m.knowledgeCutoff);
  if (cutoff) lines.push({ term: "Knows up to", value: cutoff });
  const released = formatReleaseDate(m.releasedAt, "long");
  if (released) lines.push({ term: "Released", value: released });
  const retirement = modelRetirement(m, now);
  if (retirement) {
    lines.push(
      retirement.past
        ? { term: "Retired", value: `${retirement.date}: pick a newer model`, tone: "warn" }
        : { term: "Retires", value: `${retirement.date}: pick a newer model before then`, tone: "warn" },
    );
  }
  return lines;
}

function money(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** Per-model billing phrase when carried on the row (so flat-rate and free
 *  overrides reflect accurately), else falls back to the account kind. */
export function modelCostLine(
  m: ModelChoice,
  accountKind: AccountKind | undefined,
  options: { harness?: boolean; groupOffInArc?: boolean } = {},
): string | null {
  if (
    !options.harness &&
    (Boolean(m.servingRefusal) || (Boolean(options.groupOffInArc) && isModelSwitchedOff(m) && !m.servedBy))
  ) {
    return null;
  }
  const billing = billingPhraseFromWire(
    (options.harness ? undefined : m.servedBy?.billing) ?? m.verdict?.billingPhrase ?? m.billing,
  );
  if (billing === "in_your_plan") return "In your plan";
  if (billing === "included") return "Included with Player One";
  if (billing === "free") return "Free";
  if (billing === undefined) {
    if (accountKind === "subscription") return "Included in your subscription";
    if (accountKind === "included") return "Included with Player One";
  }
  const input = m.cost?.input;
  const output = m.cost?.output;
  if (typeof input !== "number" || typeof output !== "number" || (input <= 0 && output <= 0)) {
    return billing === "plan_can_cost_extra" ? BILLING_LABELS.plan_can_cost_extra : null;
  }
  return `${money(input)} in · ${money(output)} out per 1M tokens`;
}

export function modelStrengths(m: ModelChoice): string | null {
  const parts: string[] = [];
  const agentic = m.capabilities?.agentic;
  if (agentic === "native") parts.push("running agents and tools");
  else if (agentic === "limited" || agentic === "unsupported") parts.push("single answers (limited with tools)");
  if (m.capabilities?.coding === "native") parts.push("coding");
  if (m.input?.includes("image")) parts.push("reading images");
  else if (Array.isArray(m.input) && m.input.length > 0) parts.push("text only");
  if (parts.length === 0) return null;
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
