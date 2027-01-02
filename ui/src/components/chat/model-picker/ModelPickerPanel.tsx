import { useLayoutEffect, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Check, ChevronRight, Plus, Search, X } from "lucide-react";
import { DialogClose, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useConnectedModels, type ModelChoice } from "@/monitors/hooks";
import { DEFAULT_POOL_ID } from "@/gateway/accountPools";
import { useOperatorProviderOrder } from "@/hooks/useOperatorProviderOrder";
import { useRerenderAt } from "@/hooks/useRerenderAt";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { decisionModelReadiness } from "@/components/chat-home/notices/decision-model-readiness";
import {
  matchesModelRef,
  useModelCatalogRevision,
  type ModelEffortState,
} from "@/hooks/useModelEffortState";
import {
  collapsePickerProviderRows,
  collapseProviderRows,
  displayModelName,
  isSubscriptionServed,
  isCataloguedModel,
  splitUnclassified,
  UNCLASSIFIED_MODELS,
} from "@/components/modelProviders";
import {
  resolvePickerProviderState,
  type ResolvedPickerProviderState,
} from "@/lib/pickerProviderState";
import { servedBillingNote } from "@/lib/billingPhrase";
import { gonePinWords } from "@/lib/chatModelNotices";
import { fastModeCostLine } from "@/lib/fastModeCost";
import { sameModelServedVia } from "@/lib/provider-display";
import { ACCOUNT_KIND_LABELS, accountKindTitle, type AccountKind } from "@/lib/accountKind";
import { clampEffortToSpec, effortName } from "@/lib/effort";
import {
  allAccountsOffInArc,
  availabilityToneClasses,
  localizeInstantsInText,
  nearestModelAvailabilityDeadline,
} from "@/lib/modelAvailability";
import { modelRowMatchesRef } from "@/lib/foldedModelRef";
import { resolveModelRow } from "@/lib/resolveModelRow";
import { splitModelRef } from "@/monitors/hooks";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { harnessOfAgent, onAntigravitySignIn } from "@/lib/harness-agents";
import {
  harnessAccountKind,
  harnessEffortSpec,
  harnessPickerRefs,
  type HarnessChatModels,
} from "@/lib/harness-chat-models";
import { cn } from "@/lib/utils";
import { ChatModelNotices } from "./ChatModelNotices";
import { EffortControl } from "./EffortControl";
import { ModelRow } from "./ModelRow";
import { ModelUseBar } from "./ModelUseBar";
import { RunningOnSection } from "./RunningOnSection";
import { RunOnPickerSection } from "./RunOnPickerSection";
import {
  OWN_DEFAULT_HARNESS,
  OWN_SIGN_IN_CODE,
  PICKER_RUN_ON_HARNESSES,
  refusedOverOwnSignIn,
  runOnHarnessDisplayName,
  useEligibleHarnesses,
  type EligibleHarnessesResponse,
  type EligibleHarnessWireRow,
  type RunOnChoice,
} from "./useEligibleHarnesses";
import { NO_MODEL, useHarnessAnswers, type HarnessAnswer } from "./useHarnessAnswers";
import { useRowsOnScreen } from "./useRowsOnScreen";
import {
  choiceKey,
  currentChoice,
  sameChoice,
  type PickerChoice,
} from "./pickerChoice";
import { ProviderLogo } from "./ProviderLogo";
import {
  buildPickerFamilies,
  harnessPickerRows,
  modelMatchesQuery,
  modelRowFacts,
  providerQueryRank,
  splitByAgentic,
  splitSwitchedOff,
  type PickerFamily,
} from "./pickerRows";
import {
  CHIP_BASE,
  CHIP_NEUTRAL,
  FAINT_SCROLL,
  GROUP_LABEL,
  OK_TEXT,
  ROW_BASE,
  ROW_CURRENT,
  ROW_HOVER,
  SEARCH_FIELD,
  TEXT_11,
  TOUCH_REACH,
  WARN_LINE,
} from "./pickerStyles";

const ACCOUNT_SHORT: Record<AccountKind, string> = { api: "API", subscription: "Sub", included: "Included" };

/** A provider in the stacked layout's strip (mock under 700px): a 34px+ pill
 *  with the row's 9px corners, as wide as its name. */
const PILL = "relative min-h-[34px] w-auto shrink-0";

/** The pill's touch reach: into the strip's 4px padding above and below and
 *  half of the 4px gap either side, about 42px tall in all. */
const pillReach = <span aria-hidden className={cn(TOUCH_REACH, "-inset-x-0.5 -inset-y-1")} />;

/** Focus moves within one list with the arrow keys (one tab stop per list). */
function focusSibling(container: HTMLElement | null, from: Element | null, delta: number | "first" | "last"): boolean {
  if (!container) return false;
  const items = [...container.querySelectorAll<HTMLElement>("[data-picker-item]")];
  if (items.length === 0) return false;
  const at = from ? items.indexOf(from as HTMLElement) : -1;
  const next =
    delta === "first" ? 0 : delta === "last" ? items.length - 1 : Math.min(items.length - 1, Math.max(0, at + delta));
  items[next]?.focus();
  items[next]?.scrollIntoView?.({ block: "nearest" });
  return true;
}

/**
 * Scrolls `list` just enough that `item` shows in full (block and inline
 * "nearest"), and nothing else: `scrollIntoView` would also scroll the page
 * under a panel that the room above the composer caps.
 *
 * The panel opens with a zoom (scale 0.95 to 1), so the measured boxes are
 * scaled while it runs; distances are turned back into the list's own pixels
 * by the ratio of its drawn size to its layout size.
 */
function revealWithin(list: HTMLElement, item: HTMLElement): void {
  const box = list.getBoundingClientRect();
  const at = item.getBoundingClientRect();
  const scaleY = list.offsetHeight > 0 ? box.height / list.offsetHeight : 1;
  const scaleX = list.offsetWidth > 0 ? box.width / list.offsetWidth : 1;
  // The item's edges in the list's own pixels, from its visible padding edge.
  const top = (at.top - box.top) / scaleY - list.clientTop;
  const bottom = (at.bottom - box.top) / scaleY - list.clientTop;
  const left = (at.left - box.left) / scaleX - list.clientLeft;
  const right = (at.right - box.left) / scaleX - list.clientLeft;
  if (top < 0) list.scrollTop += top;
  else if (bottom > list.clientHeight) list.scrollTop += bottom - list.clientHeight;
  if (left < 0) list.scrollLeft += left;
  else if (right > list.clientWidth) list.scrollLeft += right - list.clientWidth;
}

function focusTabStop(container: HTMLElement | null): boolean {
  if (!container) return false;
  const stop =
    container.querySelector<HTMLElement>('[data-picker-item][tabindex="0"]') ??
    container.querySelector<HTMLElement>("[data-picker-item]");
  stop?.focus();
  return !!stop;
}

/**
 * The picker's content (design A of model-picker-mock.html): search across
 * providers, Follow routing naming the routed model, the provider column and
 * the chosen provider's models, and the effort area for the model in use.
 * `columns` lays the providers and the models side by side; `stacked` (a
 * phone, the Sidekick panel) turns the providers into a row of pills over
 * the list, as the mock does under 700px. Both sit in the same floating panel.
 *
 * Every line inherits the mock's 1.45 line height from the root; an 11px line
 * inside a 14px row sets it itself (TEXT_11), since the row's 20px would win.
 *
 * Mounted only while the picker is open: the ~120 KB catalogue loads on the
 * first open, not at composer mount, and while it is open it refetches on
 * every model-choice revision (useConnectedModels), so a route change, a
 * provider switched off or a cooldown shows without reopening.
 */
