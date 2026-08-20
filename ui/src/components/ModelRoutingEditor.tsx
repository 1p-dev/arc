import { useState, useCallback, useEffect } from "react";
import {
  Loader2, Plus, Trash2, Check, GripVertical, RotateCcw,
  ArrowUp, ArrowDown, TriangleAlert,
} from "lucide-react";
import {
  hasWarningCapability,
  ModelCapabilityBadges,
  NOT_AGENTIC_INFO,
} from "@/components/ModelCapabilityBadges";
import { ModelInfoButton, ModelInfoModal } from "@/components/ModelInfoModal";
import { TriangleAlert as RouteWarnIcon } from "lucide-react";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ProviderLogo } from "@/components/ProviderLogo";
import { displayModelName, resolveProviderFamily } from "@/components/modelProviders";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import type { ModelConfig } from "@/components/model-routing";
import type { RoutingUnavailableModel } from "@/gateway/routing";
import { useReorderDrag } from "@/hooks/useReorderDrag";
import {
  availabilityPresentation,
  nearestAvailabilityDeadline,
  type AvailabilityChip,
} from "@/lib/modelAvailability";

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface ModelRoutingEditorProps {
  /** Current ordered model list (primary first, then fallbacks). */
  modelList: string[];
  /** Called when the list changes. */
  onChange: (list: string[]) => void;
  /** All available models from the gateway. */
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
   * SKIPS wherever they appear. Rows matching a flag (and rows that resolve to
   * no connected model at all) get an amber "Ignored" pill -- without it a
   * chain can silently shrink and an operator only finds out when a provider
   * cooldown has nothing to fail over to.
   */
  unavailableModels?: RoutingUnavailableModel[];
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
}: ModelRoutingEditorProps) {
  const [showPicker, setShowPicker] = useState(false);
  // Row whose full information modal is open (Info button on each row).
  const [infoModelId, setInfoModelId] = useState<string | null>(null);

  // --- Drag state ---
  // Pointer-driven, so reordering works by finger as well as mouse, and the
  // rows stay scrollable on touch (a `draggable` row swallows touch scroll on
  // iOS Safari). Only the grip is wired up. See useReorderDrag.

  const handlePickerSelect = useCallback((modelId: string) => {
    // Uniqueness by RESOLVED model, not raw string: "provider/id" and a bare
    // "id" naming the same catalogue row must not coexist in one chain.
    const refKey = (ref: string) => {
      const m = connectedModels.find((c) => `${c.provider}/${c.id}` === ref || c.id === ref);
      return m ? `${m.provider}/${m.id}` : ref;
    };
    if (!modelList.some((existing) => refKey(existing) === refKey(modelId))) {
      onChange([...modelList, modelId]);
    }
    setShowPicker(false);
  }, [modelList, onChange, connectedModels]);

  const handleRemoveModel = useCallback((modelId: string) => {
    onChange(modelList.filter((id) => id !== modelId));
  }, [modelList, onChange]);

  const handleReorder = useCallback((srcIdx: number, targetIdx: number) => {
    const next = [...modelList];
    const [moved] = next.splice(srcIdx, 1);
    next.splice(targetIdx, 0, moved);
    onChange(next);
  }, [modelList, onChange]);

  const reorder = useReorderDrag(handleReorder);

  // Label resolver
  const resolveLabel = (id: string): string => {
    const m = connectedModels.find((m) => `${m.provider}/${m.id}` === id || m.id === id);
    if (m) return displayModelName(m);
    return id.split("/").pop() ?? id;
  };

  // Capability grade of a row's model for the chain's serving role. Absent
  // capabilities or an undeclared role = unknown = no badge (same leniency
  // the gateway applies).
  const resolveRoleGrade = (id: string): "limited" | "unsupported" | undefined => {
    if (!role) return undefined;
    const m = connectedModels.find((m) => `${m.provider}/${m.id}` === id || m.id === id);
    const grade = m?.capabilities?.[role];
    return grade === "limited" || grade === "unsupported" ? grade : undefined;
  };

  // Capability + usage markers are shown on EVERY routing list regardless of
  // the chain's role -- routing chains drive agentic work by default, so the
  // explicit Agentic / Not-Agentic grade (and relative cost) belongs on each
  // row, never inferred from a blank.
  const resolveModel = (id: string) =>
    connectedModels.find((m) => `${m.provider}/${m.id}` === id || m.id === id);

  // Why the router would skip this row, if it would. ONLY the gateway's
  // routing_unavailable flags decide — the compiler writes a flag for every
  // chain entry it drops, so they are the authoritative signal. (A client-side
  // "not in connectedModels" heuristic was removed here: it false-positived on
  // alias/bare-id entries the gateway resolves fine.) A bare-id entry is
  // flagged under the gateway's normalized "provider/id" key, so bare rows
  // also match a flag by its model segment.
  const resolveIgnoredTitle = (id: string): string | undefined => {
    const m = resolveModel(id);
    const keys = m ? [`${m.provider}/${m.id}`, id] : [id];
    const bare = !id.includes("/");
    const flagged = unavailableModels?.find(
      (u) =>
        keys.includes(u.modelKey) ||
        (bare && u.modelKey.slice(u.modelKey.indexOf("/") + 1) === id),
    );
    if (!flagged) return undefined;
    if (flagged.reason === "operator_ignored") {
      return "Routing skips this model because it was manually ignored. Open its model information to unignore it.";
    }
    return flagged.reason === "model_not_found"
      ? "Routing skips this model: its provider reported it as not found. Open its model information to retry it, or remove or replace it."
      : "Routing skips this model: it is not in the model catalogue (removed, renamed, or its provider is gone). Remove or replace it — it cannot serve as a fallback.";
  };

  const resolveProvider = (id: string): string | undefined => {
    const parts = id.split("/");
    return parts.length >= 2 ? parts[0] : undefined;
  };

  // Account/provider-level availability chips (ruling 23), from the
  // models.list annotation the rows already carry. The MODEL level stays the
  // "Ignored" pill above -- the gateway's routing_unavailable flags are the
  // authoritative compile-skip signal -- so this renders only the levels that
  // pill cannot see: every account off or cooling, and the provider
  // intent-off marker. Same words as the chat picker (shared module).
  const resolveAvailabilityChips = (id: string): AvailabilityChip[] => {
    const annotation = resolveModel(id)?.availability;
    const presentation = availabilityPresentation(annotation, Date.now());
    if (!presentation) return [];
    const chips: AvailabilityChip[] = [];
    if (presentation.chip && annotation?.level !== "model") chips.push(presentation.chip);
    if (presentation.intentChip) chips.push(presentation.intentChip);
    return chips;
  };

  // Timed windows expire by read-side derivation only (no gateway event):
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

  const py = compact ? "py-2" : "py-2.5";

  return (
    <>
      <div className="space-y-4">
        {label && (
          <div>
            <h2 className={`${compact ? "text-sm" : "text-base"} font-semibold text-foreground mb-0.5`}>{label}</h2>
            {subtitle && (
              <p className="text-xs text-muted-foreground">{subtitle}</p>
            )}
          </div>
        )}

        {modelList.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center">
            <p className="text-sm text-muted-foreground">No models configured.</p>
            <button
              onClick={() => setShowPicker(true)}
              className="mt-2 text-sm text-primary hover:underline"
            >
              Add your first model
            </button>
          </div>
        ) : (
          <div className="space-y-1.5">
            {modelList.map((modelId, i) => {
              const isPrimary = i === 0;
              const isDraggingThis = reorder.activeIndex === i;
              const isOver =
                reorder.overIndex === i && reorder.activeIndex !== null && reorder.activeIndex !== i;
              const provider = resolveProvider(modelId) ?? resolveModel(modelId)?.provider;
              const roleGrade = resolveRoleGrade(modelId);
              const ignoredTitle = resolveIgnoredTitle(modelId);
              const availabilityChips = resolveAvailabilityChips(modelId);

              return (
                <div
                  key={modelId}
                  {...reorder.itemProps(i)}
                  className={`group flex items-center gap-2 px-3 ${py} rounded-xl border transition-all ${
                    isDraggingThis
                      ? "opacity-40 border-border bg-muted/30"
                      : isOver
                        ? "border-primary/40 bg-primary/5"
                        : isPrimary
                          ? "border-primary/30 bg-primary/[0.06] hover:shadow-sm"
                          : "border-border bg-muted/30 hover:shadow-sm"
                  }`}
                >
                  {/* Grip is the drag source; the rest of the row stays
                      scrollable on touch. Sized as a real touch target. */}
                  <div
                    {...reorder.handleProps(i)}
                    title="Drag to reorder"
                    aria-label={`Reorder ${resolveLabel(modelId)}`}
                    className="shrink-0 -ml-1.5 flex h-9 w-7 items-center justify-center cursor-grab active:cursor-grabbing text-muted-foreground/40 hover:text-muted-foreground transition-colors"
                  >
                    <GripVertical className="w-4 h-4" />
                  </div>

                  <span className={`shrink-0 w-4 text-center text-xs font-semibold tabular-nums ${
                    isPrimary ? "text-primary" : "text-muted-foreground/40"
                  }`}>
                    {i + 1}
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
                      <span className="text-sm font-medium text-foreground truncate">
                        {resolveLabel(modelId)}
                      </span>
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
                      {ignoredTitle && (
                        <span
                          className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-[10px] font-semibold text-amber-600 dark:text-amber-400"
                          title={ignoredTitle}
                        >
                          <TriangleAlert className="w-3 h-3" />
                          Ignored
                        </span>
                      )}
                      {availabilityChips.map((chip) => (
                        <span
                          key={chip.text}
                          title={chip.title}
                          className={
                            chip.tone === "warn"
                              ? "shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-[10px] font-semibold text-amber-600 dark:text-amber-400"
                              : "shrink-0 inline-flex items-center px-1.5 py-0.5 rounded border border-border bg-muted/40 text-[10px] font-semibold text-muted-foreground"
                          }
                        >
                          {chip.tone === "warn" && <TriangleAlert className="w-3 h-3" />}
                          {chip.text}
                        </span>
                      ))}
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
                        {resolveModel(modelId) && (
                          <ModelCapabilityBadges
                            capabilities={resolveModel(modelId)?.capabilities}
                            tokenUsage={resolveModel(modelId)?.tokenUsage}
                            onBadgeClick={() => setInfoModelId(modelId)}
                          />
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-0.5 shrink-0 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  {resolveModel(modelId) && (
                    <ModelInfoButton
                      onClick={() => setInfoModelId(modelId)}
                      warning={hasWarningCapability(resolveModel(modelId)?.capabilities)}
                    />
                  )}

                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        if (i === 0) return;
                        const next = [...modelList];
                        [next[i - 1], next[i]] = [next[i], next[i - 1]];
                        onChange(next);
                      }}
                      onMouseDown={(e) => e.stopPropagation()}
                      disabled={i === 0 || saving}
                      className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors disabled:opacity-30"
                      title="Move up (higher priority)"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        if (i === modelList.length - 1) return;
                        const next = [...modelList];
                        [next[i], next[i + 1]] = [next[i + 1], next[i]];
                        onChange(next);
                      }}
                      onMouseDown={(e) => e.stopPropagation()}
                      disabled={i === modelList.length - 1 || saving}
                      className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors disabled:opacity-30"
                      title="Move down (lower priority)"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <button
                    onClick={() => handleRemoveModel(modelId)}
                    disabled={saving}
                    className="p-1.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors shrink-0 disabled:opacity-50"
                    title="Remove model"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {modelList.length === 1 && (
          <div
            role="alert"
            className="flex items-start gap-3 px-4 py-3 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
          >
            <RouteWarnIcon className="w-5 h-5 shrink-0 mt-0.5" />
            <p className="text-sm leading-relaxed">
              <span className="font-semibold">This route has no automatic failover.</span>{" "}
              If this model reaches a quota or fails, the turn stops. No other model chain is
              appended automatically; add another model here to continue on failure.
            </p>
          </div>
        )}

        {/* Standing warning whenever the chain contains a non-agentic model:
            the per-row pill flags WHICH model; this explains the consequence. */}
        {modelList.some((id) => {
          const caps = resolveModel(id)?.capabilities;
          return caps?.agentic === "limited" || caps?.agentic === "unsupported";
        }) && (
          <div className="flex items-start gap-3.5 px-4 py-3.5 rounded-lg bg-red-600 text-white shadow-sm">
            <RouteWarnIcon className="w-8 h-8 shrink-0 mt-0.5" strokeWidth={2.25} />
            <p className="text-sm leading-relaxed">
              <span className="font-bold">You have selected a non-agentic LLM</span>, so runs
              routed here may fail to drive tools or multi-step work. {NOT_AGENTIC_INFO}
            </p>
          </div>
        )}

        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowPicker(true)}
            disabled={saving}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5 shrink-0" />
            Add model
          </button>
          {showActions && isDirty && (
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
      </div>

      {showPicker && (
        <ModelPickerModal
          models={connectedModels}
          connectedProviders={connectedProviders}
          onSelect={handlePickerSelect}
          onClose={() => setShowPicker(false)}
        />
      )}
      {infoModelId && resolveModel(infoModelId) && (
        <ModelInfoModal
          model={resolveModel(infoModelId)!}
          onClose={() => setInfoModelId(null)}
        />
      )}
    </>
  );
}
