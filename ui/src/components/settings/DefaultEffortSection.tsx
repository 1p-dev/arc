import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Brain, Loader2, Plus, X } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { ModelChoice } from "@/monitors/hooks";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EFFORT_LABELS, hasAdjustableEffort } from "@/lib/effort";

/**
 * Default effort editor — Settings → Models, Default tab (Phase 4 of the
 * effort-control feature). Two config knobs, written via the same
 * config.get / config.patch flow the other settings sections use:
 *
 *   - `agents.defaults.thinkingDefault` — the GLOBAL default effort for every
 *     chat that has not set its own level (the composer chip / /think win).
 *   - `agents.defaults.models["provider/model"].params.thinking` — per-model
 *     overrides, which outrank the global default (resolveThinkingDefault in
 *     easyclaw/src/agents/model-selection.ts).
 *
 * When neither is set, each model's catalogue effort spec supplies its own
 * default — that is the recommended state, so the global control's first
 * option is "Per-model default". Levels a model doesn't support are clamped
 * server-side at run time (reconcileThinkLevel), so a global "xhigh" is safe
 * everywhere.
 */

const GLOBAL_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive"];
/** Sentinel for the unset option — Radix Select forbids empty-string values. */
const MODEL_DEFAULT = "__model_default__";

interface ConfigPayload {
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

interface PerModelEntry {
  ref: string;
  level: string;
}

function readPerModelEntries(payload: ConfigPayload): PerModelEntry[] {
  const models = payload.config?.agents?.defaults?.models ?? {};
  const out: PerModelEntry[] = [];
  for (const [ref, cfg] of Object.entries(models)) {
    const level = cfg?.params?.thinking;
    if (typeof level === "string" && level) out.push({ ref, level });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref));
}

