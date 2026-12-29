import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { Plus, TriangleAlert } from "lucide-react";
import { AddAccountDialog, type AddAccountOpening } from "@/components/add-account/AddAccountDialog";
import { NOT_AGENTIC_INFO } from "@/components/ModelCapabilityBadges";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { EffortButton } from "@/components/routing-list/EffortButton";
import { RunOnButton, type RunOnEligibilityContext } from "@/components/routing-list/RunOnButton";
import { needsOkReason } from "@/components/routing-list/copy";
import { NeedsOkBadge } from "@/components/routing-list/NeedsOkAllow";
import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingRow } from "@/components/routing-list/types";
import { collapseProviderRows, displayModelName, providerRow, resolveProviderFamily } from "@/components/modelProviders";
import { ApplyDiscardBar } from "@/components/settings/ApplyDiscardBar";
import { type SetChatModelSwitch, useSwitchAsking } from "@/components/settings/useSwitchAsking";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import type { RoutingUnavailableModel } from "@/gateway/routing";
import { useRerenderAt } from "@/hooks/useRerenderAt";
import { cn } from "@/lib/utils";
import {
  formatChainEntry,
  isChainEntryThinkingLevel,
  splitTrailingThinkingLevel,
  type ChainEntryHarness,
} from "@/lib/chainEntry";
import {
  findPinnedProviderRow,
  formatPinnedAccountLabel,
  parseChainEntryRef,
  resolveChainEntryModel,
} from "@/lib/chainEntryDisplay";
import {
  chatModelWaits,
  chatModelKey,
  chatModelLevel,
  chatModelNeedsOk,
  providerKeptOut,
  providerLocallyKeptOut,
  usedAutomatically,
  type ChatModelRow,
  type ChatModelSwitch,
  chatModelBilling,
  type ChatSwitches,
} from "@/lib/chatModelSwitches";
import { billingPhraseFromWire } from "@/lib/billingPhrase";
import {
  availabilityToneClasses,
  isModelNotUsedInArc,
  nearestAvailabilityDeadline,
  NOT_USED_IN_ARC_CHIP,
  resolveChainEntryState,
} from "@/lib/modelAvailability";
import { accountKindFor, chainEntryAccountKind } from "@/lib/providerAccountKind";
import { connectOpeningFor, providerHasAccount } from "@/lib/providerConnected";
import { newlyRefusedKeys, type ChainKind } from "@/lib/routableChainPlace";
import { refreshConnectedModels, type ModelChoice, type ProviderMeta } from "@/monitors/hooks";

interface ModelRoutingEditorProps {
  /** Current ordered model list (primary first, then fallbacks), each `provider/model[level]`. */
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
  onApply?: () => void;
  onDiscard?: () => void;
  isDirty?: boolean;
  /** Tighter rows, for a list inside a dialog. */
  compact?: boolean;
  /**
   * The chain stands in a card of the page's own, so its list draws none (`RoutingListProps.flush`). The classes fit
   * the list to that card (`RoutingListProps.className`): its padding is the page's to know.
   */
  flushListClassName?: string;
  /** The list's heading. Defaults to "Model Routing"; an empty string draws none. */
  label?: string;
  /** One line under the heading. */
  subtitle?: string;
  /** The add button's words ("Add a model" on the Default tab). */
  addLabel?: string;
  /**
   * Role this chain serves (Model Router role, e.g. "tool-use", "coding").
   * Rows whose model is graded limited or unsupported for it say so.
   */
  role?: string;
  /** routing_unavailable flags from `routing.get`: models the router skips wherever they appear. */
  unavailableModels?: RoutingUnavailableModel[];
  /** The page section's own header in place of `label` and `subtitle`; it is handed the add button. */
  header?: (controls: { addModel: ReactNode }) => ReactNode;
  /**
   * What the chain is. `default` (the default order, or an Auto pick): every
   * row is used automatically. `rule` (a rule's or an agent's chain): the
   * first row is a choice on purpose; the rest are fallbacks, which are used
   * automatically (lib/routableChainPlace.ts; the runtime's routing.set
   * refuses the same writes).
   */
  chainKind?: ChainKind;
  /** The chat switches the page holds (`routing.get`): the models blocked and those allowed one by one. */
  switches?: ChatSwitches;
  /**
   * Write one model's switch for chat; resolves true when written. Given,
   * adding a model the default order would not use by itself switches it on
   * first (asking once when it can bill), and a refused fallback offers the same.
   */
  onSetSwitch?: SetChatModelSwitch;
  /** A row being dragged (its chain entry), then null when the drag ends: for a page with a place of its own to drop on. */
  onRowDragMove?: (entry: string, pointer: { x: number; y: number } | null) => void;
  /** A drag released: return true when the page took the entry, and the chain is left to the page. */
  onRowDragRelease?: (entry: string, pointer: { x: number; y: number }) => boolean;
  /**
   * The standing "no automatic failover" notice under a one-model chain. A page whose chain is not what fails over
   * (a harness fails over between accounts) turns it off, since the notice would say the turn stops when it does not.
   */
  showNoFailoverNotice?: boolean;
  /**
   * Show the per-entry "Run on" harness selector beside effort on each row.
   * Enabled in Routing & Models rule entries and an ordinary agent's own models; other callers omit it while
   * existing harness preferences on entries remain preserved through every edit.
   */
  showRunOn?: boolean;
  /** Offer a coding harness in Run on only once the runtime has said it can run (`RunOnButton`'s `requireAnswer`). */
  runOnRequiresAnswer?: boolean;
  /**
   * Optional context for `routing.eligibleHarnesses` queries in Run on menus: the agent whose own models these are,
   * or for a rule only the fields that the rule itself fixes (agent, project, pool).
   */
  runOnContext?: RunOnEligibilityContext;
}


