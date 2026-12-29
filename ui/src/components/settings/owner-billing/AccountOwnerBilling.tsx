import { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  OWNER_BILLING_MODE_DESCRIPTIONS,
  OWNER_BILLING_MODE_LABELS,
  type OwnerBillingChoice,
  type OwnerBillingMode,
  type OwnerBillingView,
  ownerBillingStatusLine,
} from "@/lib/ownerBilling";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { cn } from "@/lib/utils";
import { ModelBillingOverrides, type OwnerBillingModelItem } from "./ModelBillingOverrides";

const CHOICES: readonly OwnerBillingChoice[] = ["not_set", "pay_per_use", "flat_rate", "free"];

/**
 * Operator-only billing control for a router or custom connection (A-1129-01,
 * D-1130), mounted beside Used for and Agent use on Admin -> Accounts and
 * inside the Account detail modal.
 *
 * - Default is "Not set" (treated as Pay per use; approval cards still apply).
 * - "Flat rate" behaves like a plan ("In your plan" on model rows; no cards,
 *   can lead a chain).
 * - "Free" resolves to Free (no cards, can lead a chain).
 * - Never turns on automatic routing or reverses an explicit disable.
 */
export function AccountOwnerBilling({
  profileId,
  accountName,
  ownerBilling,
  models = [],
  keyless,
  busy,
  busyModel,
  onSetConnection,
  onSetModel,
  onClearModelOverrides,
}: {
  profileId: string;
  accountName: string;
  ownerBilling: OwnerBillingView;
  models?: readonly OwnerBillingModelItem[];
  keyless?: boolean;
  busy?: boolean;
  busyModel?: string | null;
  onSetConnection?: (mode: OwnerBillingMode | null) => void;
  onSetModel?: (modelId: string, mode: OwnerBillingMode | null) => void;
  onClearModelOverrides?: () => void;
}) {
  const statusId = useId();
  const overridesPanelId = useId();
  const overrideCount = Object.keys(ownerBilling.models).length;
  const [modelsOpen, setModelsOpen] = useState(overrideCount > 0);
  const activeMode: OwnerBillingChoice = ownerBilling.default?.mode ?? "not_set";
  const canEdit = Boolean(onSetConnection);
  const totalModels = new Set([
    ...models.map((m) => m.id.trim().toLowerCase()),
    ...Object.keys(ownerBilling.models).map((id) => id.trim().toLowerCase()),
  ]).size;

  return (
    <div className="space-y-1.5 py-1.5 text-xs" data-owner-billing={profileId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-foreground">How it bills</span>
        <div
          role="group"
          aria-label={`How ${accountName} bills`}
          aria-describedby={statusId}
          className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-border bg-muted/40 p-0.5"
        >
          {CHOICES.map((choice) => {
            const selected = activeMode === choice;
            return (
              <button
                key={choice}
                type="button"
                aria-pressed={selected}
                disabled={busy || !canEdit}
                data-owner-billing-choice={choice}
                onClick={() => {
                  if (selected) return;
                  onSetConnection?.(choice === "not_set" ? null : choice);
                }}
                className={cn(
                  "rounded-lg px-2.5 py-1 text-xs font-medium transition-colors outline-none",
                  "focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  "[@media(pointer:coarse)]:min-h-11",
                  selected
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {OWNER_BILLING_MODE_LABELS[choice]}
              </button>
            );
          })}
        </div>
      </div>
      <p id={statusId} className="text-muted-foreground" data-owner-billing-status>
        {ownerBillingStatusLine(ownerBilling)}
      </p>
      <p className="text-muted-foreground" data-owner-billing-description>
        {OWNER_BILLING_MODE_DESCRIPTIONS[activeMode]} Changing billing does not change routing or turn a disabled account back on.
      </p>
      {totalModels > 0 || overrideCount > 0 ? (
        <div className="pt-0.5">
          <button
            type="button"
            aria-expanded={modelsOpen}
            aria-controls={overridesPanelId}
            data-owner-billing-models-toggle
            onClick={() => setModelsOpen((open) => !open)}
            className="inline-flex items-center gap-1 rounded-md py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
          >
            <ChevronRight
              className={cn(
                "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                modelsOpen && "rotate-90",
              )}
              aria-hidden="true"
            />
            <span>
              Per-model billing
              {overrideCount > 0
                ? ` (${overrideCount} overridden)`
                : totalModels > 0
                  ? ` (${totalModels} ${totalModels === 1 ? "model" : "models"})`
                  : ""}
            </span>
          </button>
          <ExpandingBody open={modelsOpen}>
            <div id={overridesPanelId}>
              <ModelBillingOverrides
                profileId={profileId}
                ownerBilling={ownerBilling}
                models={models}
                keyless={keyless}
                busyModel={busyModel}
                disabled={busy}
                onSetModel={onSetModel}
                onClearAll={onClearModelOverrides}
              />
            </div>
          </ExpandingBody>
        </div>
      ) : null}
    </div>
  );
}
