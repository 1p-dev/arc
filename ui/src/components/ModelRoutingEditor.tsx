import { modelKey as buildModelKey } from "@/lib/modelKey";
import { useState, useCallback, useEffect, useMemo, type ReactNode } from "react";
import {
  Loader2, Plus, Check, RotateCcw, TriangleAlert,
} from "lucide-react";
import { ModelCapabilityBadges, NOT_AGENTIC_INFO } from "@/components/ModelCapabilityBadges";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { TriangleAlert as RouteWarnIcon } from "lucide-react";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ProviderLogo } from "@/components/ProviderLogo";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { collapseProviderRows, displayModelName, providerRow, resolveProviderFamily } from "@/components/modelProviders";
import { accountKindFor, chainEntryAccountKind } from "@/lib/providerAccountKind";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import type { ModelConfig } from "@/components/model-routing";
import type { RoutingUnavailableModel } from "@/gateway/routing";
import { RoutableLists } from "@/components/RoutableLists";
import {
  CHAIN_ENTRY_THINKING_LEVELS,
  formatChainEntry,
  isChainEntryThinkingLevel,
  splitTrailingThinkingLevel,
} from "@/lib/chainEntry";
import { clampEffortToSpec, effortLabel } from "@/lib/effort";
import {
  availabilityToneClasses,
  nearestAvailabilityDeadline,
  resolveChainEntryState,
  UNAVAILABLE_CONFIG_ROW_CLASSES,
} from "@/lib/modelAvailability";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { KEPT_OUT_NOTE } from "@/lib/notRoutable";
import { newlyRefusedKeys, type ChainKind } from "@/lib/routableChainPlace";
import { Button } from "@/components/ui/button";

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface ModelRoutingEditorProps {
  /** Current ordered model list (primary first, then fallbacks). */
  modelList: string[];
  /** Called when the list changes. */
  onChange: (list: string[]) => void;
  /** All available models from the runtime. */
  connectedModels: ModelChoice[];
  /** Connected provider metadata. */
  connectedProviders?: ProviderMeta[];
  /** Whether a save is in progress. */
  saving?: boolean;
  /** Whether to show Apply/Discard buttons (managed externally if false). */
  showActions?: boolean;
  /** Callback when Apply is clicked. Only used if showActions is true. */
  onApply?: () => void;
  /** Callback when Discard is clicked. Only used if showActions is true. */
  onDiscard?: () => void;
  /** Whether there are unsaved changes. Only used if showActions is true. */
  isDirty?: boolean;
  /** Compact mode for inline use (smaller padding, no card wrapper). */
  compact?: boolean;
  /** Label shown above the list. Defaults to "Model Routing". */
  label?: string;
  /** Subtitle shown below the label. */
  subtitle?: string;
  /**
   * Role this chain serves (Model Router role, e.g. "tool-use", "coding",
   * "passthrough"). Rows whose model is graded limited/unsupported for the
   * role get a red warning label so weak models can live in the curated
   * catalogue without being routed at work they are bad at.
   */
  role?: string;
  /**
   * routing_unavailable flags from `routing.get`: models the router's compiler
   * SKIPS wherever they appear. A matching row gets a pill naming WHY -- red
   * "Ignored" when the operator ignored it, amber "Unavailable" when the
   * provider or catalogue dropped it -- because without one a chain can
   * silently shrink and an operator only finds out when a provider cooldown
   * has nothing to fail over to. A flag is the ONLY trigger: the old
   * "resolves to no connected model" heuristic was removed (it false-positived
   * on alias/bare-id entries the runtime resolves fine).
   */
  unavailableModels?: RoutingUnavailableModel[];
  /**
   * The page section's own header in place of `label` and `subtitle` (the
   * agent page's Settings, Models): it is handed the "Add model" button to
   * place in its row. Apply and Discard then take the toolbar size.
   */
  header?: (controls: { addModel: ReactNode }) => ReactNode;
  /**
   * What the chain is. `default` (the Agent Models default chain): every row is
   * picked automatically, so none may be a not-routable model. `rule` (a rule's
   * or an agent's chain, the default here): the first row is a choice on
   * purpose and may be one; the rest are fallbacks and may not
   * (lib/routableChainPlace.ts, which the runtime's routing.set enforces too).
   */
  chainKind?: ChainKind;
  /**
   * The models the operator keeps out of automatic use (`provider/model`
   * keys). Given, the lower Not routable list is drawn under the chain and a
   * row moves between the two lists; leave it out and the lower list is hidden.
   */
  notRoutableModels?: string[];
  /**
   * Put a model in, or take it out of, the Not routable list. Resolves true
   * when it was written (the page shows the failure itself). Given, a refused
   * model gets a "Make it routable" button, and the lower list can move rows.
   */
  onSetNotRoutable?: (modelKey: string, notRoutable: boolean) => Promise<boolean>;
}

