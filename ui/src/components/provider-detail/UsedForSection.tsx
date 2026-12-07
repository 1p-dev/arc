import { useState, type ReactNode } from "react";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { UsedForList, UsedForRowLine } from "@/components/settings/used-for/UsedForRows";
import { listSentence, usedForNote } from "@/components/settings/used-for/usedForWords";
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
  const [allowingPaidExtra, setAllowingPaidExtra] = useState(false);
  const [asking, setAsking] = useState<UsedForRow | null>(null);
  const [askingPaidExtraAll, setAskingPaidExtraAll] = useState(false);
  const rows = answer.rows;

  if (rows.length === 0 && !machineContent) {
    return null;
  }

  const heldPaidExtraRows = rows.filter(
    (row) => row.phrase === "plan_can_cost_extra" && row.canBill && !row.routable,
  );

  const write = async (kind: RoutingKind, place: AccountPlace) => {
    if (!onSwitch) return;
    setPending({ kind, on: place === "routable" });
    try {
      await onSwitch(kind, place);
    } finally {
      setPending(null);
    }
  };

  const allowHeldPaidExtra = async () => {
    if (!onSwitch || heldPaidExtraRows.length === 0) return;
    setAllowingPaidExtra(true);
    try {
      for (const row of heldPaidExtraRows) {
        await onSwitch(row.kind, "routable");
      }
    } finally {
      setAllowingPaidExtra(false);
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
  const heldPaidExtraNames = listSentence(heldPaidExtraRows.map((row) => ROUTING_KIND_LABELS[row.kind]));

  return (
    <div data-provider-detail-used-for data-used-for={answer.profileId}>
      <DetailSection
        title="Used automatically for"
        description={
          machineContent && rows.length === 0
            ? "Where this sign-in can run."
            : "Arc picks this account by itself for these. You can still pick it for anything."
        }
      >
        <div
          className={cn(
            DETAIL_CARD,
            "px-4 py-1 transition-shadow",
            highlighted && "ring-2 ring-primary/40",
          )}
        >
          {heldPaidExtraRows.length > 0 && onSwitch ? (
            <div
              data-paid-extra-hold={answer.profileId}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2.5"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <BillingChip phrase="plan_can_cost_extra" />
                <span>
                  Paid extra usage is on. Automatic use waits for your OK.
                </span>
              </div>
              <button
                type="button"
                data-paid-extra-allow={answer.profileId}
                disabled={disabled || pending !== null || allowingPaidExtra}
                onClick={() => setAskingPaidExtraAll(true)}
                className="inline-flex h-7 shrink-0 items-center rounded-full bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                {allowingPaidExtra ? "Allowing…" : "Allow"}
              </button>
            </div>
          ) : null}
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
                  disabled={disabled || pending !== null || allowingPaidExtra}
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
          confirmLabel={
            asking.phrase === "plan_can_cost_extra" ? "Allow" : `Use for ${askingLabel.toLowerCase()}`
          }
          onConfirm={() => {
            const row = asking;
            setAsking(null);
            void write(row.kind, "routable");
          }}
        />
      ) : null}

      {askingPaidExtraAll ? (
        <BillingConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setAskingPaidExtraAll(false);
          }}
          biller={biller}
          phrase="plan_can_cost_extra"
          uses={[{ label: `${heldPaidExtraNames}, on ${accountName}` }]}
          confirmLabel="Allow"
          copy={{
            title: "Allow paid extra usage automatically?",
            intro: `${biller} can charge extra beyond your plan when included limits run out. Once allowed, Player One may use ${accountName} automatically.`,
            outro: "Switch any use off here at any time. What is already charged stays charged.",
          }}
          onConfirm={() => {
            setAskingPaidExtraAll(false);
            void allowHeldPaidExtra();
          }}
        />
      ) : null}
    </div>
  );
}