export function DefaultEffortCard({ connectedModels }: { connectedModels: ModelChoice[] }) {
  const gw = useGateway();
  const { status } = useGatewayStatus();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [globalDefault, setGlobalDefault] = useState<string | null>(null);
  const [perModel, setPerModel] = useState<PerModelEntry[]>([]);
  // The "add override" draft row: a model picked but no level applied yet.
  const [addingRef, setAddingRef] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    if (status !== "connected") return;
    setLoading(true);
    try {
      const res = await gw.request("config.get", {});
      if (res.ok) {
        const payload = res.payload as ConfigPayload;
        const raw = payload.config?.agents?.defaults?.thinkingDefault;
        setGlobalDefault(typeof raw === "string" && raw ? raw : null);
        setPerModel(readPerModelEntries(payload));
      }
    } finally {
      setLoading(false);
    }
  }, [gw, status]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const applyPatch = useCallback(
    async (patch: Record<string, unknown>, successMsg: string) => {
      setSaving(true);
      try {
        const getRes = await gw.request("config.get", {});
        if (!getRes.ok) throw new Error("Failed to read config");
        const freshHash = (getRes.payload as ConfigPayload).hash;
        // [g1-patch] config.patch requires acknowledged_skills_loaded:true; the
        // UI acknowledges on the operator's behalf (human-supervised).
        const params: Record<string, unknown> = {
          raw: JSON.stringify(patch),
          acknowledged_skills_loaded: true,
        };
        if (freshHash) params.baseHash = freshHash;
        const patchRes = await gw.request("config.patch", params);
        if (!patchRes.ok) {
          throw new Error((patchRes.error as { message?: string })?.message ?? "Patch failed");
        }
        toast.success(successMsg);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(`Couldn't save default effort: ${msg}`);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [gw],
  );

  const setGlobal = useCallback(
    async (level: string | null) => {
      const prev = globalDefault;
      setGlobalDefault(level);
      const ok = await applyPatch(
        { agents: { defaults: { thinkingDefault: level } } },
        level
          ? `Default effort set to ${EFFORT_LABELS[level]?.full ?? level}`
          : "Default effort follows each model's own default",
      );
      if (!ok) setGlobalDefault(prev);
    },
    [applyPatch, globalDefault],
  );

  const setModelLevel = useCallback(
    async (ref: string, level: string | null) => {
      const prev = perModel;
      setPerModel((entries) => {
        const rest = entries.filter((e) => e.ref !== ref);
        return level ? [...rest, { ref, level }].sort((a, b) => a.ref.localeCompare(b.ref)) : rest;
      });
      const ok = await applyPatch(
        { agents: { defaults: { models: { [ref]: { params: { thinking: level } } } } } },
        level
          ? `${ref} defaults to ${EFFORT_LABELS[level]?.full ?? level}`
          : `Removed the effort override for ${ref}`,
      );
      if (!ok) setPerModel(prev);
    },
    [applyPatch, perModel],
  );

  // Models offered for a NEW override: adjustable effort, not already listed.
  const addableModels = useMemo(() => {
    const taken = new Set(perModel.map((e) => e.ref));
    return connectedModels
      .filter((m) => hasAdjustableEffort(m.effort))
      .map((m) => ({ ...m, ref: `${m.provider}/${m.id}` }))
      .filter((m) => !taken.has(m.ref))
      .sort((a, b) => a.ref.localeCompare(b.ref));
  }, [connectedModels, perModel]);

  /** Level options for one override row: the model's own spec when known
   *  (uncurated refs fall back to the full scale — the server clamps). */
  const levelsForRef = useCallback(
    (ref: string): string[] => {
      const m = connectedModels.find((x) => `${x.provider}/${x.id}` === ref);
      return m?.effort?.levels?.length ? m.effort.levels : GLOBAL_LEVELS;
    },
    [connectedModels],
  );

  return (
    <div className="rounded-xl border border-border p-4 space-y-4">
      <div className="flex items-start gap-2.5">
        <Brain className="w-4 h-4 shrink-0 mt-0.5 text-brand-icon" />
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold">Default effort</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            How hard models think when a chat hasn't set its own level (the chat's effort control
            always wins). Per-model overrides outrank the global default; levels a model doesn't
            support snap to the nearest one it does.
          </p>
        </div>
        {(loading || saving) && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
      </div>

      {/* Global default */}
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm">All models</span>
        <Select
          value={globalDefault ?? MODEL_DEFAULT}
          onValueChange={(v) => void setGlobal(v === MODEL_DEFAULT ? null : v)}
          disabled={loading || saving}
        >
          <SelectTrigger className="h-8 w-56 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={MODEL_DEFAULT} className="text-xs">
              Per-model default (recommended)
            </SelectItem>
            {GLOBAL_LEVELS.map((level) => (
              <SelectItem key={level} value={level} className="text-xs">
                {EFFORT_LABELS[level]?.full ?? level}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Per-model overrides */}
      {(perModel.length > 0 || addingRef !== null) && (
        <div className="space-y-1.5">
          {perModel.map((entry) => (
            <div key={entry.ref} className="flex items-center justify-between gap-3">
              <span className="text-xs font-mono truncate">{entry.ref}</span>
              <span className="flex items-center gap-1 shrink-0">
                <Select
                  value={entry.level}
                  onValueChange={(v) => void setModelLevel(entry.ref, v)}
                  disabled={saving}
                >
                  <SelectTrigger className="h-7 w-36 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {levelsForRef(entry.ref).map((level) => (
                      <SelectItem key={level} value={level} className="text-xs">
                        {EFFORT_LABELS[level]?.full ?? level}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <button
                  type="button"
                  onClick={() => void setModelLevel(entry.ref, null)}
                  disabled={saving}
                  className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                  title={`Remove the override for ${entry.ref}`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            </div>
          ))}
          {addingRef !== null && (
            <div className="flex items-center justify-between gap-3">
              <Select value={addingRef || undefined} onValueChange={(v) => setAddingRef(v)}>
                <SelectTrigger className="h-7 flex-1 text-xs">
                  <SelectValue placeholder="Pick a model…" />
                </SelectTrigger>
                <SelectContent>
                  {addableModels.map((m) => (
                    <SelectItem key={m.ref} value={m.ref} className="text-xs font-mono">
                      {m.ref}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="flex items-center gap-1 shrink-0">
                <Select
                  value={undefined}
                  onValueChange={(v) => {
                    if (!addingRef) return;
                    setAddingRef(null);
                    void setModelLevel(addingRef, v);
                  }}
                  disabled={!addingRef || saving}
                >
                  <SelectTrigger className="h-7 w-36 text-xs">
                    <SelectValue placeholder="Level…" />
                  </SelectTrigger>
                  <SelectContent>
                    {(addingRef ? levelsForRef(addingRef) : GLOBAL_LEVELS).map((level) => (
                      <SelectItem key={level} value={level} className="text-xs">
                        {EFFORT_LABELS[level]?.full ?? level}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <button
                  type="button"
                  onClick={() => setAddingRef(null)}
                  className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                  title="Cancel"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            </div>
          )}
        </div>
      )}

      {addingRef === null && (
        <button
          type="button"
          onClick={() => setAddingRef("")}
          disabled={loading || saving || addableModels.length === 0}
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
        >
          <Plus className="w-3.5 h-3.5" /> Model-specific default
        </button>
      )}
    </div>
  );
}
