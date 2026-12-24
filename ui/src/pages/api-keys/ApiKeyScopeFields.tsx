import { useId, useMemo, useState } from "react";
import { Check, ChevronDown, Layers, Search, SlidersHorizontal, TriangleAlert, X } from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import {
  FAINT_SCROLL,
  OK_TEXT,
  ROW_BASE,
  ROW_CURRENT,
  ROW_HOVER,
  SEARCH_FIELD,
} from "@/components/chat/model-picker/pickerStyles";
import { Notice, NoticeText } from "@/components/ui/notice";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import type { AccountPool } from "@/gateway/accountPools";
import { cn } from "@/lib/utils";
import { POOLS_LOAD_FAILED_MESSAGE, resolveKeyPool } from "./key-format";

export type ModelChoice = {
  /** Canonical `provider/model` identifier sent to `apikeys.create` / `apikeys.update`. */
  id: string;
  provider: string;
  name: string;
};

/**
 * Optional account pool field for plain LLM-endpoint API keys.
 * Reuses `AccountPoolChooser` so the pool list, counts and warnings match the rest of Arc.
 */
export function ApiKeyPoolField({
  pools,
  poolsLoading = false,
  poolsError = null,
  poolsSupported = true,
  value,
  onChange,
  disabled = false,
}: {
  pools: readonly AccountPool[];
  poolsLoading?: boolean;
  poolsError?: string | null;
  poolsSupported?: boolean;
  value: string | null;
  onChange: (poolId: string | null) => void;
  disabled?: boolean;
}) {
  const fieldId = useId();
  const resolved = resolveKeyPool({ poolId: value }, pools, { loading: poolsLoading, error: poolsError });
  const fieldLoading = Boolean(poolsLoading);
  const fieldUnavailable =
    !fieldLoading && (resolved.kind === "unavailable" || (Boolean(poolsError) && !poolsSupported));
  const danglingPoolId = resolved.kind === "deleted" ? resolved.poolId : null;
  const placeholderLabel = fieldLoading ? "Loading account pools…" : "Pool not loaded";

  return (
    <div className="space-y-1.5 text-sm">
      <label htmlFor={fieldId} className="block font-medium">
        Account pool
      </label>
      {fieldLoading || fieldUnavailable ? (
        <button
          id={fieldId}
          type="button"
          disabled
          aria-label={`Account pool for this key: ${placeholderLabel}`}
          aria-haspopup="listbox"
          data-pool-dropdown
          data-api-key-pool-field
          className="group flex h-9 w-full min-w-0 items-center gap-2 rounded-[10px] bg-card px-3 text-left text-sm text-muted-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))] disabled:cursor-not-allowed disabled:opacity-50 [@media(pointer:coarse)]:h-11"
        >
          <Layers className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{placeholderLabel}</span>
          <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      ) : (
        <AccountPoolChooser
          id={fieldId}
          variant="dropdown"
          pools={pools}
          value={value}
          onChange={onChange}
          allowInherit
          unsetOption={{
            label: "Default behaviour",
            detail: "Use your installation's default pool and routing",
          }}
          danglingPoolId={danglingPoolId}
          danglingLabel="Pool deleted"
          disabled={disabled}
          label="Account pool for this key"
          triggerData={{ "data-api-key-pool-field": true }}
          className="max-w-none"
        />
      )}
      {fieldLoading ? null : fieldUnavailable ? (
        <Notice tone="warning" accent compact role="alert" data-api-key-pool-unavailable-notice>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>{POOLS_LOAD_FAILED_MESSAGE}</NoticeText>
        </Notice>
      ) : resolved.kind === "deleted" ? (
        <Notice tone="danger" accent compact role="alert" data-api-key-pool-deleted-notice>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>
            The pool this key was bound to was deleted, so this key is blocked. Choose another pool to restore access.
          </NoticeText>
        </Notice>
      ) : resolved.kind === "bound" && resolved.chatOff ? (
        <Notice tone="warning" accent compact role="status" data-api-key-pool-chatoff-notice>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>
            Chat is switched off in {resolved.pool.name}, so model calls with this key will be refused until Chat is turned back on or you choose another pool.
          </NoticeText>
        </Notice>
      ) : (
        <p className="text-xs text-muted-foreground">
          Bills only the chosen pool. Leave as Default behaviour to follow your installation&rsquo;s default routing.
        </p>
      )}
    </div>
  );
}

/**
 * Optional allowed-models multi-picker for plain LLM-endpoint API keys.
 * Default (`null`) allows every model the chosen pool can serve; picking one or more
 * models restricts the key to those canonical `provider/model` IDs.
 */
