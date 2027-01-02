import { useCallback, useMemo, useSyncExternalStore } from "react";
import { getModelCatalogRevision, subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { useChatModelOptional, type ModelFallbackNotice } from "@/contexts/ChatModelContext";
import {
  formatModelRefLabel,
  sanitizeUiModelLabel,
  type ModelRefusalNotice,
  type RepinNotice,
  type RouteDecisionInfo,
  type TemporaryFallbackNotice,
} from "@/lib/chatModelNotices";
import type { ModelChosenBy } from "@/lib/modelChosenBy";
import {
  splitModelRef,
  useSingleModelLookup,
  type ModelChoice,
  type ModelEffortSpec,
} from "@/monitors/hooks";
import { displayModelName, stripEffortFromModelName } from "@/components/modelProviders";
import { modelRowMatchesRef, resolveEffortVariantRef } from "@/lib/foldedModelRef";
import { onAntigravitySignIn } from "@/lib/harness-agents";
import {
  harnessChatPlace,
  harnessEffortOn,
  harnessEffortSpec,
  harnessFallbackModel,
  harnessPickerRefs,
  type HarnessChatModels,
  type HarnessChatPlace,
} from "@/lib/harness-chat-models";
import {
  chatEffortFor,
  effortOnSwitch,
  effortShape,
  triggerEffortText,
  type EffortShape,
} from "@/lib/effort";
import { billingCostLabel, servedAccountBilling } from "@/lib/billingPhrase";

/**
 * Everything the composer's model and effort picker shows about the chat's
 * current choice, derived in ONE place from `ChatModelContext` plus one
 * catalogue lookup of the effective model.
 *
 * The two old pickers each did this for themselves: two lookups of the same
 * model (the model chip keyed on its draft, the effort chip on the effective
 * model), two readiness gates, two formulas for the level (the rows snapped
 * the chat's level, the chip guessed from the route's primary even for a
 * pinned model). The composer's own readiness gate and fit window read from
 * here too.
 *
 * Live updates arrive through the inputs: the context re-resolves the route
 * on every model-choice revision and takes the chat's settings from
 * `useChatSync` (patch replies, `sessions.changed`, fallback frames), and the
 * lookup re-reads on every revision (gateway/modelCatalogRevision.ts). Nothing
 * here subscribes to a gateway event itself.
 */
export interface ModelEffortState {
  /** `provider/model` the chat runs (pin, else what routing gives it). */
  effectiveModel: string | null;
  /** The chat's stored pin, or null when it follows routing. */
  activeModel: string | null;
  /** The model the gateway has confirmed for the current turn, or null. While a queued switch waits for the turn to end, this stays on the model still serving that turn. */
  confirmedModel?: string | null;
  /** What following routing gives this chat. */
  routingModel: string | null;
  /** Where a harness agent's new chat runs; its harness's own models apply only in the usual place. */
  place?: HarnessChatPlace;
  /**
   * The pool to ask the runtime about Run on with. A harness agent's start settles its own pool, which can differ from
   * the one Arc's routing gives, so for one it is only a pool picked for this chat, which its first message carries;
   * null leaves the pool to the runtime.
   */
  askPoolId?: string | null;
  /** A new chat sent to Antigravity with no model named: the start settles one, not Arc's routing. */
  modelUnnamed?: boolean;
  /** Active account pool id for this chat (from `routing.test` `route.poolId`), or null for default/unknown. */
  poolId?: string | null;
  /** The effective model's catalogue row (`models.get`), once known. */
  current: ModelChoice | null;
  /** The route has answered and the row lookup has settled: the label is
   *  final and the controls can show. */
  ready: boolean;
  /** True once this chat's own settings (and pool route) are known: always true for an unstarted chat whose pool route succeeded, and true for a started chat once `chat.activity` has been read. */
  chatSettingsRead?: boolean;
  /** The effective model's display name. */
  label: string;
  spec: ModelEffortSpec | undefined;
  shape: EffortShape;
  /** The level the chat runs at on the effective model, or null. */
  level: string | null;
  /** The trigger's effort words (B55), or null to show the name alone. */
  effortText: string | null;
  /** The level this chat's route sets for the effective model, if any: a
   *  chain entry's own level (`provider/model[high]`), never a level an
   *  effort default gives it. Tagged "Set by your route" and marked on the
   *  bar. */
  routeLevel: string | null;
  /** Fast mode is on AND the effective model has it. Never while a new chat is on Auto: its first message leaves Fast
   *  out (ChatModelContext), since nobody has seen the cost of the model Auto will pick. */
  fast: boolean;
  /** The chat's own Fast switch, whatever its model: it stays on through a change of model, so a model with Fast that is
   *  picked next runs fast. Off on a coding harness, where it does nothing. */
  chatFast: boolean;
  /** A settings change waits for the next turn. */
  pendingApply: boolean;
  /** "Selected X, running on Y", with display names, or null. */
  fallback: (ModelFallbackNotice & { selectedLabel: string; activeLabel: string }) | null;
  /** Per-turn temporary fallback while keeping the session pin intact. */
  temporaryFallback?: (TemporaryFallbackNotice & { pinnedLabel: string; fallbackLabel: string }) | null;
  /** Authoritative route decision explaining which model will run and why. */
  routeDecision?: RouteDecisionInfo | null;
  /** One-time notice when a disabled/removed pin was repinned to an enabled default. */
  repinNotice?: (RepinNotice & { oldLabel: string; newLabel: string }) | null;
  /** Dismiss the active repin notice. */
  dismissRepinNotice?: () => void;
  /** Structured soft refusal from sessions.patch (`payload.modelRefused`). */
  modelRefusal?: ModelRefusalNotice | null;
  /** Dismiss the active refusal notice. */
  dismissModelRefusal?: () => void;
  /**
   * "Pay per use" while the model serving the chat (the fallback's while one serves, else the chat's own) bills for
   * each use, from its `models.get` billing phrase; absent otherwise. A turn never bills silently (T-01ba3cb8b672).
   */
  servedBilling?: string;
  /** The level the route sets for any model (entry levels only), for rows
   *  and the effort area. */
  routeLevelFor: (ref: string) => string | null;
  /** The level the chat would run at on another model (B53 keep rule). */
  levelOn: (ref: string, row: ModelChoice | undefined) => string | null;
  /**
   * Pick a model, or null to follow routing (the picker's Use applies a
   * highlighted choice; it never offers the pinned model again, since the
   * bar's Use is grey for it, and "Your routing" is the way to un-pin).
   * Keeps the operator's gestures:
   * picking the model a queued change already shows retracts the change,
   * and a level the chat chose rides
   * along when the new model has it, while a model without it takes its own
   * and the chosen level comes off the draft or the waiting change (B53).
   * `rowOf` finds a model's row in the caller's list; its name and effort
   * spec stand in until the new model's own lookup answers. Returns what
   * happened.
   */
  pickModel: (
    ref: string | null,
    rowOf: (ref: string) => ModelChoice | undefined,
    /** A level the operator set in the picker for this model: it goes with the
     *  switch in place of the one the keep rule would carry. */
    effort?: string,
    /** Name the model as picked, not a variant of it for a level. */
    plain?: boolean,
    /** Fast turned on or off for this model: it goes in the same change, so a refused model leaves it out. Not sent on
     *  "unchanged". */
    fast?: boolean,
  ) => "retracted" | "unpinned" | "pinned" | "unchanged";
  pickEffort: (level: string) => void;
  setFast: (on: boolean) => void;
  /** A new chat set to Auto: its first message asks the decision model for
   *  the model and effort, so the trigger reads "Auto" until then. */
  autoModel: boolean;
  /** Nothing routable can serve and the chat has no pin: the trigger reads "Select a model" and sending waits for a pick. */
  needsSelection: boolean;
  /** The chat has not started, so it can be set to Auto. */
  canStartOnAuto: boolean;
  /** True while the chat has not started yet (enables start-time Run on selection). */
  isNewChat?: boolean;
  /** The agent this chat is with, when known. */
  agentId?: string | null;
  /** Concrete project scope for a blank new chat, if any. */
  projectId?: string | null;
  /** Start-time Run on harness pick for a new chat (`arc`, `claude`, `codex`, `antigravity`), or null for Auto. */
  runOn?: string | null;
  /** Choose which harness runs this new chat (null clears back to Auto). */
  pickRunOn?: (harness: string | null) => void;
  /** This chat's route is an Auto pick and the chat has not started: Follow routing means Auto. */
  routeIsAutoPick: boolean;
  /** The chat's route is an Auto pick, started or not: without a pin the chat asks Auto once, and Auto may pick another
   *  model than the one routing gives. Whether a started chat has asked already isn't known here. */
  routeAsksAuto: boolean;
  /** Set this new chat to Auto. */
  pickAuto: () => void;
  /** What chose the model the chat shows, from the runtime's records: the
   *  chat's own for a pin (who pinned it, Auto with its route, the move to a
   *  plan), routing.test's for a chat that follows routing (a rule, the
   *  agent's models, the default order). A pick of this tab is the
   *  operator's. Null while the chat is on Auto and has not chosen, or when
   *  the runtime does not say. */
  chosenBy: ModelChosenBy | null;
}

/** The model-choice revision as React state, for a reader that keys a
 *  re-read on it (the picker's provider order). */
export function useModelCatalogRevision(): number {
  return useSyncExternalStore(subscribeModelCatalogRevision, getModelCatalogRevision, getModelCatalogRevision);
}

/** A row's `provider/id` matched against a ref that may be bare. */
export function matchesModelRef(fullId: string, ref: string | null): boolean {
  if (!ref) return false;
  if (fullId === ref) return true;
  return !ref.includes("/") && fullId.slice(fullId.indexOf("/") + 1) === ref;
}

/** The bare id off a `provider/model` ref, for compact display. */
export function bareModelId(ref: string): string {
  const idx = ref.indexOf("/");
  return idx >= 0 ? ref.slice(idx + 1) : ref;
}

/**
 * The model just picked from the picker's list: its ref, display name and
 * effort spec. The panel stays open after a pick, and until the new model's
 * own `models.get` answers, this stands in for its row, so the controls stay
 * revealed (not hidden and inert under the open popover), the trigger names
 * the row as the list does, and the effort area keeps its shape instead of
 * reading "no effort settings" for a round trip.
 *
 * It is module state, not hook state, because the composer runs its own
 * `useModelEffortState` for the reveal gate and the fit window beside the
 * picker's: both must see the pick in the same commit. A row's name and spec
 * belong to the model, not the chat, so one slot matched by ref serves every
 * chat; it is read only while that ref's lookup has not settled.
 */
interface PickedModel {
  ref: string;
  label: string;
  spec: ModelEffortSpec | undefined;
  effortVariants?: Record<string, string>;
  foldedIds?: string[];
}

let pickedModel: PickedModel | null = null;
const pickedModelListeners = new Set<() => void>();

function rememberPickedModel(next: PickedModel | null): void {
  pickedModel = next;
  for (const listener of pickedModelListeners) listener();
}

function subscribePickedModel(listener: () => void): () => void {
  pickedModelListeners.add(listener);
  return () => {
    pickedModelListeners.delete(listener);
  };
}

function getPickedModel(): PickedModel | null {
  return pickedModel;
}

/**
 * A harness chat's effort picked in this tab, held against the list it was picked from: the runtime writes it at
 * once, and the list read after that names it, so it stands only until the list is read again. Module state, as the
 * picked model is, so the composer's instance and the picker's agree.
 */
let pickedHarnessEffort: { models: HarnessChatModels; level: string } | null = null;
const pickedHarnessEffortListeners = new Set<() => void>();

function rememberPickedHarnessEffort(next: { models: HarnessChatModels; level: string } | null): void {
  pickedHarnessEffort = next;
  for (const listener of pickedHarnessEffortListeners) listener();
}

function subscribePickedHarnessEffort(listener: () => void): () => void {
  pickedHarnessEffortListeners.add(listener);
  return () => {
    pickedHarnessEffortListeners.delete(listener);
  };
}

function getPickedHarnessEffort(): { models: HarnessChatModels; level: string } | null {
  return pickedHarnessEffort;
}

function labelFor(row: ModelChoice | null, ref: string | null): string {
  if (row) return displayModelName(row);
  if (!ref) return "Model";
  const [provider, id] = splitModelRef(ref);
  return displayModelName({ id: id ?? ref, provider: provider ?? undefined });
}

/** What chose the model the chat shows (ModelEffortState.chosenBy). */
export function chosenByFor(params: {
  autoModel: boolean;
  activeModel: string | null;
  session: { pin: string | null; chosenBy: ModelChosenBy } | null;
  routed: ModelChosenBy | null;
}): ModelChosenBy | null {
  const { activeModel, session } = params;
  if (params.autoModel) return null;
  if (activeModel !== null) {
    // The server's record describes the server's pin; a model picked in this
    // tab, shown or waiting for the turn, is the operator's own. A change of
    // effort or Fast waiting for the turn leaves the model, and its record, as
    // it was.
    return session?.pin === activeModel ? session.chosenBy : { by: "you" };
  }
  // Following routing: Auto's record when the operator's route for the work
  // served it, else what the router says chose.
  return (session?.pin === null ? session.chosenBy : null) ?? params.routed;
}

/**
 * `harness`: the chat runs on a coding harness (lib/harness-chat-models.ts).
 * Its model is the chat's own pick, else what its session runs, else the
 * agent's default, never what Arc's routing gives a chat: a harness reaches
 * its models through its own account. For a started chat
 * `useStartedHarnessChat` has settled which of them it is. Its effort is the
 * levels the model takes in that chat (`harness.efforts`, in the harness's own
 * words), at the chat's own level, else the agent's default; Fast, Auto, fallbacks and the route's
 * levels are Arc's own and do not apply, so they read as absent.
 *
 * A harness agent's new chat with another place under Run on reads as an
 * ordinary chat instead. `stagedRunOn`: a place highlighted in the picker and
 * not applied yet, read in place of the chat's own.
 */
export function useModelEffortState(
  usualHarness?: HarnessChatModels | null,
  stagedRunOn?: string,
): ModelEffortState | null {
  const chat = useChatModelOptional();
  // What routing gives the chat is read for the highlighted place too: on Arc it can be another model and payer.
  const ctx = useMemo(
    () => (chat?.routeAt && stagedRunOn !== undefined ? { ...chat, ...chat.routeAt(stagedRunOn) } : chat),
    [chat, stagedRunOn],
  );
  const isNewChat = ctx?.isChatStarted?.() === false;
  const appliedPlace = harnessChatPlace(usualHarness, ctx?.runOn, isNewChat);
  const place = harnessChatPlace(usualHarness, stagedRunOn ?? ctx?.runOn, isNewChat);
  const harness = place === "usual" ? usualHarness : null;
  const onHarness = harness != null;
  // Back at the usual place, a model picked for another one stays only if the harness lists it, and a level or Auto
  // picked there does not come along.
  const comingBack = onHarness && appliedPlace !== "usual";
  // A started chat's stored pick that isn't what it runs is none (`useStartedHarnessChat`).
  const chatPick = harness?.pickSetAside ? null : (ctx?.activeModel ?? null);
  const activeModel =
    comingBack && chatPick && !harnessPickerRefs(harness, harnessFallbackModel(harness)).includes(chatPick)
      ? null
      : chatPick;
  // Auto chooses this chat's model: set on the new chat, or its route is an
  // Auto pick and the new chat has no model of its own yet.
  const autoModel =
    !onHarness &&
    place !== "other" &&
    (ctx?.autoModel === true ||
      (ctx?.routeIsAutoPick === true && ctx.activeModel === null && ctx.isChatStarted?.() === false));
  // Another harness with no model named runs the agent's own default too, never what Arc's routing gives.
  const harnessModel = harnessFallbackModel(usualHarness);
  const effectiveModel =
    onHarness || place === "other" ? (activeModel ?? harnessModel) : (ctx?.effectiveModel ?? null);
  // A harness chat's own effort: one picked in this tab, a new chat's pick waiting for its first message, else the
  // runtime's.
  const pickedEffort = useSyncExternalStore(
    subscribePickedHarnessEffort,
    getPickedHarnessEffort,
    getPickedHarnessEffort,
  );
  const harnessOwnEffort = !onHarness
    ? null
    : ((pickedEffort && !comingBack && pickedEffort.models === (harness?.readAs ?? harness) ? pickedEffort.level : null) ??
      (!comingBack && ctx?.isChatStarted?.() === false && ctx.activeEffortIsOverride === true ? ctx.activeEffort : null) ??
      harness?.effort ??
      null);
  const chatPoolId = onHarness || place === "other" ? null : (ctx?.poolId ?? null);
  const askPoolId = (usualHarness ? ctx?.poolDraft?.poolId : ctx?.poolId) ?? null;
  const [provider, modelId] = splitModelRef(effectiveModel);
  const lookup = useSingleModelLookup(provider, modelId, chatPoolId);
  const fallbackNotice = ctx?.modelFallback ?? null;
  const [fbProvider, fbModelId] = splitModelRef(fallbackNotice?.active ?? null);
  const fallbackLookup = useSingleModelLookup(fbProvider, fbModelId, chatPoolId);
  const tempFallbackNotice = ctx?.temporaryFallback?.active ? ctx.temporaryFallback : null;
  const [tempFbProvider, tempFbModelId] = splitModelRef(tempFallbackNotice?.fallbackModel || null);
  const tempFallbackLookup = useSingleModelLookup(tempFbProvider, tempFbModelId, chatPoolId);
  const repinRaw = ctx?.repinNotice ?? null;
  const [repinOldProvider, repinOldId] = splitModelRef(repinRaw?.oldModel ?? null);
  const [repinNewProvider, repinNewId] = splitModelRef(repinRaw?.newModel ?? null);
  const repinOldLookup = useSingleModelLookup(repinOldProvider, repinOldId, chatPoolId);
  const repinNewLookup = useSingleModelLookup(repinNewProvider, repinNewId, chatPoolId);

  const routeThinking = ctx?.routeThinking ?? null;
  const routedEntryEfforts = ctx?.routedEntryEfforts ?? null;
  // The level the route's own chain entry sets for a model: the session's
  // route first (`routeThinking` holds entry levels only), else routing.test's
  // rows, but only those the entry tier set. The other rows are the effort
  // defaults resolved for the model, and an Effort tab or agent default must
  // not read as "Set by your route".
  const routeLevelFor = useCallback(
    (ref: string): string | null => {
      const sessionLevel = routeThinking?.[ref];
      if (sessionLevel) return sessionLevel;
      const row = routedEntryEfforts?.[ref];
      return row?.source === "entry" ? row.level : null;
    },
    [routeThinking, routedEntryEfforts],
  );
  // Where a model lands before the gateway answers for it: the route's own
  // level, else whatever the ladder resolves for it with no chat input,
  // defaults included (#721: a pinned model's agent default, not a guess).
  const landingLevelFor = useCallback(
    (ref: string): string | null => routeThinking?.[ref] ?? routedEntryEfforts?.[ref]?.level ?? null,
    [routeThinking, routedEntryEfforts],
  );

  const activeEffort = ctx?.activeEffort ?? null;
  const activeEffortIsOverride = ctx?.activeEffortIsOverride ?? null;
  // The session's resolved level describes the model the gateway has
  // confirmed; while a pick of this tab waits (optimistic, or queued for the
  // turn boundary) it describes the previous one.
  const effortDescribesEffective = (ctx?.activeModel ?? null) === (ctx?.confirmedModel ?? null);
  // The model just picked from the list stands in for its row until the new
  // model's own lookup answers (PickedModel above).
  const picked = useSyncExternalStore(subscribePickedModel, getPickedModel, getPickedModel);
  const current = lookup.model;
  const interim = !current && !lookup.settled && picked && picked.ref === effectiveModel ? picked : null;
  const decisionEffective = ctx?.routeDecision?.effectiveModel;
  const decisionMatchesEffective =
    decisionEffective &&
    `${decisionEffective.provider}/${decisionEffective.model}` === effectiveModel &&
    decisionEffective.label;
  const label = sanitizeUiModelLabel(
    stripEffortFromModelName(
      current
        ? labelFor(current, effectiveModel)
        : interim
          ? interim.label
          : decisionMatchesEffective
            ? decisionEffective.label!
            : labelFor(null, effectiveModel),
    ),
  );
  const spec = current?.effort ?? interim?.spec;
  const activeEffortVariants = current?.effortVariants ?? interim?.effortVariants;
  const levelFor = useCallback(
    (ref: string, rowSpec: ModelEffortSpec | undefined, configuredEffort: string | null | undefined): string | null =>
      chatEffortFor({
        spec: rowSpec,
        activeEffort,
        activeEffortIsOverride,
        effortDescribesModel:
          effortDescribesEffective &&
          (ref === effectiveModel || (current != null && modelRowMatchesRef(current, ref))),
        routeLevel: landingLevelFor(ref),
        configuredEffort,
      }),
    [activeEffort, activeEffortIsOverride, current, effectiveModel, effortDescribesEffective, landingLevelFor],
  );
  const levelOn = useCallback(
    (ref: string, row: ModelChoice | undefined): string | null =>
      levelFor(ref, row?.effort, row?.configuredEffort),
    [levelFor],
  );
  const level = effectiveModel
    ? levelFor(effectiveModel, spec, current?.configuredEffort)
    : null;

  const selectModel = ctx?.selectModel;
  const selectEffort = ctx?.selectEffort;
  const selectFast = ctx?.selectFast;
  const cancelQueuedModelChange = ctx?.cancelQueuedModelChange;
  const routingModel = onHarness ? harnessModel : place === "other" ? null : (ctx?.routingModel ?? null);
  const pickModel = useCallback<ModelEffortState["pickModel"]>(
    (ref, rowOf, effort, plain, fast) => {
      if (!selectModel) return "unchanged";
      // The model and its level go as one change (B53): the chosen level
      // when the new model has it, else none, so a chosen level still waiting
      // comes off the request rather than being clamped onto the new model.
      // For a folded effort-variant row, dispatch the Option A sibling id for
      // the chosen/landing level so the router runs the right id without clamping.
      const switchTo = (next: string | null, nextRef: string | null) => {
        const nextRow = nextRef ? rowOf(nextRef) : undefined;
        const chosenEffort = onHarness ? effort : (effort ?? effortOnSwitch(activeEffort, activeEffortIsOverride, nextRow?.effort));
        const targetLevel = chosenEffort ?? nextRow?.effort?.default;
        const dispatchModel =
          next !== null && nextRow && !onHarness && !plain
            ? resolveEffortVariantRef(nextRow, targetLevel, next)
            : next;
        const rememberedRef = dispatchModel ?? nextRef;
        // Before the switch, so the render that moves the chat to the new
        // model already finds its row, in every instance.
        rememberPickedModel(
          rememberedRef && nextRow
            ? {
                ref: rememberedRef,
                label: displayModelName(nextRow),
                spec: nextRow.effort,
                ...(nextRow.effortVariants ? { effortVariants: nextRow.effortVariants } : {}),
                ...(nextRow.foldedIds ? { foldedIds: nextRow.foldedIds } : {}),
              }
            : null,
        );
        // A harness chat's switch names a level only when one was set for the new model in the picker; with none,
        // the runtime puts it on the agent's default where the model takes it.
        if (onHarness && effort && harness) {
          rememberPickedHarnessEffort({ models: harness.readAs ?? harness, level: effort });
        }
        harness?.onPick?.(dispatchModel);
        // A level goes with a named model: another harness that chooses its own may not take it.
        const effortSent = place === "other" && dispatchModel === null ? null : chosenEffort;
        // A coding harness is never told of Fast.
        if (fast === undefined || onHarness) selectModel(dispatchModel, effortSent);
        else selectModel(dispatchModel, effortSent, fast);
      };
      const follow = (): "unpinned" | "unchanged" => {
        // A new chat on Auto has no pin, but following routing still takes Auto off.
        if (activeModel === null && !autoModel) return "unchanged";
        switchTo(null, routingModel);
        return "unpinned";
      };
      if (ref === null) return follow();
      // Clicking the model a queued change shows means "forget it", not
      // "queue a second change": retract the row and put the picker back.
      // A model shown in place of the stored pick is no queued change, so choosing it is a pick. So is choosing it with
      // a Fast change of its own.
      if (fast === undefined && !harness?.pickSetAside && matchesModelRef(ref, effectiveModel) && cancelQueuedModelChange?.()) {
        return "retracted";
      }
      switchTo(ref, ref);
      return "pinned";
    },
    [
      activeEffort,
      activeEffortIsOverride,
      activeModel,
      autoModel,
      cancelQueuedModelChange,
      effectiveModel,
      harness,
      onHarness,
      place,
      routingModel,
      selectModel,
    ],
  );

  const fallback = useMemo(() => {
    if (!fallbackNotice) return null;
    return {
      ...fallbackNotice,
      selectedLabel:
        fallbackNotice.selected === effectiveModel ? label : labelFor(null, fallbackNotice.selected),
      activeLabel: labelFor(fallbackLookup.model, fallbackNotice.active),
    };
  }, [effectiveModel, fallbackLookup.model, fallbackNotice, label]);

  const temporaryFallback = useMemo(() => {
    if (!tempFallbackNotice) return null;
    return {
      ...tempFallbackNotice,
      pinnedLabel:
        tempFallbackNotice.pinnedModel === effectiveModel
          ? label
          : formatModelRefLabel(tempFallbackNotice.pinnedModel),
      fallbackLabel: !tempFallbackNotice.fallbackModel
        ? ""
        : tempFallbackLookup.model
          ? sanitizeUiModelLabel(displayModelName(tempFallbackLookup.model))
          : formatModelRefLabel(tempFallbackNotice.fallbackModel),
    };
  }, [effectiveModel, label, tempFallbackLookup.model, tempFallbackNotice]);

  const repinNotice = useMemo(() => {
    if (!repinRaw) return null;
    if (
      repinNewProvider?.toLowerCase() === "player-one-trial" &&
      repinNewLookup.settled &&
      (!repinNewLookup.model || repinNewLookup.model.verdict?.reason === "not_connected")
    ) {
      return null;
    }
    return {
      ...repinRaw,
      oldLabel: repinOldLookup.model
        ? sanitizeUiModelLabel(displayModelName(repinOldLookup.model))
        : formatModelRefLabel(repinRaw.oldModel),
      newLabel: repinNewLookup.model
        ? sanitizeUiModelLabel(displayModelName(repinNewLookup.model))
        : formatModelRefLabel(repinRaw.newModel),
    };
  }, [repinNewLookup.model, repinNewLookup.settled, repinNewProvider, repinOldLookup.model, repinRaw]);

  if (!ctx) return null;
  const onSignIn = isNewChat && onAntigravitySignIn(ctx.agentId, ctx.runOn);
  const pickRunOn = (next: string | null) => {
    const toSignIn = onAntigravitySignIn(ctx.agentId, next);
    if (toSignIn) {
      // Auto is Arc's own. A level stays for a way back to Arc: the first message leaves it out (ChatModelContext).
      if (ctx.autoModel) selectModel?.(null);
    } else if (comingBack || (place === "other" && !activeModel)) {
      // To another harness with no model named, a level or Auto picked elsewhere does not come along either.
      rememberPickedHarnessEffort(null);
      selectModel?.(activeModel, null);
    }
    ctx.selectRunOn?.(next);
  };
  if (onHarness) {
    const harnessSpec = harnessEffortSpec(harness, effectiveModel);
    const harnessLevel = harnessEffortOn(harness, effectiveModel, harnessOwnEffort);
    return {
      effectiveModel,
      activeModel,
      confirmedModel: ctx.confirmedModel ?? null,
      routingModel,
      place,
      askPoolId,
      poolId: ctx.poolId ?? null,
      current,
      ready: !modelId || lookup.settled || interim !== null,
      chatSettingsRead: false,
      label,
      spec: harnessSpec,
      shape: effortShape(harnessSpec),
      level: harnessLevel,
      effortText: triggerEffortText(harnessSpec, harnessLevel),
      routeLevel: null,
      fast: false,
      chatFast: false,
      pendingApply: ctx.pendingApply,
      fallback: null,
      routeLevelFor: () => null,
      // Another model starts on the agent's default, else its own starting level, where the runtime names those
      // (a harness on its own sign-in): a switch with no level puts the chat there (runtime `write.ts`).
      levelOn: (ref) =>
        harnessEffortOn(
          harness,
          ref,
          (ref === effectiveModel && !harness?.pickSetAside) || !harness?.defaultEfforts ? harnessOwnEffort : null,
        ),
      pickModel,
      pickEffort: (next) => {
        if (harness) rememberPickedHarnessEffort({ models: harness.readAs ?? harness, level: next });
        selectEffort?.(next);
      },
      setFast: () => {},
      autoModel: false,
      needsSelection: false,
      canStartOnAuto: false,
      isNewChat,
      agentId: ctx.agentId ?? null,
      projectId: ctx.blankChatProjectId ?? null,
      runOn: ctx.runOn ?? null,
      pickRunOn,
      routeIsAutoPick: false,
      routeAsksAuto: false,
      pickAuto: () => {},
      chosenBy: null,
    };
  }
  const shape = effortShape(spec);
  // A coding harness is never told of Fast, so the chat's switch counts only for a chat that runs on Arc: by the place
  // highlighted under Run on, applied or not, so a chat on its way back to Arc shows what it will do there.
  const runsAt = stagedRunOn ?? ctx.runOn;
  const chatFast =
    ctx.activeFast === true && (!isNewChat || !runsAt || runsAt === "auto" || runsAt === "arc");
  const gonePin = tempFallbackNotice?.pinGone === true;
  const effortText = autoModel || onSignIn || gonePin ? null : triggerEffortText(spec, level);
  return {
    effectiveModel,
    activeModel,
    confirmedModel: ctx.confirmedModel ?? null,
    routingModel,
    place,
    askPoolId,
    poolId: chatPoolId,
    current,
    ready: ctx.modelReady && (!modelId || lookup.settled || interim !== null || Boolean(decisionMatchesEffective)),
    chatSettingsRead: !ctx.poolRouteFailed && (isNewChat || ctx.sessionSettingsRead === true),
    label: autoModel ? "Auto" : label,
    spec,
    shape,
    level,
    effortText,
    routeLevel: effectiveModel ? routeLevelFor(effectiveModel) : null,
    modelUnnamed: onSignIn && activeModel === null,
    fast: !autoModel && chatFast && spec?.toggles?.fast === true,
    chatFast,
    pendingApply: ctx.pendingApply,
    fallback,
    temporaryFallback,
    routeDecision:
      !autoModel && effectiveModel && ctx.routeDecision && ctx.routeDecision.source !== "auto"
        ? ctx.routeDecision
        : null,
    repinNotice,
    dismissRepinNotice: () => ctx.dismissRepinNotice?.(),
    modelRefusal: ctx.modelRefusal ?? null,
    dismissModelRefusal: () => ctx.dismissModelRefusal?.(),
    // Another harness runs on a pool of its own, which this chat's route doesn't know.
    ...(place === "other" || onSignIn || (!fallback && !effectiveModel)
      ? {}
      : servedBillingField(
          fallback ? fallbackLookup.model : gonePin ? tempFallbackLookup.model : lookup.model,
          servedAccountBilling(fallback ? fbProvider : gonePin ? tempFbProvider : provider, fallback ? fbModelId : gonePin ? tempFbModelId : modelId, ctx.accountBilling),
        )),
    routeLevelFor,
    levelOn,
    pickModel,
    pickEffort: (next) => {
      const targetId = activeEffortVariants?.[next];
      if (targetId && provider && targetId !== modelId && selectModel) {
        const nextRef = `${provider}/${targetId}`;
        rememberPickedModel({
          ref: nextRef,
          label,
          spec,
          ...(activeEffortVariants ? { effortVariants: activeEffortVariants } : {}),
          ...(current?.foldedIds ?? interim?.foldedIds ? { foldedIds: current?.foldedIds ?? interim?.foldedIds } : {}),
        });
        selectModel(nextRef, next);
        return;
      }
      selectEffort?.(next);
    },
    setFast: (on) => selectFast?.(on),
    autoModel,
    needsSelection: place !== "other" && !onSignIn && ctx.needsModelSelection === true && activeModel === null,
    canStartOnAuto: isNewChat,
    isNewChat,
    agentId: ctx.agentId ?? null,
    projectId: ctx.blankChatProjectId ?? null,
    runOn: ctx.runOn ?? null,
    pickRunOn,
    routeIsAutoPick: place !== "other" && ctx.routeIsAutoPick === true && isNewChat,
    routeAsksAuto: place !== "other" && ctx.routeIsAutoPick === true,
    pickAuto: () => ctx.selectAuto?.(),
    chosenBy: effectiveModel
      ? chosenByFor({
          autoModel,
          activeModel,
          session: ctx.sessionChosenBy ?? null,
          routed: ctx.routedChosenBy ?? null,
        })
      : null,
  };
}

/**
 * The chip's note: how the account serving the chat bills when the chat names one for the model's provider
 * (chat.activity `accountBilling`), else how the model bills on its provider (`models.get`). A provider with a plan
 * sign-in and a key reads as in-plan on its own, so a turn that moved onto the key is told by its account
 * (T-cbf778d4a8f4).
 */
function servedBillingField(
  model: { billing?: unknown } | null | undefined,
  accountBilling: string | undefined,
): { servedBilling?: string } {
  const servedBilling = billingCostLabel(accountBilling ?? model?.billing);
  return servedBilling ? { servedBilling } : {};
}
