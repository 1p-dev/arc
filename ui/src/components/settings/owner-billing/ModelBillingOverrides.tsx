import { BillingChip } from "@/components/routing-list/BillingChip";
import type { BillingPhrase } from "@/lib/billingPhrase";
import {
  findModelOverride,
  OWNER_BILLING_MODE_LABELS,
  OWNER_BILLING_MODES,
  type OwnerBillingChoice,
  type OwnerBillingMode,
  type OwnerBillingView,
  ownerBillingModelSetter,
} from "@/lib/ownerBilling";
import { cn } from "@/lib/utils";

export type OwnerBillingModelItem = {
  id: string;
  name: string;
};

function effectivePhraseFor(
  connectionDefault: OwnerBillingChoice,
  modelOverride: OwnerBillingMode | undefined,
  keyless?: boolean,
): BillingPhrase {
  const active = modelOverride ?? connectionDefault;
  if (active === "flat_rate") return "in_your_plan";
  if (active === "free") return "free";
  if (active === "pay_per_use") return "pay_per_use";
  return keyless ? "free" : "pay_per_use";
}

/**
 * Per-model billing overrides drawer inside `AccountOwnerBilling`: each model
 * on the connection shows its effective billing chip ("In your plan" for Flat
 * rate, "Free", or "Pay per use") and a selector defaulting to the connection
 * setting.
 */
export function ModelBillingOverrides({
  profileId,
  ownerBilling,
  models,
  keyless,
  busyModel,
  disabled,
  onSetModel,
  onClearAll,
}: {
  profileId: string;
  ownerBilling: OwnerBillingView;
  models: readonly OwnerBillingModelItem[];
  keyless?: boolean;
  busyModel?: string | null;
  disabled?: boolean;
  onSetModel?: (modelId: string, mode: OwnerBillingMode | null) => void;
  onClearAll?: () => void;
}) {
  const connectionDefault: OwnerBillingChoice = ownerBilling.default?.mode ?? "not_set";
  const defaultLabel = OWNER_BILLING_MODE_LABELS[connectionDefault];

  // Combine discovered/listed models with any stored overrides whose model isn't currently listed.
  const seen = new Set<string>();
  const rows: OwnerBillingModelItem[] = [];
  for (const m of models) {
    const key = m.id.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push(m);
  }
  for (const overrideId of Object.keys(ownerBilling.models)) {
    const key = overrideId.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push({ id: overrideId, name: overrideId });
  }

  const overrideCount = Object.keys(ownerBilling.models).length;

  return (
    <div
      className="mt-2 space-y-1.5 rounded-xl border border-border/70 bg-background/60 p-2.5"
      data-owner-billing-models={profileId}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          Each model inherits <span className="text-foreground">{defaultLabel}</span> unless overridden below.
        </span>
        {overrideCount > 0 && onClearAll ? (
          <button
            type="button"
            disabled={disabled}
            onClick={onClearAll}
            data-owner-billing-reset-models
            className="shrink-0 text-[11px] font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
          >
            Reset overrides
          </button>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <p className="py-2 text-xs text-muted-foreground">No models listed for this connection yet.</p>
      ) : (
        <div role="list" className="divide-y divide-border/60">
          {rows.map((model) => {
            const override = findModelOverride(ownerBilling, model.id);
            const effective = effectivePhraseFor(connectionDefault, override?.mode, keyless);
            const value = override?.mode ?? "default";
            const rowBusy = disabled || busyModel === model.id;
            return (
              <div
                key={model.id}
                role="listitem"
                data-owner-billing-model={model.id}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="truncate text-xs font-medium text-foreground">{model.name}</span>
                  <BillingChip phrase={effective} className="shrink-0" />
                  {override ? (
                    // Who set this model's own setting: the operator, or an agent (confirmed, or allowed by them).
                    <span
                      data-owner-billing-model-setter={override.by}
                      title={ownerBillingModelSetter(override).title}
                      className="basis-full text-[11px] text-muted-foreground"
                    >
                      {ownerBillingModelSetter(override).text}
                    </span>
                  ) : null}
                </div>
                <select
                  aria-label={`Billing for ${model.name}`}
                  value={value}
                  disabled={rowBusy || !onSetModel}
                  onChange={(event) => {
                    const next = event.target.value;
                    onSetModel?.(model.id, next === "default" ? null : (next as OwnerBillingMode));
                  }}
                  data-owner-billing-model-select={model.id}
                  className={cn(
                    "h-8 rounded-lg border border-border bg-card px-2 text-xs text-foreground outline-none transition-colors",
                    "focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                    "[@media(pointer:coarse)]:min-h-11",
                  )}
                >
                  <option value="default">Default ({defaultLabel})</option>
                  {OWNER_BILLING_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {OWNER_BILLING_MODE_LABELS[mode]}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