export function AllowedModelsField({
  models,
  value,
  onChange,
  disabled = false,
}: {
  models: readonly ModelChoice[];
  /** `null` = all models in the pool; non-empty array = restricted allowlist. */
  value: string[] | null;
  onChange: (next: string[] | null) => void;
  disabled?: boolean;
}) {
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const selected = useMemo(() => new Set(value ?? []), [value]);

  // Preserve any stored model IDs that are not currently in `models.list` so editing never drops them.
  const allOptions = useMemo(() => {
    const known = new Map<string, ModelChoice>();
    for (const m of models) {
      known.set(m.id, m);
    }
    for (const id of value ?? []) {
      if (!known.has(id)) {
        const provider = id.includes("/") ? id.split("/")[0] : "";
        known.set(id, { id, provider, name: id });
      }
    }
    return Array.from(known.values());
  }, [models, value]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allOptions;
    return allOptions.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q),
    );
  }, [allOptions, query]);

  const toggleModel = (id: string) => {
    const next = new Set(value ?? []);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    // Never produce an empty array: clearing the last model returns cleanly to all models in the pool.
    onChange(next.size === 0 ? null : Array.from(next));
  };

  const removeModel = (id: string) => {
    if (!value) return;
    const next = value.filter((entry) => entry !== id);
    onChange(next.length === 0 ? null : next);
  };

  const selectedCount = value?.length ?? 0;
  const triggerText =
    selectedCount === 0
      ? "All models in the pool"
      : `${selectedCount} ${selectedCount === 1 ? "model" : "models"} allowed`;

  return (
    <div className="space-y-1.5 text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={fieldId} className="font-medium">
          Allowed models
        </label>
        {selectedCount > 0 ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange(null)}
            className="text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
            data-allowed-models-reset
          >
            Allow all
          </button>
        ) : null}
      </div>

      <ResponsivePopover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setQuery("");
        }}
        title="Allowed models"
        description="Choose which models this key may call."
        popover={{
          align: "start",
          side: "bottom",
          sideOffset: 6,
          collisionPadding: 12,
          // Keep the multi-select open inside a modal Dialog: Dialog's FocusScope pulls focus back
          // from portaled PopoverContent, which would otherwise trigger Popover's onFocusOutside close.
          onOpenAutoFocus: (event) => event.preventDefault(),
          onFocusOutside: (event) => event.preventDefault(),
          className:
            "flex max-h-[min(24rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))] w-[min(24rem,calc(100vw-24px))] flex-col overflow-hidden rounded-[14px] p-0",
        }}
        trigger={
          <button
            id={fieldId}
            type="button"
            disabled={disabled}
            aria-label={`Allowed models: ${triggerText}`}
            aria-haspopup="listbox"
            data-allowed-models-trigger
            className={cn(
              "group flex h-9 w-full min-w-0 items-center gap-2 rounded-[10px] bg-card px-3 text-left text-sm text-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))] transition-colors hover:bg-accent aria-expanded:bg-accent disabled:cursor-not-allowed disabled:opacity-50 [@media(pointer:coarse)]:h-11",
            )}
          >
            <SlidersHorizontal className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{triggerText}</span>
            <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
        }
      >
        {() => (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="p-1.5">
              <button
                type="button"
                role="option"
                aria-selected={selectedCount === 0}
                data-allowed-model-all
                onClick={() => {
                  onChange(null);
                  setOpen(false);
                }}
                className={cn(
                  ROW_BASE,
                  ROW_HOVER,
                  "items-start py-2 [@media(pointer:coarse)]:min-h-11",
                  selectedCount === 0 && ROW_CURRENT,
                )}
              >
                <span aria-hidden="true" className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                  {selectedCount === 0 ? <Check className={cn("h-4 w-4", OK_TEXT)} /> : null}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">All models in the pool</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    Allow every model served by the chosen pool
                  </span>
                </span>
              </button>
            </div>

            <div aria-hidden="true" className="mx-3 h-px bg-border" />

            <div className="px-2.5 pb-1.5 pt-2">
              <div className={SEARCH_FIELD}>
                <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <input
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Filter models…"
                  aria-label="Filter models"
                  className="w-full min-w-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
              </div>
            </div>

            <div
              role="listbox"
              aria-multiselectable="true"
              aria-label="Specific models"
              className={cn("min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5", FAINT_SCROLL)}
            >
              {filtered.length === 0 ? (
                <p className="px-3 py-4 text-center text-xs text-muted-foreground">No matching models.</p>
              ) : (
                <div className="flex flex-col gap-px">
                  {filtered.map((model) => {
                    const isPicked = selected.has(model.id);
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="option"
                        aria-selected={isPicked}
                        data-allowed-model-option={model.id}
                        onClick={() => toggleModel(model.id)}
                        className={cn(
                          ROW_BASE,
                          ROW_HOVER,
                          "items-center py-2 [@media(pointer:coarse)]:min-h-11",
                          isPicked && ROW_CURRENT,
                        )}
                      >
                        <span aria-hidden="true" className="flex h-4 w-4 shrink-0 items-center justify-center">
                          {isPicked ? <Check className={cn("h-4 w-4", OK_TEXT)} /> : null}
                        </span>
                        {model.provider ? (
                          <ProviderLogo
                            providerId={model.provider}
                            name={model.name}
                            className="h-4 w-4 shrink-0 rounded"
                          />
                        ) : null}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-foreground">{model.name}</span>
                          <span className="block truncate font-mono text-[11px] text-muted-foreground">
                            {model.id}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </ResponsivePopover>

      {selectedCount > 0 && value ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5" data-allowed-models-chips>
          {value.map((modelId) => (
            <span
              key={modelId}
              className="inline-flex max-w-full items-center gap-1 rounded-[7px] bg-[#f1f0ec] px-2 py-1 font-mono text-[11px] text-foreground dark:bg-sidebar-primary"
            >
              <span className="truncate">{modelId}</span>
              <button
                type="button"
                disabled={disabled}
                data-chip-remove
                onClick={() => removeModel(modelId)}
                aria-label={`Remove ${modelId}`}
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-background hover:text-foreground disabled:opacity-50"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <p className="text-xs text-muted-foreground">
        {selectedCount > 0
          ? "Requests for any model outside this list are refused."
          : "All models in the pool are allowed. Pick specific models to restrict this key; anything else is refused."}
      </p>
    </div>
  );
}
