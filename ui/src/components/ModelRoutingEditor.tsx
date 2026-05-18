import { useState, useCallback, useRef } from "react";
import {
  Loader2, Plus, Trash2, Check, GripVertical, RotateCcw,
  ArrowUp, ArrowDown,
} from "lucide-react";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ModelConfig {
  primary?: string;
  fallbacks?: string[];
}

// ---------------------------------------------------------------------------
// Helpers (exported for reuse)
// ---------------------------------------------------------------------------

export function toModelList(cfg: ModelConfig): string[] {
  const list: string[] = [];
  if (cfg.primary) list.push(cfg.primary);
  for (const fb of cfg.fallbacks ?? []) {
    if (!list.includes(fb)) list.push(fb);
  }
  return list;
}

export function fromModelList(list: string[]): ModelConfig {
  if (list.length === 0) return {};
  return {
    primary: list[0],
    fallbacks: list.length > 1 ? list.slice(1) : undefined,
  };
}

export function parseModelConfig(value: string | ModelConfig | undefined): ModelConfig {
  if (!value) return {};
  if (typeof value === "string") return { primary: value };
  return { primary: value.primary, fallbacks: value.fallbacks };
}

export function modelListsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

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
}: ModelRoutingEditorProps) {
  const [showPicker, setShowPicker] = useState(false);

  // --- Drag state ---
  const [dragging, setDragging] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const dragSrc = useRef<number | null>(null);

  const handlePickerSelect = useCallback((modelId: string) => {
    if (!modelList.includes(modelId)) {
      onChange([...modelList, modelId]);
    }
    setShowPicker(false);
  }, [modelList, onChange]);

  const handleRemoveModel = useCallback((modelId: string) => {
    onChange(modelList.filter((id) => id !== modelId));
  }, [modelList, onChange]);

  // Drag handlers
  const handleDragStart = useCallback((idx: number) => {
    dragSrc.current = idx;
    setDragging(idx);
  }, []);

  const handleDragOver = useCallback((idx: number) => {
    setOverIdx(idx);
  }, []);

  const handleDrop = useCallback((targetIdx: number) => {
    const srcIdx = dragSrc.current;
    if (srcIdx === null || srcIdx === targetIdx) {
      dragSrc.current = null;
      setDragging(null);
      setOverIdx(null);
      return;
    }
    const next = [...modelList];
    const [moved] = next.splice(srcIdx, 1);
    next.splice(targetIdx, 0, moved);
    onChange(next);
    dragSrc.current = null;
    setDragging(null);
    setOverIdx(null);
  }, [modelList, onChange]);

  const handleDragEnd = useCallback(() => {
    dragSrc.current = null;
    setDragging(null);
    setOverIdx(null);
  }, []);

  // Label resolver
  const resolveLabel = (id: string): string => {
    const m = connectedModels.find((m) => `${m.provider}/${m.id}` === id || m.id === id);
    return m?.name ?? id.split("/").pop() ?? id;
  };

  const resolveProvider = (id: string): string | undefined => {
    const parts = id.split("/");
    return parts.length >= 2 ? parts[0] : undefined;
  };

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
              const isDraggingThis = dragging === i;
              const isOver = overIdx === i && dragging !== null && dragging !== i;
              const provider = resolveProvider(modelId);

              return (
                <div
                  key={modelId}
                  draggable
                  onDragStart={() => handleDragStart(i)}
                  onDragOver={(e) => { e.preventDefault(); handleDragOver(i); }}
                  onDrop={() => handleDrop(i)}
                  onDragEnd={handleDragEnd}
                  className={`flex items-center gap-2 px-3 ${py} rounded-lg border transition-all ${
                    isDraggingThis
                      ? "opacity-40 border-border bg-muted/30"
                      : isOver
                        ? "border-primary/40 bg-primary/5"
                        : isPrimary
                          ? "border-destructive/30 bg-destructive/12"
                          : "border-border bg-muted/30"
                  } ${!isDraggingThis ? "cursor-grab active:cursor-grabbing" : ""}`}
                >
                  <div className="shrink-0 text-muted-foreground/40 hover:text-muted-foreground transition-colors">
                    <GripVertical className="w-4 h-4" />
                  </div>

                  <span className={`shrink-0 w-5 h-5 rounded text-[11px] font-bold flex items-center justify-center ${
                    isPrimary
                      ? "bg-destructive/12 text-destructive"
                      : "bg-muted text-muted-foreground/50"
                  }`}>
                    {i + 1}
                  </span>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground truncate">
                        {resolveLabel(modelId)}
                      </span>
                      {isPrimary && (
                        <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-destructive">
                          Primary
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 mt-0.5">
                      <span className="text-[11px] text-muted-foreground font-mono truncate">
                        {modelId}
                      </span>
                      {provider && (
                        <span className="text-[10px] text-muted-foreground/50 shrink-0">
                          {provider}
                        </span>
                      )}
                    </div>
                  </div>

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
              );
            })}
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
    </>
  );
}
