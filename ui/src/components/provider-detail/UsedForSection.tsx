import { useState, type ReactNode } from "react";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { UsedForList, UsedForRowLine } from "@/components/settings/used-for/UsedForRows";
import { usedForNote } from "@/components/settings/used-for/usedForWords";
import type { AccountPlace, UsedForAnswer, UsedForRow } from "@/gateway/accountUsedFor";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

export interface UsedForSectionProps {
  answer: UsedForAnswer;
  accountName: string;
  biller: string;
  nameOf: (profileId: string) => string | undefined;
  /** Parent router name when this account is behind a router, so off switches read "<Router> covers <Kind>." instead of "Off: ...". */
  routerName?: string;
  /** Writes one kind's place; omitted in read-only views. */
  onSwitch?: (kind: RoutingKind, place: AccountPlace) => Promise<void>;
  disabled?: boolean;
  /** Optional replacement/extra block for machine sign-ins (e.g. MachineSignInFooter). */
  machineContent?: ReactNode;
  /** Subtle focus ring when opened via "Show" or ?account=. */
  highlighted?: boolean;
}

/**
 * The account's Used for switches inside the unified account window: reuses
 * `UsedForList`, `UsedForRowLine`, and `BillingConfirmDialog` so switching a
 * billable use on asks once with the exact same confirmation dialog.
 */
export function UsedForSection({
  answer,
  accountName,
  biller,
  nameOf,
  routerName,
  onSwitch,
  disabled,
  machineContent,
  highlighted,
}: UsedForSectionProps) {
  const [pending, setPending] = useState<{ kind: RoutingKind; on: boolean } | null>(null);
  const [asking, setAsking] = useState<UsedForRow | null>(null);
  const rows = answer.rows;

  if (rows.length === 0 && !machineContent) {
    return null;
  }

  const write = async (kind: RoutingKind, place: AccountPlace) => {
    if (!onSwitch) return;
    setPending({ kind, on: place === "routable" });
    try {
      await onSwitch(kind, place);
    } finally {
      setPending(null);
    }
  };

  const change = (row: UsedForRow, on: boolean) => {
    if (on && row.canBill) {
      setAsking(row);
      return;
    }
    void write(row.kind, on ? "routable" : "not_routable");
  };

  const askingLabel = asking ? ROUTING_KIND_LABELS[asking.kind] : "";

  return (
    <div data-provider-detail-used-for data-used-for={answer.profileId}>
      <DetailSection
        title="Used for"
        description={
          machineContent && rows.length === 0
            ? "Where this sign-in can run."
            : "Choose which jobs use this account automatically."
        }
      >
        <div
          className={cn(
            DETAIL_CARD,
            "px-4 py-1 transition-shadow",
            highlighted && "ring-2 ring-primary/40",
          )}
        >
          {rows.length > 0 ? (
            <UsedForList label={`What ${accountName} is used for`}>
              {rows.map((row) => (
                <UsedForRowLine
                  key={row.kind}
                  row={row}
                  on={pending?.kind === row.kind ? pending.on : row.routable}
                  note={usedForNote(
                    row,
                    pending?.kind === row.kind ? pending.on : row.routable,
                    (id) => (id === answer.profileId ? undefined : nameOf(id)),
                    false,
                    routerName,
                  )}
                  accountName={accountName}
                  disabled={disabled || pending !== null}
                  onChange={onSwitch ? (on) => change(row, on) : undefined}
                />
              ))}
            </UsedForList>
          ) : null}
          {machineContent ? <div className="py-1">{machineContent}</div> : null}
        </div>
      </DetailSection>

      {asking ? (
        <BillingConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setAsking(null);
          }}
          biller={biller}
          phrase={asking.phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use"}
          uses={[{ label: `${askingLabel}, on ${accountName}` }]}
          confirmLabel={`Use for ${askingLabel.toLowerCase()}`}
          onConfirm={() => {
            const row = asking;
            setAsking(null);
            void write(row.kind, "routable");
          }}
        />
      ) : null}
    </div>
  );
}