/**
 * A chain of models on the routing list (the routing experience, section 05):
 * Agent Models' default order, a rule's chain and an agent's chain are drawn
 * with the one list, with no line. The grip drags and the keyboard moves a
 * row; each row has the chat picker's effort button, how it bills and a
 * remove button. A model the chain would use by itself but Player One may not
 * is switched on as it is added, asking once when it can bill.
 */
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
  flushListClassName,
  label = "Model Routing",
  subtitle = "Primary model first, then fallbacks in order.",
  addLabel = "Add model",
  role,
  unavailableModels,
  header,
  chainKind = "rule",
  switches,
  onSetSwitch,
  onRowDragMove,
  onRowDragRelease,
  showNoFailoverNotice = true,
  showRunOn = false,
  runOnRequiresAnswer = false,
  runOnContext,
}: ModelRoutingEditorProps) {
  const [showPicker, setShowPicker] = useState(false);
  // Models a change would have put where this chain refuses them, shown with the way on.
  const [refusal, setRefusal] = useState<{ keys: string[]; next: string[] } | null>(null);
  const asking = useSwitchAsking(onSetSwitch);
  // A switch is being written: the list waits for it.
  const [writing, setWriting] = useState(false);
  const [infoModelId, setInfoModelId] = useState<string | null>(null);
  // Add an account, opened on a not-connected row's provider. Mounted once first used, so a list with none pays nothing.
  const gateway = useGateway();
  const [connect, setConnect] = useState<{ open: boolean; opening: AddAccountOpening } | null>(null);

  const models = connectedModels as ChatModelRow[];
  const bareRef = (raw: string) => splitTrailingThinkingLevel(raw).ref;
  const resolveModel = useCallback(
    (raw: string): ChatModelRow | undefined => resolveChainEntryModel(raw, models),
    [models],
  );
  // The model key of a chain entry: the catalogue row it resolves to, else the bare model ref (without @profileId).
  const keyOf = useCallback(
    (raw: string) => {
      const model = resolveModel(raw);
      return model ? chatModelKey(model) : parseChainEntryRef(raw).modelRef;
    },
    [resolveModel],
  );

  // The switches as the page holds them, else what models.list marked.
  const current: ChatSwitches = useMemo(
    () =>
      switches ?? {
        allowed: new Set(models.filter((m) => m.decidedBy === "allowed").map(chatModelKey)),
        blocked: new Set(models.filter((m) => m.notRoutable?.level === "model").map(chatModelKey)),
      },
    [switches, models],
  );
  const levelOf = useCallback(
    (model: ChatModelRow) =>
      chatModelLevel(model, {
        keptOut: providerKeptOut(model.provider, models, connectedProviders),
        locallyKeptOut: providerLocallyKeptOut(model.provider, connectedProviders),
        switches: current,
      }),
    [models, connectedProviders, current],
  );
  // The blocked models a fallback may not be: the runtime's routing.set refuses the same.
  const blockedSet = useMemo(
    () => new Set(models.filter((m) => levelOf(m) === "blocked").map(chatModelKey)),
    [models, levelOf],
  );

  /** The switch that lets Player One use a model by itself, or undefined when it already may (or nothing can). */
  const allowWrite = useCallback(
    (model: ChatModelRow | undefined): ChatModelSwitch | undefined => {
      if (!model) return undefined;
      const level = levelOf(model);
      if (level === "off" || usedAutomatically(level)) return undefined;
      return chatModelWaits(model) || providerKeptOut(model.provider, models, connectedProviders) ? "always" : null;
    },
    [levelOf, models, connectedProviders],
  );

  const writeSwitch = async (key: string, value: ChatModelSwitch): Promise<boolean> => {
    if (!onSetSwitch) return false;
    setWriting(true);
    try {
      return await onSetSwitch(key, value);
    } finally {
      setWriting(false);
    }
  };

  /** Switch a model on, asking first when it can bill, then let `next` through. */
  const allowThen = (raw: string, next: string[]) => {
    const model = resolveModel(raw);
    const write = allowWrite(model);
    const through = () => {
      setRefusal(null);
      onChange(next);
    };
    if (!model || write === undefined) through();
    else asking.run(model, write, through);
  };

  // The one gate for a change to the chain's models: add, reorder.
  const commit = useCallback(
    (next: string[]) => {
      const refusedKeys = newlyRefusedKeys(chainKind, modelList.map(keyOf), next.map(keyOf), blockedSet);
      if (refusedKeys.length > 0) {
        setRefusal({ keys: refusedKeys, next });
        return;
      }
      setRefusal(null);
      onChange(next);
    },
    [chainKind, modelList, keyOf, blockedSet, onChange],
  );

  const handlePickerSelect = (modelId: string) => {
    setShowPicker(false);
    // When Run on is enabled, the same model may appear more than once so each
    // row can target a different harness in order. Otherwise deduplicate by
    // resolved model + harness so distinct harnesses still coexist.
    if (!showRunOn) {
      const incomingHarness = splitTrailingThinkingLevel(modelId).harness ?? null;
      const incomingKey = keyOf(modelId);
      if (
        modelList.some(
          (existing) =>
            keyOf(existing) === incomingKey &&
            (splitTrailingThinkingLevel(existing).harness ?? null) === incomingHarness,
        )
      ) {
        return;
      }
    }
    const next = [...modelList, modelId];
    // The default order uses every row by itself, so adding a model there is the operator's yes for it.
    if (chainKind === "default" && onSetSwitch && allowWrite(resolveModel(modelId)) !== undefined) {
      allowThen(modelId, next);
      return;
    }
    commit(next);
  };

  // "Use it automatically" on a refused model: switch each on, then let the change through.
  const switchRefusedOn = async () => {
    if (!refusal) return;
    const { keys, next } = refusal;
    for (const key of keys) {
      if (!(await writeSwitch(key, null))) return;
    }
    setRefusal(null);
    onChange(next);
  };

  // One row per entry. The id is the bare ref, so a changed level keeps the row; a repeat gets its own.
  const ids = useMemo(() => {
    const seen = new Map<string, number>();
    return modelList.map((raw) => {
      const ref = bareRef(raw);
      const n = seen.get(ref) ?? 0;
      seen.set(ref, n + 1);
      return n === 0 ? ref : `${ref}#${n}`;
    });
  }, [modelList]);

  const providerRows = useMemo(() => collapseProviderRows(connectedProviders), [connectedProviders]);
  const entryAccountKind = (raw: string) => chainEntryAccountKind(raw, { models, rows: connectedProviders });

  // Timed windows expire by read-side derivation only: one timer on the nearest deadline re-renders.
  useRerenderAt(
    nearestAvailabilityDeadline(
      models.map((m) => m.availability),
      Date.now(),
    ),
  );

  // Rows with no account behind them: nothing to set an effort on.
  const inRouter = useInRouterContext();
  const notConnectedIds = new Set<string>();
  const rows: RoutingRow[] = modelList.map((raw, index) => {
    const model = resolveModel(raw);
    const { modelRef, profile } = parseChainEntryRef(raw);
    const provider = model?.provider ?? (modelRef.includes("/") ? modelRef.split("/")[0] : undefined);
    const name = displayModelName(model ?? { id: modelRef.split("/").pop() ?? modelRef, provider });
    const state = resolveChainEntryState({ ref: modelRef, models, flags: unavailableModels, now: Date.now() });
    const pinnedRow = findPinnedProviderRow(profile, provider, connectedProviders);
    const providerMetaRows = provider
      ? (connectedProviders ?? []).filter((r) => r.provider === provider)
      : [];
    const entryNotUsedInArc =
      state.notUsedInArc === true ||
      pinnedRow?.uses?.arc?.allowed === false ||
      (model !== undefined && isModelNotUsedInArc(model)) ||
      (providerMetaRows.length > 0 && providerMetaRows.every((r) => r.uses?.arc?.allowed === false));
    const grade = role ? model?.capabilities?.[role] : undefined;
    const roleGrade = grade === "limited" || grade === "unsupported" ? grade : undefined;
    const level = model ? levelOf(model) : undefined;
    // A model whose provider has no account here: the router skips it, so the row says so and offers the way on.
    // No billing chip and no effort control, since nothing is known about how it would run.
    const unconnectedProvider =
      !model && provider !== undefined && providerHasAccount(provider, connectedProviders) === false ? provider : undefined;
    const notConnected = unconnectedProvider !== undefined;
    if (notConnected) notConnectedIds.add(ids[index]);
    // A row the chain uses by itself whose model Player One may not: greyed, with the switch as its fix.
    const automaticHere = chainKind === "default" || index > 0;
    const keptBack = !entryNotUsedInArc && automaticHere && level !== undefined && level !== "off" && !usedAutomatically(level);
    // Allowed, but its account bills and was never allowed for chat: it waits for the operator's OK (canon `needsOk`).
    const needsOk = !entryNotUsedInArc && model !== undefined && chatModelNeedsOk(model, { switches: current });
    const rawChips =
      entryNotUsedInArc && !state.chips.some((c) => c.text === NOT_USED_IN_ARC_CHIP)
        ? [{ text: NOT_USED_IN_ARC_CHIP, tone: "intent" as const, title: "Not used in Arc." }, ...state.chips]
        : state.chips;
    const chips = rawChips.map((chip, chipIndex) => (
      <span
        key={chipIndex}
        title={chip.title}
        data-not-used-in-arc={chip.text === NOT_USED_IN_ARC_CHIP ? "" : undefined}
        className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${availabilityToneClasses(chip.tone)}`}
      >
        {chip.tone === "automatic" && <TriangleAlert className="h-3 w-3" aria-hidden="true" />}
        {chip.text}
      </span>
    ));
    // The badges sit in the row's right-hand cluster before the effort control (Frank, 16 Nov), not on a line under it.
    const badges =
      chips.length > 0 || roleGrade || notConnected || needsOk ? (
        <>
          {needsOk && <NeedsOkBadge />}
          {notConnected && (
            <span
              data-not-connected
              className="inline-flex shrink-0 items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground"
            >
              Not connected
            </span>
          )}
          {chips}
          {roleGrade && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-semibold text-destructive"
              title={`This model is ${roleGrade} for ${role} work: it may behave poorly on this route.`}
            >
              <TriangleAlert className="h-3 w-3" aria-hidden="true" />
              {roleGrade === "unsupported" ? `No ${role}` : `Weak ${role}`}
            </span>
          )}
        </>
      ) : undefined;
    const account = profile
      ? formatPinnedAccountLabel(profile, {
          provider,
          providers: connectedProviders,
          includeProviderWhenUnnamed: true,
        })
      : provider
        ? resolveProviderFamily(provider).label
        : undefined;
    const openAccountHref = profile
      ? `/admin/accounts?account=${encodeURIComponent(profile)}`
      : "/admin/accounts";
    return {
      id: ids[index],
      place: "routable",
      name,
      provider,
      account,
      accountKind: entryAccountKind(raw) ?? (provider ? accountKindFor(providerRow(providerRows, provider)) : undefined),
      // A model the list lacks still bills as its account does (the runtime's phrase on the account row).
      billing: notConnected
        ? undefined
        : (chatModelBilling(model) ?? billingPhraseFromWire((pinnedRow ?? providerRow(providerRows, provider ?? ""))?.billing)),
      badges,
      muted: state.unavailable || notConnected || entryNotUsedInArc,
      fix: unconnectedProvider !== undefined
        ? {
            reason: `Skipped until ${resolveProviderFamily(unconnectedProvider).label} is connected.`,
            action: (
              <button
                type="button"
                className="text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
                onClick={() => setConnect({ open: true, opening: connectOpeningFor(unconnectedProvider) })}
              >
                Connect
              </button>
            ),
          }
        : entryNotUsedInArc
          ? {
              reason: "Not used in Arc.",
              action: inRouter ? (
                <Link
                  to={openAccountHref}
                  data-open-account-link
                  className="text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
                >
                  Open account
                </Link>
              ) : (
                <a
                  href={openAccountHref}
                  data-open-account-link
                  className="text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
                >
                  Open account
                </a>
              ),
            }
        : needsOk && onSetSwitch && model
          ? {
              // Allowing it again is the account's yes too: the runtime places its account for chat when a model is
              // allowed and none of its provider's accounts is on for chat (4.0.34), after the same ask-once dialog.
              reason: needsOkReason("chat", Boolean(model.allowAccounts?.length)),
              action: (
                <button
                  type="button"
                  data-needs-ok-allow
                  className="text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
                  disabled={saving || writing || asking.writing}
                  onClick={() => asking.run(model, "always", () => setRefusal(null))}
                >
                  Allow
                </button>
              ),
            }
        : keptBack && onSetSwitch && model
          ? {
              reason:
                level === "account"
                  ? "Its account is used for chat only when you pick it, so this row is passed over."
                  : "Only when you pick it (set by you), so this row is passed over.",
              action: (
                <button
                  type="button"
                  className="text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
                  disabled={saving || writing || asking.writing}
                  onClick={() => allowThen(raw, modelList)}
                >
                  Use it automatically
                </button>
              ),
            }
          : undefined,
    };
  });
  const rawById = new Map(rows.map((row, index) => [row.id, modelList[index]]));

  const setLevel = (index: number, level: string | null) => {
    onChange(
      modelList.map((raw, j) =>
        j === index
          ? formatChainEntry(raw, level && isChainEntryThinkingLevel(level) ? level : null)
          : raw,
      ),
    );
  };

  const setHarness = (index: number, harness: ChainEntryHarness | null) => {
    onChange(
      modelList.map((raw, j) => {
        if (j !== index) return raw;
        const entry = splitTrailingThinkingLevel(raw);
        return formatChainEntry(raw, entry.thinking ?? null, harness);
      }),
    );
  };

  // A saved level the model lacks shows as saved, with its "runs at" note: the button says both.
  const effortControl = (row: RoutingRow, index: number) => {
    const raw = modelList[index];
    const entry = splitTrailingThinkingLevel(raw);
    return (
      <EffortButton
        modelName={row.name}
        spec={resolveModel(raw)?.effort}
        level={entry.thinking ?? null}
        onChange={(level) => setLevel(index, level)}
        disabled={saving}
      />
    );
  };

  const runOnControl = (row: RoutingRow, index: number) => {
    const raw = modelList[index];
    const entry = splitTrailingThinkingLevel(raw);
    return (
      <RunOnButton
        modelName={row.name}
        entry={raw}
        context={runOnContext}
        harness={entry.harness ?? null}
        onChange={(harness) => setHarness(index, harness)}
        requireAnswer={runOnRequiresAnswer}
        disabled={saving}
      />
    );
  };

  // The picker marks what Player One will not use by itself, by the switches the page holds now.
  const pickerModels = useMemo(
    () =>
      models
        .filter((m) => !isModelNotUsedInArc(m))
        .map((m) => {
          const level = levelOf(m);
          if (level === "blocked") return { ...m, notRoutable: { level: "model" as const, reason: "model_placed_not_routable" } };
          if (level === "account") return { ...m, notRoutable: m.notRoutable ?? { level: "account" as const, reason: "placed_not_routable" } };
          return m.notRoutable ? { ...m, notRoutable: undefined } : m;
        }),
    [models, levelOf],
  );

  const addButton = (
    <Button type="button" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setShowPicker(true)} disabled={saving}>
      <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {addLabel}
    </Button>
  );
  const busy = saving || writing || asking.writing;
  const refusedNames = refusal?.keys.map((key) => {
    const model = resolveModel(key);
    const { modelRef } = parseChainEntryRef(key);
    const provider = model?.provider ?? (modelRef.includes("/") ? modelRef.split("/")[0] : undefined);
    return displayModelName(model ?? { id: modelRef.split("/").pop() ?? modelRef, provider });
  });

  return (
    <>
      <div className="space-y-4">
        {header?.({ addModel: addButton })}

        <RoutingList
          rows={rows}
          line={false}
          compact={compact}
          flush={flushListClassName !== undefined}
          // A chain's row can carry a state badge beside its controls, so on a phone they wrap, flush or not.
          className={flushListClassName === undefined ? undefined : cn("[&_[data-row-controls]]:flex-wrap", flushListClassName)}
          disabled={busy}
          label={label || "Models"}
          automaticHeading={header ? undefined : label || undefined}
          automaticHint={header ? undefined : subtitle || undefined}
          automaticEmpty="No models yet."
          // The list's last action, under it at the right (Frank, 2026-11-14), unless the page's header holds it.
          footer={header ? undefined : <div className="flex justify-end">{addButton}</div>}
          onDragMove={onRowDragMove ? (row, pointer) => onRowDragMove(rawById.get(row.id) as string, pointer) : undefined}
          onDragRelease={onRowDragRelease ? (row, pointer) => onRowDragRelease(rawById.get(row.id) as string, pointer) : undefined}
          onChange={(next) => commit(next.map((row) => rawById.get(row.id) as string))}
          renderControls={(row, context) => {
            const effort = notConnectedIds.has(row.id) ? null : effortControl(row, context.index);
            const runOn = showRunOn ? runOnControl(row, context.index) : null;
            if (!runOn) return effort;
            if (!effort) return runOn;
            return (
              <>
                {runOn}
                {effort}
              </>
            );
          }}
          onOpen={(row) => setInfoModelId(rawById.get(row.id) ?? null)}
          onRemove={(row) => {
            const index = rows.findIndex((r) => r.id === row.id);
            onChange(modelList.filter((_, j) => j !== index));
          }}
          removeLabel="Remove from order"
        />

        {refusal && (
          <Notice tone="warning" accent role="alert" data-chain-refusal>
            <TriangleAlert aria-hidden="true" />
            <NoticeTitle>{refusedNames?.join(", ")} can&apos;t go here.</NoticeTitle>
            <NoticeText>
              {chainKind === "default"
                ? "You switched it off for automatic use, and every model in this list is used automatically."
                : "You switched it off for automatic use, so it can lead a rule but not follow it as a fallback."}
            </NoticeText>
            {onSetSwitch && (
              <NoticeEnd>
                <Button type="button" size="sm" className="h-8 text-xs" disabled={busy} onClick={() => void switchRefusedOn()}>
                  Use it automatically
                </Button>
              </NoticeEnd>
            )}
          </Notice>
        )}

        {showNoFailoverNotice && modelList.length === 1 && (
          <Notice tone="warning" accent role="alert">
            <TriangleAlert aria-hidden="true" />
            <NoticeTitle>This route has no automatic failover.</NoticeTitle>
            <NoticeText>
              If this model reaches a quota or fails, the turn stops. No other model chain is appended automatically; add
              another model here to continue on failure.
            </NoticeText>
          </Notice>
        )}

        {/* Standing warning whenever the chain holds a non-agentic model. */}
        {modelList.some((id) => {
          const caps = resolveModel(id)?.capabilities;
          return caps?.agentic === "limited" || caps?.agentic === "unsupported";
        }) && (
          <Notice tone="danger" accent>
            <TriangleAlert aria-hidden="true" />
            <NoticeText>
              <span className="font-bold">You have selected a non-agentic LLM</span>, so runs routed here may fail to drive
              tools or multi-step work. {NOT_AGENTIC_INFO}
            </NoticeText>
          </Notice>
        )}

        {showActions && isDirty && (
          <ApplyDiscardBar onApply={() => onApply?.()} onDiscard={() => onDiscard?.()} saving={saving} />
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
          accountKind={entryAccountKind(infoModelId) ?? accountKindFor(providerRow(providerRows, resolveModel(infoModelId)!.provider))}
          onClose={() => setInfoModelId(null)}
        />
      )}
      {asking.dialog}
      {connect && (
        <AddAccountDialog
          open={connect.open}
          opensOn={connect.opening}
          onClose={() => setConnect({ ...connect, open: false })}
          onConnected={() => refreshConnectedModels(gateway)}
          onAdded={() => refreshConnectedModels(gateway)}
        />
      )}
    </>
  );
}
