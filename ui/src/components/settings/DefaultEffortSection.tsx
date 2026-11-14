import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Brain, Check, ChevronDown, Loader2, Plus, Search, X } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import type { AccountKind } from "@/lib/accountKind";
import { accountKindFor, sharedAccountKind } from "@/lib/providerAccountKind";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import {
  collapseProviderRows,
  displayModelName,
  groupModelsByFamily,
  providerRow,
  resolveProviderFamily,
} from "@/components/modelProviders";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EffortButton } from "@/components/routing-list/EffortButton";
import { EFFORT_LABELS, clampEffortToSpec, effortName, effortShape, hasAdjustableEffort } from "@/lib/effort";
import {
  MODEL_LIST_CONTAINER,
  MODEL_ROW_DIVIDER,
  MODEL_ROW_PRIMARY_FILL,
} from "@/components/model-row-surface";

/**
 * Default effort editor for Settings → Agent Models → Effort. Two config
 * knobs, written via the same
 * config.get / config.patch flow the other settings sections use:
 *
 *   - `agents.defaults.thinkingDefault` — the GLOBAL default effort for every
 *     chat that has not set its own level (the composer chip / /think win).
 *   - `agents.defaults.models["provider/model"].params.thinking` — per-model
 *     overrides, which outrank the global default (resolveThinkingDefault in
 *     runtime/src/agents/model-selection.ts).
 *
 * When neither is set, an agent-specific default may apply before the model's
 * catalogue effort spec. Leaving the global control unset is the recommended
 * state, so its first option is "Per-model default". Levels a model doesn't
 * support are clamped server-side at run time (reconcileThinkLevel), so a
 * global "xhigh" is safe everywhere.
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

type EffortModelChoice = ModelChoice & { ref: string };

function readPerModelEntries(payload: ConfigPayload): PerModelEntry[] {
  const models = payload.config?.agents?.defaults?.models ?? {};
  const out: PerModelEntry[] = [];
  for (const [ref, cfg] of Object.entries(models)) {
    const level = cfg?.params?.thinking;
    if (typeof level === "string" && level) out.push({ ref, level });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref));
}

function effortLevelLabel(level: string): string {
  return EFFORT_LABELS[level]?.full ?? level;
}

function sortEffortModels(a: EffortModelChoice, b: EffortModelChoice): number {
  const aRecommended = a.recommended === true;
  const bRecommended = b.recommended === true;
  if (aRecommended !== bRecommended) return aRecommended ? -1 : 1;
  return displayModelName(a).localeCompare(displayModelName(b));
}

export function EffortModelPicker({
  models,
  value,
  onValueChange,
  disabled,
  accountKindOf,
}: {
  models: EffortModelChoice[];
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  /** The kind of account behind a provider ("API", "Subscription" or "Included"), for the label beside it. */
  accountKindOf?: (provider: string) => AccountKind | undefined;
}) {
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const selected = models.find((model) => model.ref === value);
  const groups = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const filtered = needle
      ? models.filter((model) => {
          const family = resolveProviderFamily(model.provider);
          return [
            displayModelName(model),
            model.name,
            model.provider,
            family.label,
            model.ref,
            model.tagline ?? "",
          ]
            .join(" ")
            .toLowerCase()
            .includes(needle);
        })
      : models;
    return groupModelsByFamily([...filtered].sort(sortEffortModels));
  }, [models, search]);

  const setPickerOpen = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setSearch("");
  }, []);

  return (
    <Popover open={open} onOpenChange={setPickerOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label="Choose a model for an effort override"
          aria-expanded={open}
          className="group flex h-11 min-w-0 flex-1 items-center justify-between gap-2 rounded-xl border border-input bg-background px-3 text-left text-xs ring-offset-background transition-colors hover:bg-accent/50 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 sm:h-8"
        >
          <span className="min-w-0 flex-1">
            {selected ? (
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="truncate font-medium text-foreground">
                  {displayModelName(selected)}
                </span>
                <span className="truncate font-mono text-[10px] text-muted-foreground">
                  {selected.ref}
                </span>
              </span>
            ) : (
              <span className="text-muted-foreground">Choose a model…</span>
            )}
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        arrow
        collisionPadding={8}
        onOpenAutoFocus={(event) => {
          if (isMobile) event.preventDefault();
        }}
        className="w-[min(32rem,calc(100vw-2rem))] p-0"
      >
        <div className="relative border-b border-border">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search connected models…"
            aria-label="Search connected models"
            className="h-11 w-full rounded-t-xl bg-transparent pl-9 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div className="max-h-[22rem] overflow-y-auto py-1">
          {groups.map(({ family, models: familyModels }) => (
            <div key={family.id}>
              <div className="sticky top-0 z-[1] flex items-center gap-2 bg-popover/95 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground backdrop-blur-sm">
                {family.logo ? (
                  <img src={family.logo} alt="" className="h-3.5 w-3.5 rounded-sm object-contain" />
                ) : (
                  <span className="h-2 w-2 rounded-full bg-muted-foreground/40" />
                )}
                {family.label}
                <AccountKindLabel
                  kind={sharedAccountKind(
                    [...new Set(familyModels.map((model) => model.provider))].map((provider) => accountKindOf?.(provider)),
                  )}
                  className="normal-case tracking-normal"
                />
              </div>
              {familyModels.map((model) => {
                const levels = model.effort?.levels ?? [];
                return (
                  <button
                    key={model.ref}
                    type="button"
                    aria-label={`Select ${displayModelName(model)} (${model.ref})`}
                    onClick={() => {
                      onValueChange(model.ref);
                      setPickerOpen(false);
                    }}
                    className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {displayModelName(model)}
                        </span>
                        {model.recommended && (
                          <span className="rounded-full bg-brand-icon/10 px-1.5 py-0.5 text-[9px] font-semibold text-brand-icon">
                            Recommended
                          </span>
                        )}
                        <AccountKindLabel kind={accountKindOf?.(model.provider)} />
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                        {model.ref}
                      </div>
                    </div>
                    <div className="max-w-[45%] shrink-0 text-right text-[10px] leading-4 text-muted-foreground">
                      <div>
                        Default {effortLevelLabel(model.effort?.default ?? "")}
                      </div>
                      <div className="truncate">
                        {levels.map(effortLevelLabel).join(" · ")}
                      </div>
                    </div>
                    <Check
                      className={cn(
                        "h-4 w-4 shrink-0 text-brand-icon",
                        value === model.ref ? "opacity-100" : "opacity-0",
                      )}
                    />
                  </button>
                );
              })}
            </div>
          ))}
          {groups.length === 0 && (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              No connected effort-capable models found.
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * A model's own default effort, as the chat picker's control (Frank,
 * 2026-11-14: "the 'effort' dropdown is ugly"): the effort button, whose "Use
 * the default" takes the override away. A level the model cannot think at says
 * what it runs at; a model with no levels to choose shows its level as words.
 */
function OverrideEffort({
  name,
  spec,
  level,
  onChange,
  disabled,
}: {
  name: string;
  spec: ModelChoice["effort"];
  level: string;
  onChange: (level: string | null) => void;
  disabled: boolean;
}) {
  const shape = effortShape(spec);
  if (!spec || (shape !== "bar" && shape !== "switch")) {
    return (
      <span className="inline-flex h-8 items-center gap-1 rounded-full bg-muted px-3 text-xs" data-effort-level={level}>
        <span className="text-muted-foreground">Effort</span>
        <span className="font-semibold">{effortLevelLabel(level)}</span>
      </span>
    );
  }
  const runsAt = spec.levels.includes(level) ? null : clampEffortToSpec(level, spec);
  return (
    <span className="flex items-center gap-1.5">
      <EffortButton modelName={name} spec={spec} level={level} onChange={onChange} disabled={disabled} />
      {runsAt ? (
        <span
          data-effort-clamped
          title={`${name} cannot think at ${effortLevelLabel(level)}; it runs at ${effortName(runsAt)}.`}
          className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
        >
          runs at {effortName(runsAt)}
        </span>
      ) : null}
    </span>
  );
}

export function DefaultEffortCard({
  connectedModels,
  connectedProviders,
}: {
  connectedModels: ModelChoice[];
  /** The connected accounts, for the kind beside each provider in the model picker. */
  connectedProviders?: ProviderMeta[];
}) {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const providerRows = useMemo(() => collapseProviderRows(connectedProviders), [connectedProviders]);
  const accountKindOf = useCallback(
    (provider: string) => accountKindFor(providerRow(providerRows, provider)),
    [providerRows],
  );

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

  useEffect(
    () => gw.on("config.changed", () => void loadConfig()),
    [gw, loadConfig],
  );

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
      .filter((m) => !taken.has(m.ref));
  }, [connectedModels, perModel]);

  const addingModel = addingRef ? connectedModels.find((m) => `${m.provider}/${m.id}` === addingRef) : undefined;

  return (
    <div className="rounded-xl bg-card shadow-surface p-4 space-y-5 sm:p-5">
      <div className="flex items-start gap-2.5">
        <Brain className="w-4 h-4 shrink-0 mt-0.5 text-brand-icon" />
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold">Default effort</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            How hard models think when nothing more specific says otherwise. A chat's own effort
            control wins, then a level set on a routing entry for that work, then these: per-model
            overrides outrank the global default, and levels a model doesn't support snap to the
            nearest one it does.
          </p>
        </div>
        {(loading || saving) && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
      </div>

      {/* Global default */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div>
          <div className="text-sm font-medium">All models</div>
          <div className="text-xs text-muted-foreground">Used when a model has no override.</div>
        </div>
        <Select
          value={globalDefault ?? MODEL_DEFAULT}
          onValueChange={(v) => void setGlobal(v === MODEL_DEFAULT ? null : v)}
          disabled={loading || saving}
        >
          <SelectTrigger aria-label="Global effort default" className="h-11 w-full text-xs sm:h-8 sm:w-60">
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
        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">Model defaults</div>
          <div className={MODEL_LIST_CONTAINER}>
          {perModel.map((entry) => {
            const model = connectedModels.find((item) => `${item.provider}/${item.id}` === entry.ref);
            return (
              <div
                key={entry.ref}
                className={cn(
                  "flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3",
                  MODEL_ROW_DIVIDER,
                )}
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">
                    {model ? displayModelName(model) : entry.ref}
                  </span>
                  {model && (
                    <span className="block truncate font-mono text-[10px] text-muted-foreground">
                      {entry.ref}
                    </span>
                  )}
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  <OverrideEffort
                    name={model ? displayModelName(model) : entry.ref}
                    spec={model?.effort}
                    level={entry.level}
                    onChange={(level) => void setModelLevel(entry.ref, level)}
                    disabled={saving}
                  />
                  <button
                    type="button"
                    onClick={() => void setModelLevel(entry.ref, null)}
                    disabled={saving}
                    aria-label={`Remove the effort override for ${entry.ref}`}
                    className="flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 sm:h-8 sm:w-8"
                    title={`Remove the override for ${entry.ref}`}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </span>
              </div>
            );
          })}
          {addingRef !== null && (
            <div
              className={cn(
                "flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3",
                MODEL_ROW_DIVIDER,
                MODEL_ROW_PRIMARY_FILL,
              )}
            >
              <EffortModelPicker
                models={addableModels}
                value={addingRef}
                onValueChange={setAddingRef}
                disabled={saving}
                accountKindOf={accountKindOf}
              />
              <span className="flex items-center gap-1 shrink-0">
                <EffortButton
                  modelName={addingModel ? displayModelName(addingModel) : "the new model"}
                  spec={addingModel?.effort}
                  level={null}
                  onChange={(level) => {
                    if (!addingRef || !level) return;
                    setAddingRef(null);
                    void setModelLevel(addingRef, level);
                  }}
                  disabled={!addingRef || saving}
                />
                <button
                  type="button"
                  onClick={() => setAddingRef(null)}
                  aria-label="Cancel adding a model effort override"
                  className="flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground sm:h-8 sm:w-8"
                  title="Cancel"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            </div>
          )}
          </div>
        </div>
      )}

      {addingRef === null && (
        <button
          type="button"
          onClick={() => setAddingRef("")}
          disabled={loading || saving || addableModels.length === 0}
          className="flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 sm:min-h-8"
        >
          <Plus className="w-3.5 h-3.5" /> Model-specific default
        </button>
      )}
    </div>
  );
}
