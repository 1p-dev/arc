import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, Loader2, Plus, RotateCcw, TriangleAlert } from "lucide-react";
import { NOT_AGENTIC_INFO } from "@/components/ModelCapabilityBadges";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { EffortButton } from "@/components/routing-list/EffortButton";
import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingRow } from "@/components/routing-list/types";
import { collapseProviderRows, displayModelName, providerRow, resolveProviderFamily } from "@/components/modelProviders";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import type { RoutingUnavailableModel } from "@/gateway/routing";
import type { BillingPhrase } from "@/lib/billingPhrase";
import { formatChainEntry, isChainEntryThinkingLevel, splitTrailingThinkingLevel } from "@/lib/chainEntry";
import {
  chatModelKey,
  chatModelLevel,
  providerKeptOut,
  switchAsks,
  usedAutomatically,
  type ChatModelRow,
  type ChatModelSwitch,
  chatModelBilling,
  type ChatSwitches,
} from "@/lib/chatModelSwitches";
import { clampEffortToSpec, effortLabel } from "@/lib/effort";
import { availabilityToneClasses, nearestAvailabilityDeadline, resolveChainEntryState } from "@/lib/modelAvailability";
import { accountKindFor, chainEntryAccountKind } from "@/lib/providerAccountKind";
import { newlyRefusedKeys, type ChainKind } from "@/lib/routableChainPlace";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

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
  onSetSwitch?: (modelKey: string, value: ChatModelSwitch) => Promise<boolean>;
}