export function ModelPickerPanel({
  layout,
  state,
  harness: usualHarness,
  currentSessionTokens,
  onCompactRequest,
  onClose,
  onMoreDetails,
  onStageRunOn,
  disableRunOn = false,
  runOnSlot,
  harnessChatKey,
  onNewChat,
  searchRef,
  providersRef,
  modelsRef,
}: {
  layout: "columns" | "stacked";
  state: ModelEffortState;
  /** A chat with a coding harness: its models alone, the one its session runs marked, the levels each takes there, no routing or Auto. */
  harness?: HarnessChatModels;
  currentSessionTokens?: number;
  onCompactRequest?: () => void;
  onClose: () => void;
  onMoreDetails: (
    model: ModelChoice,
    accountKind: AccountKind | undefined,
    options?: { offInArc?: boolean },
  ) => void;
  /** Told of each place highlighted under Run on, so that `state` is read for it. */
  onStageRunOn?: (runOn: RunOnChoice) => void;
  /** True when the chat cannot use start-time Run on (remote agent, hosted chat, or read-only). */
  disableRunOn?: boolean;
  /** Optional custom Run on slot override; defaults to the live new-chat Run on section when `state.isNewChat`. */
  runOnSlot?: ReactNode;
  /** The key of a chat known to run on a harness: once started, it says where it runs, why and who pays. */
  harnessChatKey?: string | null;
  /** Starts a new chat with this chat's agent, offered beside where this one runs. */
  onNewChat?: () => void;
  searchRef: RefObject<HTMLInputElement>;
  providersRef: RefObject<HTMLDivElement>;
  modelsRef: RefObject<HTMLDivElement>;
}) {
  const stacked = layout === "stacked";
  // A harness agent's new chat lists its harness's models only while it runs in its usual place.
  const place = state.place ?? "usual";
  const harness = place === "usual" ? usualHarness : undefined;
  // On another harness the chat has no routing of Arc's to follow: a model is always named.
  const onOtherHarness = place === "other";
  const currentRunOn: RunOnChoice = state.runOn ?? "auto";
  const [runOnHighlight, setRunOnHighlight] = useState<{ seed: RunOnChoice; value: RunOnChoice }>({
    seed: currentRunOn,
    value: currentRunOn,
  });
  let stagedRunOn: RunOnChoice = runOnHighlight.value;
  if (runOnHighlight.seed !== currentRunOn) {
    stagedRunOn = currentRunOn;
    setRunOnHighlight({ seed: currentRunOn, value: currentRunOn });
  }
  const onCodingHarness =
    Boolean(harness) ||
    onOtherHarness ||
    Boolean(harnessChatKey) ||
    (stagedRunOn !== "auto" && stagedRunOn !== "arc");
  // Another harness's models are listed by the pool its start settles on, as the runtime's answer names it.
  const [answeredPoolId, setAnsweredPoolId] = useState<string>();
  const listPoolId = onOtherHarness ? answeredPoolId : state.poolId;
  const connected = useConnectedModels(listPoolId ? { poolId: listPoolId } : undefined);
  const { providers, loading, error } = connected;
  const harnessName = harness ? acpHarnessDisplayName(harness.harness) : null;
  // A harness chat lists its own models, from every catalogue row: a harness reaches them through its own account.
  const models = useMemo(
    () =>
      harness
        ? harnessPickerRows(
            harnessPickerRefs(harness, state.effectiveModel),
            connected.allModels ?? connected.models,
            harness.names,
            harness.catalogue,
            harness.notes,
          )
        : connected.models,
    [connected.allModels, connected.models, harness, state.effectiveModel],
  );
  const revision = useModelCatalogRevision();
  const providerOrder = useOperatorProviderOrder(revision);
  const { effectiveModel, activeModel, routingModel } = state;
  const allowSwitchedOffPlan = !onCodingHarness && state.ready && state.chatSettingsRead === true;
  const legacyProviderRows = useMemo(() => collapseProviderRows(providers), [providers]);
  const pickerProviderRows = useMemo(() => collapsePickerProviderRows(providers), [providers]);
  const activeRefs = useMemo(
    () =>
      allowSwitchedOffPlan
        ? [
            activeModel,
            state.confirmedModel,
            effectiveModel,
            state.fallback?.active,
            state.fallback?.selected,
            state.temporaryFallback?.active ? state.temporaryFallback.fallbackModel || null : null,
            state.temporaryFallback?.active ? state.temporaryFallback.pinnedModel : null,
          ]
        : undefined,
    [
      activeModel,
      allowSwitchedOffPlan,
      effectiveModel,
      state.confirmedModel,
      state.fallback?.active,
      state.fallback?.selected,
      state.temporaryFallback?.active,
      state.temporaryFallback?.fallbackModel,
      state.temporaryFallback?.pinnedModel,
    ],
  );
  const providerStateOf = useMemo(() => {
    const cache = new Map<string, ResolvedPickerProviderState>();
    return (provider: string): ResolvedPickerProviderState => {
      const key = provider.trim().toLowerCase();
      const hit = cache.get(key);
      if (hit) return hit;
      const resolved = resolvePickerProviderState({
        provider,
        legacyRows: legacyProviderRows,
        pickerRows: pickerProviderRows,
        allProviders: providers,
        models,
        allowSwitchedOffPlan,
        activeRefs,
      });
      cache.set(key, resolved);
      return resolved;
    };
  }, [activeRefs, allowSwitchedOffPlan, legacyProviderRows, models, pickerProviderRows, providers]);
  // A harness on its own sign-in bills every model to its own plan, whatever accounts Arc holds for the model's maker.
  const harnessKind = harnessAccountKind(harness);
  const accountKindOf = useMemo(
    () => (provider: string) => harnessKind ?? providerStateOf(provider).accountKind,
    [harnessKind, providerStateOf],
  );
  const routerLabelOf = useMemo(
    () => (provider: string) => providerStateOf(provider).row?.customName,
    [providerStateOf],
  );
  const families = useMemo(
    () =>
      buildPickerFamilies({
        models,
        providerOrder,
        isSubscriptionProvider: (provider) => isSubscriptionServed(providerStateOf(provider).row),
        accountKindOf,
        isOffInArc: (provider) => !onCodingHarness && providerStateOf(provider).offInArc,
        routerLabelOf,
        everyModel: harness !== undefined,
        routers: connected.routers,
      }),
    [accountKindOf, connected.routers, harness, models, onCodingHarness, providerOrder, providerStateOf, routerLabelOf],
  );

  const [query, setQuery] = useState("");
  const [chosenFamily, setChosenFamily] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Groups whose "More models" fold the operator opened, in memory only (group ids are not stable).
  const [openUnclassified, setOpenUnclassified] = useState<ReadonlySet<string>>(() => new Set());
  // Groups whose "Switched off" fold the operator opened (always starts collapsed).
  const [openSwitchedOff, setOpenSwitchedOff] = useState<ReadonlySet<string>>(() => new Set());
  const [providerStop, setProviderStop] = useState<string | null>(null);
  const [modelStop, setModelStop] = useState<string | null>(null);

  // Availability windows (cooldowns, timed disables) end without an event:
  // arm one timer on the nearest deadline so a lapsed window un-greys its row
  // while the panel is open, and re-arm for the next.
  useRerenderAt(nearestModelAvailabilityDeadline(models, Date.now()));

  // The row in use, resolved like every other surface resolves a ref (#573):
  // exact provider/id, else a unique bare match, else the routed provider's.
  const currentRow =
    resolveModelRow(models, effectiveModel, { servingProvider: splitModelRef(routingModel)[0] }) ??
    state.current;
  const holderFamilyId =
    families.find((f) => f.models.some((m) => modelRowMatchesRef(m, effectiveModel)))?.id ?? null;
  const shownFamily: PickerFamily | undefined =
    families.find((f) => f.id === (chosenFamily ?? holderFamilyId)) ?? families[0];

  const q = query.trim();
  const matches = useMemo(() => {
    if (!q) return null;
    // A family the query names (exact provider first, then a start of one)
    // lists all its models; every family also lists the models that match by
    // name. Providers named by the query lead, the rest keep their order.
    const ranked = families.map((family) => {
      const rank = providerQueryRank(family, q);
      const rows = family.models.filter((m) => rank !== null || modelMatchesQuery(m, q)).map((m) => ({ family, model: m }));
      return { rank: rank ?? 2, rows };
    });
    // A row two of a router's services serve is in both their groups: list it once, under the first.
    const seen = new Set<string>();
    return ranked
      .map((r, i) => ({ ...r, i }))
      .sort((a, b) => a.rank - b.rank || a.i - b.i)
      .flatMap((r) => r.rows)
      .filter(({ model }) => {
        const ref = `${model.provider}/${model.id}`;
        if (seen.has(ref)) return false;
        seen.add(ref);
        return true;
      });
  }, [families, q]);
  const visibleFamilies = matches ? [...new Set(matches.map((r) => r.family))] : families;

  const rowOf = (ref: string) =>
    models.find((m) => `${m.provider}/${m.id}` === ref) ?? models.find((m) => modelRowMatchesRef(m, ref));
  const sameModelOrFoldedChoice = (a: PickerChoice, b: PickerChoice): boolean => {
    if (sameChoice(a, b)) return true;
    if (a.kind !== "model" || b.kind !== "model") return false;
    const rowA = rowOf(a.ref);
    const rowB = rowOf(b.ref);
    return Boolean(rowA && rowB && rowA.provider === rowB.provider && rowA.id === rowB.id);
  };
  const routingRow = routingModel ? models.find((m) => modelRowMatchesRef(m, routingModel)) : undefined;
  const routingLabel = routingRow
    ? displayModelName(routingRow)
    : routingModel && routingModel === effectiveModel
      ? state.label
      : routingModel
        ? displayModelName({ id: splitModelRef(routingModel)[1] ?? routingModel, provider: splitModelRef(routingModel)[0] ?? undefined })
        : null;
  // A new chat whose route is an Auto pick follows routing into Auto.
  const routeIsAutoPick = state.routeIsAutoPick;
  // Auto is a new chat's choice, and only while a decision model can answer
  // (the new-chat notice reads the same readiness).
  const { purposes } = useModelPurposes();
  const decisionReady = decisionModelReadiness(purposes?.purposes?.judgement) === "ready";
  // Follow routing already means Auto when the route is an Auto pick.
  const offerAuto = !harness && !onOtherHarness && state.canStartOnAuto && !routeIsAutoPick && (decisionReady || state.autoModel);
  // Auto chooses only among models used automatically; with none it does not start, so it cannot be chosen (the
  // runtime's answer, runtime agents/auto-model/available.ts). A chat already on Auto keeps the choice it made.
  const autoUnavailable =
    purposes?.auto?.routable === false && !state.autoModel
      ? "Arc has no model to pick from yet. Allow one to be used automatically first."
      : undefined;

  // What a click highlights and Use applies. It opens on the chat's own
  // choice and goes back to it whenever that moves (a Use, or the server).
  // A harness chat's choice is always a model: the one its session runs, or its pick.
  const current: PickerChoice =
    harness && state.effectiveModel ? { kind: "model", ref: state.effectiveModel } : currentChoice(state);
  // Antigravity takes no model from an ordinary list by name, so it can be picked with none.
  const mayRunUnnamed = onOtherHarness && stagedRunOn === OWN_DEFAULT_HARNESS;
  const listKey = mayRunUnnamed ? OWN_DEFAULT_HARNESS : place;
  const currentKey = `${listKey}:${choiceKey(current)}`;
  // Another harness opens on the agent's own default, which Use then names: with none it would run unsaid.
  const opening: PickerChoice =
    onOtherHarness && !mayRunUnnamed && current.kind !== "model" && state.effectiveModel
      ? { kind: "model", ref: state.effectiveModel }
      : current;
  // Auto chose this chat's model: its pin is Auto's, so Auto shows as the chat's choice even once the chat has
  // started, when it can no longer be chosen afresh.
  const autoChose = current.kind === "auto" && state.chosenBy?.by === "auto" ? state.chosenBy : null;
  const [highlight, setHighlight] = useState<{ seed: string; choice: PickerChoice; lastModel: string | null }>({
    seed: currentKey,
    choice: opening,
    lastModel: null,
  });
  // Effort and Fast set here for the highlighted choice wait until Use applies
  // them: nothing reaches the chat before Use.
  const [effortEdit, setEffortEdit] = useState<{ ref: string; level?: string; fast?: boolean } | null>(null);
  const [runOnOpen, setRunOnOpen] = useState(false);
  let draft = highlight.choice;
  let activeEffortEdit = effortEdit;
  if (highlight.seed !== currentKey) {
    draft = opening;
    activeEffortEdit = null;
    // A row highlighted in another place's list is not this list's last one.
    const samePlace = highlight.seed.startsWith(`${listKey}:`);
    setHighlight({ seed: currentKey, choice: opening, lastModel: samePlace ? highlight.lastModel : null });
    if (effortEdit !== null) setEffortEdit(null);
  }
  const showLiveRunOn = Boolean(state.isNewChat) && !disableRunOn && runOnSlot === undefined;
  const onSignIn = showLiveRunOn && onAntigravitySignIn(state.agentId, stagedRunOn);
  // Auto is Arc's own: there it is no model named.
  if (onSignIn && draft.kind === "auto") draft = { kind: "routing" };
  // The exact id goes there, so a variant stored on Arc is not the row it folds into.
  // And the model shown can have answered in place of the chat's stored pick, which the next message still asks for:
  // choosing it, or a level for it, has to be sent as a pick.
  const shownIsNotSent = Boolean(
    harness?.pickSetAside && state.effectiveModel && harness.models.includes(state.effectiveModel),
  );
  const sameAsSent = (a: PickerChoice, b: PickerChoice) =>
    !shownIsNotSent && (onSignIn ? sameChoice(a, b) : sameModelOrFoldedChoice(a, b));
  /** A model or a group as its sign-in there bills it: on its plan, never on an account of Arc's. */
  const kindShown = (kind: AccountKind | undefined) => (onSignIn ? "subscription" : kind);
  const billedShown = (m: ModelChoice): ModelChoice =>
    onSignIn
      ? {
          ...m,
          billing: "in_your_plan",
          servedBy: undefined,
          ...(m.verdict ? { verdict: { ...m.verdict, billingPhrase: "in_your_plan" as const } } : {}),
        }
      : m;
  const eligibleEntry =
    draft.kind === "model" ? draft.ref : draft.kind === "routing" && !onSignIn ? (routingModel ?? undefined) : undefined;
  const eligibleHarnesses = useEligibleHarnesses({
    enabled: showLiveRunOn,
    entry: eligibleEntry,
    agentId: state.agentId ?? undefined,
    projectId: state.projectId ?? undefined,
    poolId: state.askPoolId ?? undefined,
    // A harness agent can run with no pool set (its harness's own list), so an answer without one is no failed read.
    requirePool: !usualHarness,
  });
  const runOnPool = eligibleHarnesses.data?.pool;
  if (eligibleHarnesses.data && runOnPool?.id !== answeredPoolId) setAnsweredPoolId(runOnPool?.id);
  // A harness's own model can pass the check for Arc, where nothing serves it: the chat would run on another one unsaid.
  const unlistedOnArc = place === "arc" && draft.kind === "model" && !rowOf(draft.ref);
  // With a harness picked, each model in view that it can't run is dimmed with the runtime's reason.
  const narrowsModels = showLiveRunOn && stagedRunOn !== "auto";
  const rowsInView = useRowsOnScreen(modelsRef, narrowsModels);
  // A harness refused with this model is asked about again without one: allowed then, only the model is in the way, so
  // it can still be picked and the list narrowed to what it runs.
  const refusedWithModel =
    showLiveRunOn && eligibleEntry
      ? PICKER_RUN_ON_HARNESSES.filter((id) =>
          eligibleHarnesses.data?.harnesses.some((row) => row.harness === id && !row.eligible),
        )
      : [];
  const answerFor = useHarnessAnswers({
    wanted: [...(refusedWithModel.length > 0 ? [NO_MODEL] : []), ...rowsInView],
    agentId: state.agentId ?? undefined,
    projectId: state.projectId ?? undefined,
    poolId: state.askPoolId ?? undefined,
  });
  const answerWithoutModel = answerFor(NO_MODEL);
  const needsAnswerWithoutModel = refusedWithModel.length > 0;
  const firstAnswerReady =
    showLiveRunOn && !eligibleHarnesses.loading && !eligibleHarnesses.error && eligibleHarnesses.data !== null;
  const secondAnswerReady = !needsAnswerWithoutModel || answerWithoutModel !== undefined;
  const bothRunOnAnswersReady = firstAnswerReady && secondAnswerReady;
  const runOnLoading = showLiveRunOn && !eligibleHarnesses.error && !bothRunOnAnswersReady;

  // Keep the last settled pair of answers on screen while an open menu reloads, and update once when both new answers
  // are in so rows never jump mid-reload or become pressable in a half-updated order.
  const [committedRunOn, setCommittedRunOn] = useState<{
    sourceData: EligibleHarnessesResponse;
    sourceNoModel: HarnessAnswer | undefined;
    antigravityDetail: string | undefined;
    rows: EligibleHarnessWireRow[];
    refusedForModel: ReadonlySet<string>;
  } | null>(null);

  let shownRunOn = committedRunOn;
  if (!showLiveRunOn || eligibleHarnesses.error) {
    shownRunOn = null;
    if (committedRunOn !== null) setCommittedRunOn(null);
  } else if (bothRunOnAnswersReady && eligibleHarnesses.data) {
    const usedNoModel = needsAnswerWithoutModel ? answerWithoutModel : undefined;
    if (
      committedRunOn === null ||
      committedRunOn.sourceData !== eligibleHarnesses.data ||
      committedRunOn.sourceNoModel !== usedNoModel ||
      committedRunOn.antigravityDetail !== eligibleHarnesses.antigravityDetail
    ) {
      const rowsWithoutModel = usedNoModel?.ok ? usedNoModel.harnesses : [];
      // Held for the quota of the coder's own model, which another model may not share: the model is in the way there too.
      const heldForOwnModel = (row: { eligible: boolean; code?: string }) =>
        !row.eligible && row.code === OWN_SIGN_IN_CODE.held;
      const nextRefusedForModel: ReadonlySet<string> = new Set([
        ...refusedWithModel.filter((id) =>
          rowsWithoutModel.some((row) => row.harness === id && (row.eligible || heldForOwnModel(row))),
        ),
        // With no model highlighted there is no second question: the first answer is already the one without a model.
        ...eligibleHarnesses.data.harnesses.filter(heldForOwnModel).map((row) => row.harness),
      ]);
      // A coder's own sign-in that stops every model is the reason to give, whichever model is highlighted.
      const nextRows = eligibleHarnesses.data.harnesses.map((row) => {
        if (row.eligible || nextRefusedForModel.has(row.harness)) return row;
        return rowsWithoutModel.find((other) => other.harness === row.harness && refusedOverOwnSignIn(other)) ?? row;
      });
      const nextCommitted = {
        sourceData: eligibleHarnesses.data,
        sourceNoModel: usedNoModel,
        antigravityDetail: eligibleHarnesses.antigravityDetail,
        rows: nextRows,
        refusedForModel: nextRefusedForModel,
      };
      shownRunOn = nextCommitted;
      setCommittedRunOn(nextCommitted);
    }
  }

  const shownRunOnData = shownRunOn?.sourceData ?? null;
  const shownRunOnPool = shownRunOnData?.pool;
  // Where an ordinary agent's chat starts with Run on left on Auto: a picked model's own place, else the agent's. With
  // Auto to choose the model, or no answer from the runtime, no place is named.
  const startPlace =
    draft.kind === "auto"
      ? undefined
      : draft.kind === "model"
        ? shownRunOnData?.pickedPlace
        : shownRunOnData?.usualPlace;
  const hasRunOnChange = showLiveRunOn && stagedRunOn !== currentRunOn;
  const stagedRunOnPending =
    showLiveRunOn &&
    stagedRunOn !== "auto" &&
    (runOnLoading || (!shownRunOnData && !eligibleHarnesses.error));
  const stagedRunOnRow =
    showLiveRunOn && stagedRunOn !== "auto"
      ? shownRunOn?.rows.find((row) => row.harness === stagedRunOn) ?? null
      : null;
  const stagedRunOnRefused =
    showLiveRunOn &&
    stagedRunOn !== "auto" &&
    !stagedRunOnPending &&
    Boolean(eligibleHarnesses.error || (shownRunOnData && (!stagedRunOnRow || !stagedRunOnRow.eligible)));
  const stagedRunOnRefusalReason =
    stagedRunOnRefused ? (eligibleHarnesses.error ?? stagedRunOnRow?.reason?.trim() ?? null) : null;
  const runOnRefusalOf = (ref: string): string | undefined => {
    const answer = narrowsModels ? answerFor(ref) : undefined;
    const row = answer?.ok ? answer.harnesses.find((item) => item.harness === stagedRunOn) : undefined;
    if (!row || row.eligible) return undefined;
    return localizeInstantsInText(row.reason?.trim() || `${runOnHarnessDisplayName(stagedRunOn)} can't run this model.`);
  };
  // Any model of the list shown, in view or not: the line this draws moves the rows, so going by the rows in view could
  // switch it on and off for ever.
  const listedModels = matches ? matches.map(({ model }) => model) : (shownFamily?.models ?? []);
  const modelsUnchecked =
    narrowsModels && listedModels.some((model) => answerFor(`${model.provider}/${model.id}`)?.ok === false);
  const choose = (choice: PickerChoice) =>
    setHighlight({
      seed: currentKey,
      choice,
      lastModel: choice.kind === "model" ? choice.ref : highlight.lastModel,
    });
  const effortRefOf = (choice: PickerChoice) =>
    onSignIn
      ? null
      : choice.kind === "model"
      ? choice.ref
      : // With no model named on another harness, a level has no model to go with.
        choice.kind === "routing" && !onOtherHarness
        ? routingModel ?? (sameModelOrFoldedChoice(choice, current) ? effectiveModel : null)
        : null;
  const draftIsCurrent = sameAsSent(draft, current);
  const effortRef = effortRefOf(draft);
  const edit = effortRef && activeEffortEdit?.ref === effortRef ? activeEffortEdit : null;
  const stagedCurrentLevel =
    draftIsCurrent && edit?.level !== undefined && edit.level !== state.level ? edit.level : undefined;
  // Auto picks the model of the chat's next turn: Auto itself until it has picked, or a route that is an Auto pick, which
  // can ask it again once the chat has no model of its own.
  const autoWillPick = (choice: PickerChoice) =>
    choice.kind === "auto" ? !autoChose : choice.kind === "routing" && state.routeAsksAuto;
  // Fast is set only where it does something and its cost can be named: not on a coding harness, which is never told of
  // it, and not where Auto will pick a model nobody has seen the cost for. What is on already can be turned off there.
  const onHarnessForSure = Boolean(harness) || (stagedRunOn !== "auto" && stagedRunOn !== "arc");
  const fastOffered = (choice: PickerChoice) =>
    !onHarnessForSure && (!autoWillPick(choice) || (sameModelOrFoldedChoice(choice, current) && state.fast));
  /** The Fast change set here for a choice, or undefined where Fast isn't offered. */
  const stagedFast = (choice: PickerChoice, pending: { fast?: boolean } | null) =>
    fastOffered(choice) ? pending?.fast : undefined;
  const draftFast = stagedFast(draft, edit);
  const stagedCurrentFast = draftIsCurrent && draftFast !== undefined && draftFast !== state.fast ? draftFast : undefined;
  const hasCurrentEffortChange = stagedCurrentLevel !== undefined || stagedCurrentFast !== undefined;
  const apply = (choice: PickerChoice) => {
    const ref = effortRefOf(choice);
    const pendingEdit = ref && activeEffortEdit?.ref === ref ? activeEffortEdit : null;
    const pendingFast = stagedFast(choice, pendingEdit);
    if (sameAsSent(choice, current)) {
      if (pendingEdit?.level !== undefined && pendingEdit.level !== state.level) {
        state.pickEffort(pendingEdit.level);
      }
      if (pendingFast !== undefined && pendingFast !== state.fast) state.setFast(pendingFast);
      return;
    }
    // Fast goes off with the model it was turned on for. A new chat leaves it out of its first message (ChatModelContext).
    const fast = pendingFast ?? (!state.isNewChat && state.chatFast && autoWillPick(choice) ? false : undefined);
    if (choice.kind === "auto") state.pickAuto();
    // The model and Fast go as one change, so a refused model never leaves the old one running fast.
    else if (
      state.pickModel(choice.kind === "model" ? choice.ref : null, rowOf, pendingEdit?.level, onSignIn, fast) !== "unchanged"
    ) {
      return;
    }
    if (fast !== undefined) state.setFast(fast);
  };
  /** Enter on a row, and the Use button: apply what is highlighted, then close. */
  const use = (choice: PickerChoice) => {
    if (narrowsModels && !sameModelOrFoldedChoice(choice, draft)) {
      // Enter on a row that isn't highlighted: it is applied once the runtime has said the harness runs it, and
      // highlighted until then, which checks it.
      const answer = choice.kind === "model" ? answerFor(choice.ref) : undefined;
      if (!answer?.ok || !answer.harnesses.some((row) => row.harness === stagedRunOn && row.eligible)) {
        choose(choice);
        return;
      }
    } else if (stagedRunOnRefused || stagedRunOnPending || unlistedOnArc) return;
    // The place first: going back to the usual one drops what was picked for another.
    if (hasRunOnChange) {
      state.pickRunOn?.(stagedRunOn === "auto" ? null : stagedRunOn);
    }
    const same = sameAsSent(choice, current);
    const ref = effortRefOf(choice);
    const pendingEdit = ref && activeEffortEdit?.ref === ref ? activeEffortEdit : null;
    const pendingFast = stagedFast(choice, pendingEdit);
    const hasPendingForCurrent =
      same &&
      ((pendingEdit?.level !== undefined && pendingEdit.level !== state.level) ||
        (pendingFast !== undefined && pendingFast !== state.fast));
    if (!same || hasPendingForCurrent) {
      if (!same) choose(choice);
      apply(choice);
      setEffortEdit(null);
    }
    onClose();
  };
  const nameOfRef = (ref: string) => {
    const row = rowOf(ref);
    if (row) return displayModelName(row);
    if (matchesModelRef(ref, effectiveModel)) return state.label;
    const [provider, id] = splitModelRef(ref);
    return displayModelName({ id: id ?? ref, provider: provider ?? undefined });
  };
  // A move to Your routing that carries an effort set here (from Auto, or on
  // the segment itself) says what Use will do, not what routing gives now.
  const routingEdit =
    draft.kind === "routing" && !draftIsCurrent && routingModel && activeEffortEdit?.ref === routingModel
      ? activeEffortEdit
      : null;
  const routingEditWords = routingEdit
    ? [
        routingEdit.level ? ` at ${effortName(routingEdit.level)}` : "",
        draftFast !== undefined ? `, Fast ${draftFast ? "on" : "off"}` : "",
      ].join("")
    : "";
  const currentEditDescription: ReactNode = hasCurrentEffortChange ? (
    stagedCurrentLevel !== undefined ? (
      <>
        Use to set <b className="font-semibold">{state.label}</b> to {effortName(stagedCurrentLevel)}
        {stagedCurrentFast !== undefined ? `, Fast ${stagedCurrentFast ? "on" : "off"}` : ""}.
      </>
    ) : (
      <>
        Use to turn Fast {stagedCurrentFast ? "on" : "off"} for <b className="font-semibold">{state.label}</b>.
      </>
    )
  ) : null;
  const runOnChangeDescription: ReactNode =
    hasRunOnChange && draftIsCurrent && !hasCurrentEffortChange ? (
      stagedRunOn === "auto" ? (
        <>
          Use to run this chat on <b className="font-semibold">Auto</b> (this agent&apos;s usual place).
        </>
      ) : (
        <>
          Use to run this chat on <b className="font-semibold">{runOnHarnessDisplayName(stagedRunOn)}</b>.
        </>
      )
    ) : null;
  const barDescription: ReactNode =
    stagedRunOnRefusalReason ? (
      localizeInstantsInText(stagedRunOnRefusalReason)
    ) : unlistedOnArc && error ? (
      "Arc's model list couldn't be loaded, so this model can't be checked."
    ) : unlistedOnArc && !loading && draft.kind === "model" ? (
      <>
        <b className="font-semibold">{nameOfRef(draft.ref)}</b> isn&apos;t in Arc&apos;s list. Choose a model from it.
      </>
    ) : onSignIn && draft.kind !== "model" ? (
      "The model is chosen when the chat starts."
    ) : onOtherHarness && draft.kind !== "model" ? (
      `Choose a model for ${runOnHarnessDisplayName(stagedRunOn)}.`
    ) : runOnChangeDescription ? (
      runOnChangeDescription
    ) : harnessName && draft.kind !== "model" ? (
      `${harnessName} uses its own default model.`
    ) : currentEditDescription ? (
      currentEditDescription
    ) : routingEdit && routingEditWords && routingLabel ? (
      <>
        Use to follow your routing: <b className="font-semibold">{routingLabel}</b>
        {routingEditWords}.
      </>
    ) : draft.kind === "model" && harness?.modelFixed && harnessName ? (
      <>
        <b className="font-semibold">{nameOfRef(draft.ref)}</b> answers every message in this chat: {harnessName} keeps
        the model a chat starts on, so start a new chat to use another.
      </>
    ) : draft.kind === "model" && draftIsCurrent && state.temporaryFallback?.active && state.temporaryFallback.pinGone ? (
      gonePinWords(state.temporaryFallback).bar
    ) : draft.kind === "model" ? (
      <>
        <b className="font-semibold">{nameOfRef(draft.ref)}</b> answers every message in this chat.
      </>
    ) : draft.kind === "auto" && autoChose ? (
      <>
        Arc picked <b className="font-semibold">{nameOfRef(state.activeModel ?? autoChose.model ?? "")}</b> for this
        chat from your first message
        {autoChose.route ? ` (route: ${autoChose.route})` : ""}.
      </>
    ) : draft.kind === "auto" ? (
      "Arc picks the best model for this chat from your first message."
    ) : autoChose && routingLabel ? (
      <>
        Your routing gives <b className="font-semibold">{routingLabel}</b> now. This chat uses what Arc picked instead.
      </>
    ) : routeIsAutoPick ? (
      "Arc picks the best model for each chat from your first message."
    ) : routingLabel ? (
      <>
        Your routing settings choose the model. Right now that is <b className="font-semibold">{routingLabel}</b>
        {state.activeModel === null && state.routeDecision && state.routeDecision.source !== "session_pin" ? ` (${state.routeDecision.label})` : ""}.
      </>
    ) : state.needsSelection || (state.ready && !routingModel) ? (
      "No model is available right now."
    ) : (
      "Your routing settings choose the model. It is not known yet."
    );
  const onBarChoose = (kind: PickerChoice["kind"]) => {
    if (kind === "model") {
      const firstLive = shownFamily
        ? splitSwitchedOff(shownFamily.models).live.find((m) => !m.servingRefusal)
        : undefined;
      const ref =
        highlight.lastModel ??
        (current.kind === "model" ? current.ref : null) ??
        // The chat's own pin (Auto's, when Auto chose) before what serves now, which a fallback can change.
        state.activeModel ??
        effectiveModel ??
        (firstLive ? `${firstLive.provider}/${firstLive.id}` : null);
      if (ref) choose({ kind: "model", ref });
    } else choose({ kind });
  };

  const now = Date.now();
  const factsFor = (m: ModelChoice) =>
    modelRowFacts(billedShown(m), {
      effectiveModel,
      activeModel,
      routingModel,
      currentRow,
      currentSessionTokens,
      now,
      ...(harness ? { harness: true } : {}),
    });

  const rowsFor = (list: { family: PickerFamily; model: ModelChoice }[], showProvider: boolean) => {
    const defaultStop =
      list.find(({ model }) => modelRowMatchesRef(model, effectiveModel))?.model ?? list[0]?.model;
    const stopKey = list.some(({ model }) => `${model.provider}/${model.id}` === modelStop)
      ? modelStop
      : defaultStop
        ? `${defaultStop.provider}/${defaultStop.id}`
        : null;
    return list.map(({ family, model }) => {
      const facts = factsFor(model);
      return (
        <ModelRow
          key={facts.fullId}
          model={billedShown(model)}
          facts={facts}
          accountKind={kindShown(accountKindOf(model.provider))}
          expanded={expanded === facts.fullId}
          onToggleExpanded={() => setExpanded((cur) => (cur === facts.fullId ? null : facts.fullId))}
          highlighted={draft.kind === "model" && modelRowMatchesRef(model, draft.ref)}
          onPick={() => choose({ kind: "model", ref: facts.fullId })}
          onApply={() => use({ kind: "model", ref: facts.fullId })}
          onCompact={
            onCompactRequest
              ? () => {
                  onClose();
                  onCompactRequest();
                }
              : undefined
          }
          onMoreDetails={() =>
            onMoreDetails(
              billedShown(model),
              kindShown(accountKindOf(model.provider)),
              family.offInArc ? { offInArc: true } : undefined,
            )
          }
          tabStop={facts.fullId === stopKey}
          onFocusItem={() => setModelStop(facts.fullId)}
          providerLogo={
            showProvider ? { logo: family.logo, providerId: family.logoId ?? family.id, label: family.label } : undefined
          }
          muted={!isCataloguedModel(model)}
          groupOffInArc={family.offInArc}
          runOnRefusal={runOnRefusalOf(facts.fullId)}
        />
      );
    });
  };

  const toggleSwitchedOff = (groupKey: string) =>
    setOpenSwitchedOff((cur) => {
      const next = new Set(cur);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });

  const renderSwitchedOffFold = (
    groupKey: string,
    items: { family: PickerFamily; model: ModelChoice }[],
    showProvider: boolean,
  ) => {
    if (items.length === 0) return null;
    const isOpen = openSwitchedOff.has(groupKey);
    const foldId = `switched-off-${groupKey}`;
    return (
      <>
        <button
          type="button"
          data-switched-off-toggle
          data-picker-item
          tabIndex={-1}
          aria-expanded={isOpen}
          aria-controls={foldId}
          title="Models switched off for chat or disabled in this pool"
          onClick={() => toggleSwitchedOff(groupKey)}
          className={cn(
            GROUP_LABEL,
            "mt-1 flex w-full items-center gap-1 rounded-[6px] text-left outline-none hover:text-foreground focus-visible:text-foreground",
          )}
        >
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 transition-transform motion-reduce:transition-none",
              isOpen && "rotate-90",
            )}
            aria-hidden
          />
          Switched off ({items.length})
        </button>
        {isOpen && (
          <div id={foldId} role="group" aria-label="Switched off" data-switched-off-models>
            {rowsFor(items, showProvider)}
          </div>
        )}
      </>
    );
  };

  let modelsBody;
  if (matches) {
    const liveMatches = matches.filter(({ model }) => splitSwitchedOff([model]).live.length > 0);
    const switchedOffMatches = matches.filter(({ model }) => splitSwitchedOff([model]).switchedOff.length > 0);
    modelsBody = (
      <>
        <div className={GROUP_LABEL}>
          {matches.length} matching
        </div>
        {rowsFor(liveMatches, true)}
        {renderSwitchedOffFold("__search__", switchedOffMatches, true)}
        {matches.length === 0 && <p className={cn("px-2 py-2 text-muted-foreground", TEXT_11)}>No model matches.</p>}
      </>
    );
  } else if (shownFamily) {
    // Switched-off models (off === true or verdict.enabled === false) are never
    // mixed into the live runnable list: they fold under "Switched off (N)".
    const { live, switchedOff } = splitSwitchedOff(shownFamily.models);
    // The catalogue's models first; the ones it doesn't know behind a "More models" fold, muted (Frank, 30 Nov).
    // A model in use (this chat's pick or pin, the routed model) is never folded.
    const inUse = (m: ModelChoice) =>
      [effectiveModel, activeModel, routingModel].some((ref) => modelRowMatchesRef(m, ref));
    const { main, folded } = splitUnclassified(live, inUse);
    const { agentic, nonAgentic } = splitByAgentic(main, routingModel);
    const kind = kindShown(shownFamily.accountKind);
    const foldOpen = openUnclassified.has(shownFamily.id);
    const foldId = `more-models-${shownFamily.id}`;
    modelsBody = (
      <>
        <div className={GROUP_LABEL}>
          {shownFamily.label}
          {shownFamily.via ? ` · via ${shownFamily.via}` : ""}
          {kind ? ` · ${ACCOUNT_KIND_LABELS[kind]}` : ""}
        </div>
        {live.length === 0 && switchedOff.length > 0 && (
          <p className={cn("px-2 py-1.5 text-muted-foreground", TEXT_11)}>
            No enabled models in this group.
          </p>
        )}
        {rowsFor(
          agentic.map((model) => ({ family: shownFamily, model })),
          false,
        )}
        {nonAgentic.length > 0 && (
          <>
            <div className={cn(GROUP_LABEL, agentic.length > 0 && "mt-1")}>Not agentic</div>
            {rowsFor(
              nonAgentic.map((model) => ({ family: shownFamily, model })),
              false,
            )}
          </>
        )}
        {folded.length > 0 && (
          <button
            type="button"
            data-unclassified-toggle
            // In the list's arrow-key path, as a row is: one tab stop per list.
            data-picker-item
            tabIndex={-1}
            aria-expanded={foldOpen}
            aria-controls={foldId}
            title={UNCLASSIFIED_MODELS.title}
            onClick={() =>
              setOpenUnclassified((cur) => {
                const next = new Set(cur);
                if (next.has(shownFamily.id)) next.delete(shownFamily.id);
                else next.add(shownFamily.id);
                return next;
              })
            }
            className={cn(GROUP_LABEL, "mt-1 flex w-full items-center gap-1 rounded-[6px] text-left outline-none hover:text-foreground focus-visible:text-foreground")}
          >
            <ChevronRight
              className={cn("h-3 w-3 shrink-0 transition-transform motion-reduce:transition-none", foldOpen && "rotate-90")}
              aria-hidden
            />
            {UNCLASSIFIED_MODELS.label} ({folded.length})
          </button>
        )}
        {folded.length > 0 && foldOpen && (
          <div id={foldId} role="group" aria-label={UNCLASSIFIED_MODELS.label} data-unclassified-models>
            {rowsFor(
              folded.map((model) => ({ family: shownFamily, model })),
              false,
            )}
          </div>
        )}
        {renderSwitchedOffFold(
          shownFamily.id,
          switchedOff.map((model) => ({ family: shownFamily, model })),
          false,
        )}
      </>
    );
  } else {
    const allOffInArc =
      !loading && !error && !harnessName && allAccountsOffInArc({ models: connected.models, providers });
    modelsBody = allOffInArc ? (
      <div className={cn("space-y-2 px-2 py-3 text-muted-foreground", TEXT_11)} data-empty-all-off-in-arc>
        <p>No models you can pick: every account is off in Arc</p>
        <Link
          to="/admin/accounts"
          onClick={onClose}
          className="inline-flex items-center rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          Open Accounts
        </Link>
      </div>
    ) : (
      <p className={cn("px-2 py-2 text-muted-foreground", TEXT_11)}>
        {loading
          ? "Loading models…"
          : error
            ? "The models could not be loaded."
            : harnessName
              ? `No models to choose from for ${harnessName} in this chat.`
              : "No connected models."}
      </p>
    );
  }

  // A failed check never passes for "it runs them all". Use still checks the highlighted model by itself.
  const uncheckedLine = modelsUnchecked ? (
    <p role="status" data-run-on-unchecked className={cn("px-2 py-1.5 text-muted-foreground", TEXT_11)}>
      Couldn&apos;t check which of these models {runOnHarnessDisplayName(stagedRunOn)} can run.
    </p>
  ) : null;

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    } else if (e.key === "ArrowDown") {
      if (focusTabStop(modelsRef.current)) e.preventDefault();
    }
  };
  const onProvidersKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const vertical = !stacked;
    const prev = vertical ? "ArrowUp" : "ArrowLeft";
    const next = vertical ? "ArrowDown" : "ArrowRight";
    let handled = false;
    if (e.key === next) handled = focusSibling(providersRef.current, document.activeElement, 1);
    else if (e.key === prev) handled = focusSibling(providersRef.current, document.activeElement, -1);
    else if (e.key === "Home") handled = focusSibling(providersRef.current, null, "first");
    else if (e.key === "End") handled = focusSibling(providersRef.current, null, "last");
    else if (vertical && e.key === "ArrowRight") handled = focusTabStop(modelsRef.current);
    else if (!vertical && e.key === "ArrowDown") handled = focusTabStop(modelsRef.current);
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const onModelsKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    let handled = false;
    if (e.key === "ArrowDown") handled = focusSibling(modelsRef.current, document.activeElement, 1);
    else if (e.key === "ArrowUp") handled = focusSibling(modelsRef.current, document.activeElement, -1);
    else if (e.key === "Home") handled = focusSibling(modelsRef.current, null, "first");
    else if (e.key === "End") handled = focusSibling(modelsRef.current, null, "last");
    else if (e.key === "ArrowLeft" && !stacked) handled = focusTabStop(providersRef.current);
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const shownId = matches ? null : shownFamily?.id ?? null;
  // The current provider (in search results, the one holding the model in
  // use) and, outside a search, the row of the model in use, kept in view: on
  // open, after a pick, and whenever a list changes size. The last matters on
  // open, since Radix caps the panel to the room above the composer only
  // after its first layout (a ResizeObserver reports the first size when it
  // starts observing, and each change after). Without it a provider past the
  // fourth pill, or low in a capped column, opened out of view while the list
  // was headed with its name.
  const revealId = shownId ?? holderFamilyId;
  const revealModel = shownId !== null;
  useLayoutEffect(() => {
    const providerList = providersRef.current;
    const modelList = modelsRef.current;
    const reveal = () => {
      const provider = [...(providerList?.querySelectorAll<HTMLElement>("[data-provider]") ?? [])].find(
        (item) => item.dataset.provider === revealId,
      );
      if (providerList && provider) revealWithin(providerList, provider);
      const model = revealModel ? modelList?.querySelector<HTMLElement>("[data-model-row][data-selected]") : null;
      if (modelList && model) revealWithin(modelList, model);
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    if (providerList) observer.observe(providerList);
    if (modelList) observer.observe(modelList);
    return () => observer.disconnect();
  }, [effectiveModel, modelsRef, providersRef, revealId, revealModel]);
  const providerTabStop = providerStop && visibleFamilies.some((f) => f.id === providerStop) ? providerStop : shownId ?? visibleFamilies[0]?.id;
  const providerItems = visibleFamilies.map((family) => {
    const accountKind = kindShown(family.accountKind);
    const holds = family.id === holderFamilyId;
    const current = family.id === shownId;
    return (
      <button
        key={family.id}
        type="button"
        data-picker-item
        data-provider={family.id}
        aria-current={current ? "true" : undefined}
        tabIndex={family.id === providerTabStop ? 0 : -1}
        onFocus={() => {
          setProviderStop(family.id);
          if (!q) setChosenFamily(family.id);
        }}
        onClick={() => {
          setChosenFamily(family.id);
          setQuery("");
        }}
        className={cn(ROW_BASE, "gap-[9px]", stacked && PILL, current ? ROW_CURRENT : ROW_HOVER)}
      >
        {stacked && pillReach}
        <ProviderLogo logo={family.logo} providerId={family.logoId ?? family.id} label={family.label} />
        {family.via ? (
          <span className="flex min-w-0 flex-1 flex-col leading-tight" data-router-group>
            <span className="truncate">{family.label}</span>
            <span className={cn("truncate text-muted-foreground", TEXT_11)}>via {family.via}</span>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate">{family.label}</span>
        )}
        {((!stacked && accountKind) || family.offInArc) && (
          <span className="flex shrink-0 items-center gap-1">
            {!stacked && accountKind && (
              <span title={accountKindTitle(accountKind)} className={cn(CHIP_BASE, CHIP_NEUTRAL)}>
                {ACCOUNT_SHORT[accountKind]}
              </span>
            )}
            {family.offInArc && (
              <span
                data-group-off-in-arc
                title="The placed account for this group is switched off in Arc. Turn it back on in Admin → Accounts & Pools."
                className={cn(CHIP_BASE, availabilityToneClasses("intent"))}
              >
                Off in Arc
              </span>
            )}
          </span>
        )}
        {holds && <Check className={cn("h-4 w-4 shrink-0", OK_TEXT)} strokeWidth={2} aria-label="holds the model in use" />}
      </button>
    );
  });

  // A run that fell back onto an account that bills says so (T-01ba3cb8b672).
  const fallbackBilling = state.fallback ? servedBillingNote(state.fallback.active, connected.allModels ?? connected.models) : undefined;
  const fallbackVia = state.fallback ? sameModelServedVia(state.fallback.selected, state.fallback.active) : undefined;
  const warn = state.fallback ? (
    <div className={cn(WARN_LINE, "mx-0.5 mb-1.5 mt-0.5")} role="status">
      <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
      <span>
        Selected <b className="font-semibold">{state.fallback.selectedLabel}</b>, running on{" "}
        <b className="font-semibold">{state.fallback.activeLabel}</b>
        {fallbackVia ? ` via ${fallbackVia}` : ""}
        {fallbackBilling ? ` (${fallbackBilling})` : ""}
        {state.fallback.reason ? `: ${state.fallback.reason}` : ""}. Pick a model to switch for good.
      </span>
    </div>
  ) : null;

  const search = (
    <label className={SEARCH_FIELD}>
      <span aria-hidden className={cn(TOUCH_REACH, "inset-x-0 -inset-y-1.5")} />
      <Search className="h-4 w-4 shrink-0" aria-hidden />
      <input
        ref={searchRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onSearchKeyDown}
        placeholder="Choose a model or search"
        aria-label="Search all models"
        // Positioned, so it paints over the touch reach and a tap still
        // places the caret.
        className="relative min-w-0 flex-1 border-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
      />
    </label>
  );

  // Every effort and Fast change stages in `effortEdit` until Use applies it:
  // a highlighted choice the chat is not on yet shows ITS effort (levels,
  // recommended level, Fast), while the choice the chat is on keeps the chat's
  // current level until staged.
  const drafting = !draftIsCurrent && draft.kind !== "auto";
  const rowForEffort = (ref: string) => rowOf(ref) ?? (matchesModelRef(ref, effectiveModel) ? state.current : null);
  const draftRow = drafting && effortRef ? rowForEffort(effortRef) : null;
  const stageCurrentEdit = (ref: string | null, change: { level?: string; fast?: boolean }) => {
    if (!ref) return;
    setEffortEdit((prev) => {
      const base = prev?.ref === ref ? prev : null;
      const nextLevel = change.level !== undefined ? change.level : base?.level;
      const nextFast = change.fast !== undefined ? change.fast : base?.fast;
      const level = nextLevel !== undefined && nextLevel !== state.level ? nextLevel : undefined;
      const fast = nextFast !== undefined && nextFast !== state.fast ? nextFast : undefined;
      return level === undefined && fast === undefined ? null : { ref, level, fast };
    });
  };
  // Auto sets the model and its effort, so an effort set while Auto is
  // highlighted cannot go with it: the highlight moves to Your routing, even
  // when routing gives another model than the one Auto picked (the operator's
  // ruling, T-ca78baf884a5), and the level goes with it, snapped to the
  // nearest level the routed model has, drafted until Use.
  const leaveAuto = (change: { level?: string; fast?: boolean }) => {
    // Fast can't go to a route that asks Auto again, so it goes with the model Auto picked, as this chat's own.
    const next: PickerChoice =
      change.fast !== undefined && state.routeAsksAuto && effectiveModel
        ? { kind: "model", ref: effectiveModel }
        : { kind: "routing" };
    choose(next);
    const ref = effortRefOf(next);
    const same = sameChoice(next, current);
    const spec = ref ? (rowForEffort(ref)?.effort ?? (same ? state.spec : undefined)) : undefined;
    if (!ref || !spec) return;
    const level = change.level !== undefined ? clampEffortToSpec(change.level, spec) : undefined;
    const fast = change.fast !== undefined && spec.toggles?.fast === true ? change.fast : undefined;
    if (same) {
      stageCurrentEdit(ref, { level, fast });
      return;
    }
    setEffortEdit({ ref, level, fast });
  };
  const onAuto = draft.kind === "auto";
  /** The cost beside the Fast switch; undefined hides both. */
  const fastCostFor = (provider: string | null | undefined) =>
    fastOffered(draft) ? fastModeCostLine(provider, providers) : undefined;
  // A harness chat's levels are the chat's for each model (lib/harness-chat-models.ts), not the catalogue row's.
  const draftSpec = drafting && effortRef ? (harness ? harnessEffortSpec(harness, effortRef) : draftRow?.effort) : undefined;
  const draftShown = harness ? draftSpec !== undefined : draftRow != null;
  const rawHarness = harness?.readAs ?? harness;
  const routeReadable =
    rawHarness !== undefined && rawHarness.source !== "unreadable" && rawHarness.routeUnreadable !== true;
  const effort =
    drafting && effortRef && draftShown ? (
      <EffortControl
        modelName={draftRow ? displayModelName(draftRow) : nameOfRef(effortRef)}
        spec={draftSpec}
        level={edit?.level ?? state.levelOn(effortRef, draftRow ?? undefined)}
        routeLevel={state.routeLevelFor(effortRef)}
        harnessName={harnessName ?? undefined}
        fast={edit?.fast ?? state.chatFast}
        fastCost={fastCostFor(draftRow?.provider ?? splitModelRef(effortRef)[0])}
        pendingApply={false}
        onPick={(level) => setEffortEdit({ ref: effortRef, level, fast: edit?.fast })}
        onFast={(on) => setEffortEdit({ ref: effortRef, level: edit?.level, fast: on })}
      />
    ) : drafting || !effectiveModel || Boolean(state.temporaryFallback?.pinGone) ? null : (
      <EffortControl
        modelName={state.label}
        spec={state.spec}
        level={stagedCurrentLevel ?? state.level}
        routeLevel={state.routeLevel}
        harnessName={routeReadable ? (harnessName ?? undefined) : undefined}
        fast={stagedCurrentFast ?? state.fast}
        fastCost={fastCostFor(state.current?.provider ?? splitModelRef(effectiveModel)[0])}
        pendingApply={state.pendingApply}
        onPick={
          onAuto
            ? (level) => leaveAuto({ level })
            : (level) => stageCurrentEdit(effortRef ?? effectiveModel, { level })
        }
        onFast={
          onAuto
            ? (on) => leaveAuto({ fast: on })
            : (on) => stageCurrentEdit(effortRef ?? effectiveModel, { fast: on })
        }
      />
    );

  const addProvider = !q && !harness ? (
    <Link
      to="/admin/accounts"
      onClick={onClose}
      title="Admin, Accounts & Pools: connect another account with a model provider"
      className={cn(
        ROW_BASE,
        ROW_HOVER,
        "gap-[9px] text-muted-foreground hover:text-foreground",
        stacked ? PILL : "mt-0.5",
      )}
    >
      {stacked && pillReach}
      <Plus className="h-4 w-4 shrink-0" aria-hidden />
      <span className="truncate">Add an account</span>
    </Link>
  ) : null;

  // No title: the search field's placeholder says what the modal is for, and
  // the dialog is named by the picker (aria-label on the content, with a
  // title for Radix to find, out of sight).
  const header = (
    <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-4">
      <DialogTitle className="sr-only">Choose a model</DialogTitle>
      <DialogDescription className="sr-only">
        Highlight a model, then press Use to switch this chat to it.
      </DialogDescription>
      {search}
      <DialogClose
        aria-label="Close"
        className="relative grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span aria-hidden className={cn(TOUCH_REACH, "-inset-1.5")} />
        <X className="h-4 w-4" aria-hidden />
      </DialogClose>
    </div>
  );

  const canUse =
    !stagedRunOnRefused &&
    !stagedRunOnPending &&
    !unlistedOnArc &&
    (!onOtherHarness || mayRunUnnamed || draft.kind === "model") &&
    (!draftIsCurrent || hasCurrentEffortChange || hasRunOnChange);
  const bar = (
    <ModelUseBar
      draft={draft}
      offerAuto={!onSignIn && (offerAuto || autoChose !== null)}
      segments={!harness && (!onOtherHarness || mayRunUnnamed)}
      unnamedLabel={onSignIn ? "Its choice" : undefined}
      autoUnavailable={autoChose ? undefined : autoUnavailable}
      description={barDescription}
      canUse={canUse}
      inUse={!canUse && !stagedRunOnRefused && !stagedRunOnPending && !unlistedOnArc && !(draftIsCurrent && state.temporaryFallback?.pinGone) && Boolean(effectiveModel || state.autoModel || harnessName)}
      onChoose={onBarChoose}
      onUse={() => use(draft)}
    />
  );

  const runOnSection =
    runOnSlot !== undefined ? (
      runOnSlot
    ) : showLiveRunOn ? (
      <RunOnPickerSection
        // On Arc the chat's routing pool pays, so another one the start is checked against is not named.
        data={
          shownRunOn && {
            ...shownRunOn.sourceData,
            harnesses: shownRunOn.rows,
            ...(place === "arc" && shownRunOnPool?.id !== (state.poolId ?? DEFAULT_POOL_ID) ? { pool: undefined } : {}),
          }
        }
        loading={runOnLoading}
        error={eligibleHarnesses.error}
        refusedForModel={shownRunOn?.refusedForModel}
        poolApplies={shownRunOnPool !== undefined}
        usualPlace={usualHarness ? acpHarnessDisplayName(usualHarness.harness) : startPlace && runOnHarnessDisplayName(startPlace)}
        antigravityDetail={harnessOfAgent(state.agentId) === "antigravity" ? undefined : shownRunOn?.antigravityDetail}
        showHostWarning={!usualHarness}
        value={stagedRunOn}
        open={runOnOpen}
        onToggleOpen={() => {
          if (!runOnOpen && !bothRunOnAnswersReady) setCommittedRunOn(null);
          setRunOnOpen((cur) => !cur);
        }}
        onChange={(next) => {
          setRunOnHighlight({ seed: currentRunOn, value: next });
          onStageRunOn?.(next);
        }}
        compact={stacked}
      />
    ) : harnessChatKey && state.agentId && !state.isNewChat ? (
      <RunningOnSection
        sessionKey={harnessChatKey}
        agentId={state.agentId}
        harness={harness}
        onNewChat={
          onNewChat
            ? () => {
                onClose();
                onNewChat();
              }
            : undefined
        }
        compact={stacked}
      />
    ) : null;

  // A harness chat shows effort only where its harness and the model take a level (lib/harness-chat-models.ts).
  const harnessEffortShown = harness ? (drafting ? draftSpec !== undefined : state.spec !== undefined) : true;
  const effortArea =
    onSignIn || !harnessEffortShown || (onOtherHarness && draft.kind !== "model") || (state.autoModel && !drafting) || !effort ? null : <div className="shrink-0">{effort}</div>;

  // When Run on is expanded inside the modal, let the model list yield slightly below 200px so
  // EffortControl's slider labels and note stay visible without clipping on a 1280×800 laptop.
  const runOnExpanded = Boolean(runOnSection) && (runOnOpen || runOnSlot !== undefined);
  const lists = stacked ? (
    // The providers a row of 34px pills over the list (the mock under
    // 700px). The strip's 4px top padding stands in for the divider's bottom
    // margin, so a pill's touch reach stays inside the scroller.
    <div
      className={cn(
        "grid flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-1.5",
        runOnExpanded ? "min-h-[120px]" : "min-h-[170px]",
      )}
    >
      <div
        ref={providersRef}
        role="group"
        aria-label="Providers"
        onKeyDown={onProvidersKeyDown}
        className={cn("flex gap-1 overflow-x-auto pb-1 pr-0.5 pt-1", FAINT_SCROLL)}
      >
        {providerItems}
        {addProvider}
      </div>
      <div
        ref={modelsRef}
        role="group"
        aria-label={matches ? "Matching models" : `${shownFamily?.label ?? ""} models`}
        onKeyDown={onModelsKeyDown}
        className={cn("min-h-0 overflow-y-auto", FAINT_SCROLL)}
      >
        {uncheckedLine}
        {modelsBody}
      </div>
    </div>
  ) : (
    <div
      className={cn(
        "grid flex-1 grid-cols-[220px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-1.5",
        runOnExpanded ? "min-h-[150px]" : "min-h-[200px]",
      )}
    >
      <div
        ref={providersRef}
        role="group"
        aria-label="Providers"
        onKeyDown={onProvidersKeyDown}
        className={cn("min-h-0 overflow-y-auto pr-0.5", FAINT_SCROLL)}
      >
        <div className={GROUP_LABEL}>Providers</div>
        {providerItems}
        {addProvider}
      </div>
      <div
        ref={modelsRef}
        role="group"
        aria-label={matches ? "Matching models" : `${shownFamily?.label ?? ""} models`}
        onKeyDown={onModelsKeyDown}
        className={cn("min-h-0 overflow-auto border-l border-input pl-1.5", FAINT_SCROLL)}
      >
        {uncheckedLine}
        {modelsBody}
      </div>
    </div>
  );

  return (
    <div
      data-model-picker-panel={stacked ? "stacked" : "columns"}
      className="flex min-h-0 w-full flex-1 flex-col leading-[1.45]"
    >
      {header}
      <div aria-hidden className="mx-4 mb-1 h-px shrink-0 bg-input" />
      {/* Notices and the model list scroll if room runs out; Effort stays pinned
          below the list so slider labels and its description line never clip out
          of sight when Run on is open on a 1280×800 laptop. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3">
        <ChatModelNotices state={state} className="mx-0.5 mb-1.5 mt-0.5" />
        {warn}
        {lists}
      </div>
      {effortArea ? <div className="shrink-0 px-3">{effortArea}</div> : null}
      {runOnSection}
      {bar}
    </div>
  );
}