export function ModelRoutingEditor({
  modelList,
  onChange,
  connectedModels,
  connectedProviders,
  saving = false,
  showActions = false,
  onApply,
  onDiscard,
  isDirty = false,
  compact = false,
  label = "Model Routing",
  subtitle = "Primary model first, then fallbacks in order.",
  role,
  unavailableModels,
  header,
  chainKind = "rule",
  notRoutableModels,
  onSetNotRoutable,
}: ModelRoutingEditorProps) {
  const [showPicker, setShowPicker] = useState(false);
  // Models a change would have put where this chain refuses them, shown with the way on.
  const [refusal, setRefusal] = useState<{ keys: string[]; next: string[] } | null>(null);
  // A write of the Not routable list is in flight: the lists wait for it.
  const [movingNotRoutable, setMovingNotRoutable] = useState(false);
  // Row whose full information modal is open (Info button on each row).
  const [infoModelId, setInfoModelId] = useState<string | null>(null);

  // --- Drag state ---
  // Pointer-driven, so reordering works by finger as well as mouse, and the
  // rows stay scrollable on touch (a `draggable` row swallows touch scroll on
  // iOS Safari). Only the grip is wired up. See useReorderDrag.

  // An entry is `provider/model[level]` (lib/chainEntry.ts): the level is the
  // entry's own and rides with it; every lookup against the catalogue uses the
  // bare ref, and the level is written back through the same grammar.
  const bareRef = (id: string) => splitTrailingThinkingLevel(id).ref;

  // The model key of a chain entry: the catalogue row it resolves to, else the ref as written.
  const keyOf = useCallback(
    (raw: string) => {
      const ref = splitTrailingThinkingLevel(raw).ref;
      const m = connectedModels.find((c) => buildModelKey(c.provider, c.id) === ref || c.id === ref);
      return m ? buildModelKey(m.provider, m.id) : ref;
    },
    [connectedModels],
  );

  // Every model kept out of automatic use: the operator's list, and what
  // models.list marks at the model level (so a rule's or an agent's editor,
  // which is not handed the list, refuses the same models).
  const notRoutableSet = useMemo(
    () =>
      new Set([
        ...(notRoutableModels ?? []),
        ...connectedModels.filter((m) => m.notRoutable?.level === "model").map((m) => buildModelKey(m.provider, m.id)),
      ]),
    [notRoutableModels, connectedModels],
  );

  // The one gate for a change to the chain's models: add, reorder. A model the
  // chain may not hold where it would land is not added; the notice says so.
  const commit = useCallback(
    (next: string[]) => {
      const refusedKeys = newlyRefusedKeys(chainKind, modelList.map(keyOf), next.map(keyOf), notRoutableSet);
      if (refusedKeys.length > 0) {
        setRefusal({ keys: refusedKeys, next });
        return;
      }
      setRefusal(null);
      onChange(next);
    },
    [chainKind, modelList, keyOf, notRoutableSet, onChange],
  );

  const handlePickerSelect = useCallback((modelId: string) => {
    // Uniqueness by RESOLVED model, not raw string: "provider/id" and a bare
    // "id" naming the same catalogue row must not coexist in one chain.
    if (!modelList.some((existing) => keyOf(existing) === keyOf(modelId))) {
      commit([...modelList, modelId]);
    }
    setShowPicker(false);
  }, [modelList, commit, keyOf]);

  const handleRemoveModel = useCallback((modelId: string) => {
    onChange(modelList.filter((id) => id !== modelId));
  }, [modelList, onChange]);

  // "Make it routable" on a refused model: take it out of the Not routable
  // list first (the runtime's write gate reads it), then add what was refused.
  const makeRoutableAndApply = async () => {
    if (!onSetNotRoutable || !refusal) return;
    const { keys, next } = refusal;
    setMovingNotRoutable(true);
    let ok = true;
    for (const key of keys) {
      ok = (await onSetNotRoutable(key, false)) && ok;
    }
    setMovingNotRoutable(false);
    if (!ok) return;
    setRefusal(null);
    onChange(next);
  };

  // A row moved between the two lists: write the list FIRST, and the chain only
  // once that landed, so a failed write leaves both exactly as they were. A
  // model coming up is cleared from the list before it joins the chain (the
  // write gate refuses a chain that names one still in it).
  const handleListsChange = async (
    next: { routable: { raw: string }[]; notRoutable: { raw: string }[] },
    change: { kind: "reorder" | "move"; from: { list: string }; to: { list: string; index: number } },
  ) => {
    if (change.kind === "reorder") {
      // The lower list has no order that decides anything.
      if (change.from.list === "routable") commit(next.routable.map((row) => row.raw));
      return;
    }
    if (!onSetNotRoutable) return;
    const goingDown = change.to.list === "notRoutable";
    const moved = goingDown ? next.notRoutable[change.to.index] : next.routable[change.to.index];
    if (!moved) return;
    setMovingNotRoutable(true);
    const ok = await onSetNotRoutable(keyOf(moved.raw), goingDown);
    setMovingNotRoutable(false);
    if (!ok) return;
    setRefusal(null);
    onChange(next.routable.map((row) => row.raw));
  };

  // One row per entry, keyed by the bare ref so a changed level keeps the row.
  const rows = useMemo(
    () => modelList.map((raw) => ({ id: bareRef(raw), raw })),
    [modelList],
  );
  // The lower list: one row per not-routable model. The id is its own, so a
  // model that is also in the chain keeps two distinct rows.
  const lowerRows = useMemo(
    () => (notRoutableModels ? notRoutableModels.map((key) => ({ id: `not-routable:${key}`, raw: key })) : undefined),
    [notRoutableModels],
  );

  // Label resolver
  const resolveLabel = (raw: string): string => {
    const id = bareRef(raw);
    const m = connectedModels.find((m) => buildModelKey(m.provider, m.id) === id || m.id === id);
    if (m) return displayModelName(m);
    return id.split("/").pop() ?? id;
  };

  // Capability grade of a row's model for the chain's serving role. Absent
  // capabilities or an undeclared role = unknown = no badge (same leniency
  // the runtime applies).
  const resolveRoleGrade = (raw: string): "limited" | "unsupported" | undefined => {
    if (!role) return undefined;
    const id = bareRef(raw);
    const m = connectedModels.find((m) => buildModelKey(m.provider, m.id) === id || m.id === id);
    const grade = m?.capabilities?.[role];
    return grade === "limited" || grade === "unsupported" ? grade : undefined;
  };

  // Capability + usage markers are shown on EVERY routing list regardless of
  // the chain's role -- routing chains drive agentic work by default, so the
  // explicit Agentic / Not-Agentic grade (and relative cost) belongs on each
  // row, never inferred from a blank.
  const resolveModel = (raw: string) => {
    const id = bareRef(raw);
    return connectedModels.find((m) => buildModelKey(m.provider, m.id) === id || m.id === id);
  };

  // Everything to show beside this row -- the routing store's compile-skip
  // flag and the account/provider availability -- from the ONE derivation the
  // Default tab's summary banner also counts through, so a count above the
  // list can never disagree with the rows in it.
  const resolveEntryState = (raw: string) =>
    resolveChainEntryState({ ref: bareRef(raw), models: connectedModels, flags: unavailableModels, now: Date.now() });

  const resolveProvider = (raw: string): string | undefined => {
    const parts = bareRef(raw).split("/");
    return parts.length >= 2 ? parts[0] : undefined;
  };

  // The kind of account behind each row ("API", "Subscription" or
  // "Included"): the pinned account's own for an entry that names one
  // (`provider/model@profile`), else the provider's most telling
  // onboard.status row, the same row the model pickers label and rank by.
  const providerRows = useMemo(() => collapseProviderRows(connectedProviders), [connectedProviders]);
  const accountKindOf = (provider: string | undefined) =>
    provider ? accountKindFor(providerRow(providerRows, provider)) : undefined;
  const entryAccountKind = (raw: string) =>
    chainEntryAccountKind(raw, { models: connectedModels, rows: connectedProviders });

  // Timed windows expire by read-side derivation only (no runtime event):
  // one timer on the nearest deadline re-renders so a lapsed cooldown or
  // timed disable does not show as standing indefinitely.
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const deadline = nearestAvailabilityDeadline(
      connectedModels.map((m) => m.availability),
      Date.now(),
    );
    if (deadline === null) return;
    const timer = window.setTimeout(
      () => setAvailabilityTick((t) => t + 1),
      Math.max(250, deadline - Date.now() + 50),
    );
    return () => window.clearTimeout(timer);
  });

  // The picker marks what the chain would refuse: a model on the operator's list
  // wears the mark even when models.list has not caught up with the write.
  const pickerModels = useMemo(
    () =>
      connectedModels.map((m) =>
        notRoutableSet.has(buildModelKey(m.provider, m.id)) && !m.notRoutable
          ? { ...m, notRoutable: { level: "model" as const, reason: "model_placed_not_routable" } }
          : m,
      ),
    [connectedModels, notRoutableSet],
  );

  return (
    <>
      <div className="space-y-4">
        {header ? header({
          addModel: (
            <Button type="button" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setShowPicker(true)} disabled={saving}>
              <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Add model
            </Button>
          ),
        }) : label && (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className={`${compact ? "text-sm" : "text-base"} font-semibold text-foreground mb-0.5`}>{label}</h2>
              {subtitle && (
                <p className="text-xs text-muted-foreground">{subtitle}</p>
              )}
            </div>
            {/* The list's own title row, so "Add model" sits beside what it
                adds to rather than below a page-length list of rows. */}
            <button
              onClick={() => setShowPicker(true)}
              disabled={saving}
              className="flex shrink-0 items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" />
              Add model
            </button>
          </div>
        )}

        <RoutableLists
          routable={rows}
          notRoutable={lowerRows}
          onChange={(next, change) => void handleListsChange(next, change)}
          getLabel={(row) => resolveLabel(row.raw)}
          disabled={saving || movingNotRoutable}
          compact={compact}
          onRemove={(row, { list }) =>
            list === "notRoutable" ? void onSetNotRoutable?.(row.raw, false) : handleRemoveModel(row.raw)
          }
          removeTitle="Remove model"
          notRoutableHint="Never picked by the default, a role, a need, Auto or a fallback. Still works when you pick it in a chat."
          notRoutableEmpty={
            <p className="px-1 text-xs text-muted-foreground">
              Nothing here. Drag a model down to keep it from automatic choices.
            </p>
          }
          rowClassName={(row) =>
            // Greyed while it cannot serve, and still fully editable -- this
            // is a configuration surface, so the grey informs and never blocks.
            resolveEntryState(row.raw).unavailable ? UNAVAILABLE_CONFIG_ROW_CLASSES : undefined
          }
          routableEmpty={
            <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center">
              <p className="text-sm text-muted-foreground">No models configured.</p>
              <button
                onClick={() => setShowPicker(true)}
                className="mt-2 text-sm text-primary hover:underline"
              >
                Add your first model
              </button>
            </div>
          }
          renderRow={(row, { index: i, list }) => {
            const modelId = row.raw;
            const lower = list === "notRoutable";
            const isPrimary = i === 0 && !lower;
            const provider = resolveProvider(modelId) ?? resolveModel(modelId)?.provider;
            const roleGrade = resolveRoleGrade(modelId);
            const entryState = resolveEntryState(modelId);
            const entryChips = entryState.chips;
            /* Everything between the grip and the button strip opens
                      the model information -- the operator asked for the row
                      body, not a single small target.

                      A <div role="button"> rather than a native <button>
                      deliberately: the capability badges inside ARE buttons
                      (ModelCapabilityBadges), and a button inside a button is
                      invalid HTML that browsers mis-route clicks through. They
                      stop propagation and open the same modal, so both paths
                      agree. Keyboard parity is explicit here because removing
                      the ⓘ removed the only keyboard route to this modal. */
            return (
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setInfoModelId(modelId)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setInfoModelId(modelId);
                      }
                    }}
                    aria-label={`${resolveLabel(modelId)} — model information`}
                    className="flex flex-1 min-w-0 items-center gap-2 cursor-pointer rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-brand-icon/50"
                  >
                  <span className={`shrink-0 w-4 text-center text-xs font-semibold tabular-nums ${
                    isPrimary ? "text-primary" : "text-muted-foreground/40"
                  }`}>
                    {lower ? "·" : i + 1}
                  </span>

                  {/* Provider logo — turns a technical model-id row into a
                      recognisable brand row for non-technical operators. */}
                  <ProviderLogo
                    providerId={provider}
                    name={resolveLabel(modelId)}
                    className="h-9 w-9 shrink-0 rounded-lg border border-border"
                  />

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className={`text-sm font-medium truncate ${
                          entryState.unavailable ? "" : "text-foreground"
                        }`}
                      >
                        {resolveLabel(modelId)}
                      </span>
                      {entryChips.map((chip, chipIdx) => (
                        <span
                          key={chipIdx}
                          title={chip.title}
                          className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${availabilityToneClasses(chip.tone)}`}
                        >
                          {chip.tone === "automatic" && <TriangleAlert className="w-3 h-3" />}
                          {chip.text}
                        </span>
                      ))}
                      {isPrimary && (
                        <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary">
                          Primary
                        </span>
                      )}
                      {roleGrade && (
                        <span
                          className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-destructive/40 bg-destructive/10 text-[10px] font-semibold text-destructive"
                          title={`This model is ${roleGrade} for ${role} work — it may behave poorly on this route.`}
                        >
                          <TriangleAlert className="w-3 h-3" />
                          {roleGrade === "unsupported" ? `No ${role}` : `Weak ${role}`}
                        </span>
                      )}
                    </div>
                    {/* Badges live on their OWN wrapping row inside the title
                        column: inline they crush the model name in enclosed
                        spaces (the rule edit modal). The provider name leads
                        the row so every entry says whose model it is. Clicking
                        any badge opens the full model info modal. */}
                    {(provider || resolveModel(modelId)) && (
                      <div className="flex items-center gap-1 flex-wrap mt-1">
                        {provider && (
                          <span className="mr-1 text-[10px] font-medium text-muted-foreground">
                            {resolveProviderFamily(provider).label}
                          </span>
                        )}
                        <AccountKindLabel kind={entryAccountKind(modelId)} className="mr-1" />
                        {lower && (
                          <span className="mr-1 text-[10px] text-muted-foreground">{KEPT_OUT_NOTE}</span>
                        )}
                        {resolveModel(modelId) && (
                          <ModelCapabilityBadges
                            capabilities={resolveModel(modelId)?.capabilities}
                            onBadgeClick={() => setInfoModelId(modelId)}
                          />
                        )}
                      </div>
                    )}
                  </div>
                  </div>
            );
          }}
          renderTrailing={(row, { index: i, list }) => {
            // A model in the lower list is on no chain, so it has no effort entry.
            if (list === "notRoutable") return null;
            const modelId = row.raw;
            // The entry's own thinking level. The choices are the model's own
            // list (Default first; Off where the model can switch reasoning
            // off), the whole vocabulary for a model the catalogue does not
            // carry; a level the model cannot express stays selectable and
            // says what it will run at.
            const entry = splitTrailingThinkingLevel(modelId);
            const spec = resolveModel(modelId)?.effort;
            const levelOptions: readonly string[] = spec?.levels?.length ? spec.levels : CHAIN_ENTRY_THINKING_LEVELS;
            const levelUnsupported = entry.thinking !== undefined && !levelOptions.includes(entry.thinking);
            const clampedLevel =
              levelUnsupported && spec && entry.thinking ? clampEffortToSpec(entry.thinking, spec) : null;
            const setLevel = (value: string) =>
              onChange(
                modelList.map((id, j) =>
                  j === i ? formatChainEntry(entry.ref, isChainEntryThinkingLevel(value) ? value : null) : id,
                ),
              );
            /* The entry's thinking level. Stops the row's click so
                      choosing a level never opens the information panel. */
            return (
                  <div
                    className="flex items-center gap-1 shrink-0 mr-1"
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    {/* The word beside the control, because a bare "Off" in a
                        row that can also carry a red "Off" availability chip
                        says two different things in the same word: one is the
                        operator switching the model off, the other is this
                        entry asking the model not to think. */}
                    <span className="text-[10px] uppercase tracking-wide text-muted-foreground">effort</span>
                    <select
                      aria-label={`Thinking level for ${resolveLabel(modelId)}`}
                      title="How hard this model thinks when it answers on this route. Default follows the instance's effort settings; a chat that sets its own level wins over both."
                      value={entry.thinking ?? ""}
                      disabled={saving}
                      onChange={(e) => setLevel(e.target.value)}
                      // A fixed width, so every row's control is the same size
                      // and the labels beside them line up down the list; sized
                      // for the longest level the vocabulary has ("Extra high").
                      className={`h-7 w-[104px] shrink-0 rounded-md border bg-background px-1.5 text-[11px] text-foreground outline-none focus:ring-2 focus:ring-brand-icon/40 ${
                        levelUnsupported ? "border-amber-500/60" : "border-border"
                      }`}
                    >
                      <option value="">Default</option>
                      {levelOptions.map((level) => (
                        <option key={level} value={level}>
                          {effortLabel(level, spec?.binary, false) ?? level}
                        </option>
                      ))}
                      {levelUnsupported && entry.thinking && (
                        <option value={entry.thinking}>
                          {effortLabel(entry.thinking, spec?.binary, false) ?? entry.thinking} (not supported)
                        </option>
                      )}
                    </select>
                    {clampedLevel && (
                      <span
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-500/10"
                        title={`${resolveLabel(modelId)} cannot express ${effortLabel(entry.thinking, spec?.binary, false)}; it will run at ${effortLabel(clampedLevel, spec?.binary, false)}.`}
                      >
                        <TriangleAlert className="w-3 h-3" />
                        runs at {effortLabel(clampedLevel, spec?.binary, true)}
                      </span>
                    )}
                  </div>
            );
          }}
        />

        {refusal && (
          <Notice tone="warning" accent role="alert" data-chain-refusal>
            <RouteWarnIcon aria-hidden="true" />
            <NoticeTitle>
              {refusal.keys.map((key) => resolveLabel(key)).join(", ")} can&apos;t go here.
            </NoticeTitle>
            <NoticeText>
              {chainKind === "default"
                ? "It is kept out of automatic use, and every model in this list is picked automatically."
                : "It is kept out of automatic use, so it can lead a rule but not follow it as a fallback."}
            </NoticeText>
            {onSetNotRoutable && (
              <NoticeEnd>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={movingNotRoutable}
                  onClick={() => void makeRoutableAndApply()}
                >
                  Make it routable
                </Button>
              </NoticeEnd>
            )}
          </Notice>
        )}

        {modelList.length === 1 && (
          <Notice tone="warning" accent role="alert">
            <RouteWarnIcon aria-hidden="true" />
            <NoticeTitle>This route has no automatic failover.</NoticeTitle>
            <NoticeText>
              If this model reaches a quota or fails, the turn stops. No other model chain is
              appended automatically; add another model here to continue on failure.
            </NoticeText>
          </Notice>
        )}

        {/* Standing warning whenever the chain contains a non-agentic model:
            the per-row pill flags WHICH model; this explains the consequence. */}
        {modelList.some((id) => {
          const caps = resolveModel(id)?.capabilities;
          return caps?.agentic === "limited" || caps?.agentic === "unsupported";
        }) && (
          <Notice tone="danger" accent>
            <RouteWarnIcon aria-hidden="true" />
            <NoticeText>
              <span className="font-bold">You have selected a non-agentic LLM</span>, so runs
              routed here may fail to drive tools or multi-step work. {NOT_AGENTIC_INFO}
            </NoticeText>
          </Notice>
        )}

        {/* The title row above already carries "Add model" once this list has
            one; only an untitled, compact list needs it down here. */}
        {((!label && !header) || (showActions && isDirty)) && (
        <div className="flex items-center gap-2">
          {!label && !header && (
            <button
              onClick={() => setShowPicker(true)}
              disabled={saving}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" />
              Add model
            </button>
          )}
          {showActions && isDirty && header ? (
            <>
              <div className="flex-1" />
              <Button type="button" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => onApply?.()} disabled={saving}>
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                Apply
              </Button>
              <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => onDiscard?.()} disabled={saving}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Discard
              </Button>
            </>
          ) : showActions && isDirty && (
            <>
              <div className="flex-1" />
              <button
                onClick={() => onApply?.()}
                disabled={saving}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                Apply
              </button>
              <button
                onClick={() => onDiscard?.()}
                disabled={saving}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Discard
              </button>
            </>
          )}
        </div>
        )}
      </div>

      {showPicker && (
        <ModelPickerModal
          models={pickerModels}
          connectedProviders={connectedProviders}
          onSelect={handlePickerSelect}
          onClose={() => setShowPicker(false)}
        />
      )}
      {infoModelId && resolveModel(infoModelId) && (
        <ModelInfoModal
          model={resolveModel(infoModelId)!}
          accountKind={entryAccountKind(infoModelId) ?? accountKindOf(resolveModel(infoModelId)!.provider)}
          onClose={() => setInfoModelId(null)}
        />
      )}
    </>
  );
}