/** A switch waiting for the operator's yes, and the chain it lets through. */
type PendingAllow = { key: string; name: string; biller: string; billing: BillingPhrase; next: string[] };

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
  label = "Model Routing",
  subtitle = "Primary model first, then fallbacks in order.",
  addLabel = "Add model",
  role,
  unavailableModels,
  header,
  chainKind = "rule",
  switches,
  onSetSwitch,
}: ModelRoutingEditorProps) {
  const [showPicker, setShowPicker] = useState(false);
  // Models a change would have put where this chain refuses them, shown with the way on.
  const [refusal, setRefusal] = useState<{ keys: string[]; next: string[] } | null>(null);
  const [pendingAllow, setPendingAllow] = useState<PendingAllow | null>(null);
  // A switch is being written: the list waits for it.
  const [writing, setWriting] = useState(false);
  const [infoModelId, setInfoModelId] = useState<string | null>(null);

  const models = connectedModels as ChatModelRow[];
  const bareRef = (raw: string) => splitTrailingThinkingLevel(raw).ref;
  const resolveModel = useCallback(
    (raw: string): ChatModelRow | undefined => {
      const ref = splitTrailingThinkingLevel(raw).ref;
      return models.find((m) => chatModelKey(m) === ref || m.id === ref);
    },
    [models],
  );
  // The model key of a chain entry: the catalogue row it resolves to, else the ref as written.
  const keyOf = useCallback(
    (raw: string) => {
      const model = resolveModel(raw);
      return model ? chatModelKey(model) : bareRef(raw);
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
      chatModelLevel(model, { keptOut: providerKeptOut(model.provider, models, connectedProviders), switches: current }),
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
      return level === "account" ? "always" : null;
    },
    [levelOf],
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
  const allowThen = async (raw: string, next: string[]) => {
    const model = resolveModel(raw);
    const write = allowWrite(model);
    if (!model || write === undefined) {
      setRefusal(null);
      onChange(next);
      return;
    }
    const billing = chatModelBilling(model);
    if (switchAsks(write, billing)) {
      setPendingAllow({
        key: chatModelKey(model),
        name: displayModelName(model),
        biller: resolveProviderFamily(model.provider).label,
        // A phrase this build does not know asks as one that bills per use.
        billing: billing ?? "pay_per_use",
        next,
      });
      return;
    }
    if (!(await writeSwitch(chatModelKey(model), write))) return;
    setRefusal(null);
    onChange(next);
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
    // Uniqueness by RESOLVED model: "provider/id" and a bare "id" naming one catalogue row never coexist.
    if (modelList.some((existing) => keyOf(existing) === keyOf(modelId))) return;
    const next = [...modelList, modelId];
    // The default order uses every row by itself, so adding a model there is the operator's yes for it.
    if (chainKind === "default" && onSetSwitch && allowWrite(resolveModel(modelId)) !== undefined) {
      void allowThen(modelId, next);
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
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const deadline = nearestAvailabilityDeadline(
      models.map((m) => m.availability),
      Date.now(),
    );
    if (deadline === null) return;
    const timer = window.setTimeout(() => setAvailabilityTick((t) => t + 1), Math.max(250, deadline - Date.now() + 50));
    return () => window.clearTimeout(timer);
  });

  const rows: RoutingRow[] = modelList.map((raw, index) => {
    const model = resolveModel(raw);
    const ref = bareRef(raw);
    const name = model ? displayModelName(model) : (ref.split("/").pop() ?? ref);
    const provider = model?.provider ?? (ref.includes("/") ? ref.split("/")[0] : undefined);
    const state = resolveChainEntryState({ ref, models, flags: unavailableModels, now: Date.now() });
    const grade = role ? model?.capabilities?.[role] : undefined;
    const roleGrade = grade === "limited" || grade === "unsupported" ? grade : undefined;
    const level = model ? levelOf(model) : undefined;
    // A row the chain uses by itself whose model Player One may not: greyed, with the switch as its fix.
    const automaticHere = chainKind === "default" || index > 0;
    const keptBack = automaticHere && level !== undefined && level !== "off" && !usedAutomatically(level);
    const chips = state.chips.map((chip, chipIndex) => (
      <span
        key={chipIndex}
        title={chip.title}
        className={`mr-1.5 inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${availabilityToneClasses(chip.tone)}`}
      >
        {chip.tone === "automatic" && <TriangleAlert className="h-3 w-3" aria-hidden="true" />}
        {chip.text}
      </span>
    ));
    const note =
      chips.length > 0 || roleGrade ? (
        <>
          {chips}
          {roleGrade && (
            <span
              className="mr-1.5 inline-flex items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-semibold text-destructive"
              title={`This model is ${roleGrade} for ${role} work: it may behave poorly on this route.`}
            >
              <TriangleAlert className="h-3 w-3" aria-hidden="true" />
              {roleGrade === "unsupported" ? `No ${role}` : `Weak ${role}`}
            </span>
          )}
        </>
      ) : undefined;
    return {
      id: ids[index],
      place: "routable",
      name,
      provider,
      account: provider ? resolveProviderFamily(provider).label : undefined,
      accountKind: entryAccountKind(raw) ?? (provider ? accountKindFor(providerRow(providerRows, provider)) : undefined),
      billing: chatModelBilling(model),
      note,
      muted: state.unavailable,
      fix:
        keptBack && onSetSwitch && model
          ? {
              reason:
                level === "account"
                  ? "Its account is used for chat only when you pick it, so this row is passed over."
                  : "Switched off for automatic use by you, so this row is passed over.",
              action: (
                <button
                  type="button"
                  className="text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
                  disabled={saving || writing}
                  onClick={() => void allowThen(raw, modelList)}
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
    const entry = splitTrailingThinkingLevel(modelList[index]);
    onChange(
      modelList.map((raw, j) =>
        j === index ? formatChainEntry(entry.ref, level && isChainEntryThinkingLevel(level) ? level : null) : raw,
      ),
    );
  };

  const effortControl = (row: RoutingRow, index: number) => {
    const raw = modelList[index];
    const entry = splitTrailingThinkingLevel(raw);
    const spec = resolveModel(raw)?.effort;
    const supported = !entry.thinking || (spec?.levels ?? []).includes(entry.thinking);
    const runsAt = !supported && spec && entry.thinking ? clampEffortToSpec(entry.thinking, spec) : null;
    return (
      <span className="flex items-center gap-1.5">
        <EffortButton
          modelName={row.name}
          spec={spec}
          level={entry.thinking ?? null}
          onChange={(level) => setLevel(index, level)}
          disabled={saving}
        />
        {!supported && entry.thinking && (
          <span
            data-effort-clamped
            className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
            title={
              runsAt
                ? `${row.name} cannot think at ${effortLabel(entry.thinking, spec?.binary, false)}; it runs at ${effortLabel(runsAt, spec?.binary, false)}.`
                : `This entry asks for ${effortLabel(entry.thinking, undefined, false)}.`
            }
          >
            <TriangleAlert className="h-3 w-3" aria-hidden="true" />
            {runsAt ? `runs at ${effortLabel(runsAt, spec?.binary, true)}` : `asks ${effortLabel(entry.thinking, undefined, true)}`}
          </span>
        )}
      </span>
    );
  };

  // The picker marks what Player One will not use by itself, by the switches the page holds now.
  const pickerModels = useMemo(
    () =>
      models.map((m) => {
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
  const busy = saving || writing;
  const refusedNames = refusal?.keys.map((key) => {
    const model = resolveModel(key);
    return model ? displayModelName(model) : key;
  });

  return (
    <>
      <div className="space-y-4">
        {header?.({ addModel: addButton })}

        <RoutingList
          rows={rows}
          line={false}
          compact={compact}
          disabled={busy}
          label={label || "Models"}
          automaticHeading={header ? undefined : label || undefined}
          automaticHint={header ? undefined : subtitle || undefined}
          automaticAction={header ? undefined : addButton}
          automaticEmpty={
            <span className="flex flex-col items-center gap-2">
              <span>No models yet.</span>
              {header || !label ? null : (
                <button type="button" onClick={() => setShowPicker(true)} className="text-sm font-medium text-foreground underline underline-offset-2">
                  {addLabel}
                </button>
              )}
            </span>
          }
          onChange={(next) => commit(next.map((row) => rawById.get(row.id) as string))}
          renderControls={(row, context) => effortControl(row, context.index)}
          onOpen={(row) => setInfoModelId(rawById.get(row.id) ?? null)}
          onRemove={(row) => {
            const index = rows.findIndex((r) => r.id === row.id);
            onChange(modelList.filter((_, j) => j !== index));
          }}
          removeLabel="Remove model"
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

        {modelList.length === 1 && (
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
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => onApply?.()} disabled={saving}>
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />}
              Apply
            </Button>
            <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => onDiscard?.()} disabled={saving}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Discard
            </Button>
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
          accountKind={entryAccountKind(infoModelId) ?? accountKindFor(providerRow(providerRows, resolveModel(infoModelId)!.provider))}
          onClose={() => setInfoModelId(null)}
        />
      )}
      <BillingConfirmDialog
        open={pendingAllow !== null}
        onOpenChange={(open) => {
          if (!open) setPendingAllow(null);
        }}
        biller={pendingAllow?.biller ?? ""}
        phrase={pendingAllow?.billing === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use"}
        uses={[{ label: pendingAllow ? `${pendingAllow.name} for chat, by itself and as a fallback` : "" }]}
        confirmLabel="Allow for chat"
        onConfirm={() => {
          const pending = pendingAllow;
          setPendingAllow(null);
          if (!pending) return;
          void writeSwitch(pending.key, "always").then((ok) => {
            if (!ok) return;
            setRefusal(null);
            onChange(pending.next);
          });
        }}
      />
    </>
  );
}
