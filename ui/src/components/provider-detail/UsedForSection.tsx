import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { UsedForList, UsedForRowLine } from "@/components/settings/used-for/UsedForRows";
import { listSentence, usedForNote } from "@/components/settings/used-for/usedForWords";
import {
  readUsedFor,
  usedForBillingRefusedMessage,
  type AccountPlace,
  type UsedForAnswer,
  type UsedForRow,
  type UsedForShownBilling,
} from "@/gateway/accountUsedFor";
import { useGateway } from "@/gateway/hooks";
import type { BillingPhrase } from "@/lib/billingPhrase";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";
import {
  enqueueUsedForWrites,
  isFreshOverrideActive,
  registerUsedForSectionMount,
  syncUsedForPropAnswer,
  useUsedForSaveQueue,
} from "./usedForSaveQueue";

function midSentenceKindLabel(label: string): string {
  return label ? label.charAt(0).toLowerCase() + label.slice(1) : label;
}

function billingCheckFailedBeforeSendMessage(kindLabel: string, accountName: string): string {
  return `Couldn't check whether ${midSentenceKindLabel(kindLabel)} on ${accountName} can add to a bill, so this wasn't switched on. Try again.`;
}

export interface UsedForSectionProps {
  answer: UsedForAnswer;
  accountName: string;
  biller: string;
  nameOf: (profileId: string) => string | undefined;
  /** Parent router name when this account is behind a router, so off switches read "<Router> covers <Kind>." instead of "Off: ...". */
  routerName?: string;
  /** Writes one kind's place (and the billing terms shown when switching on); omitted in read-only views. */
  onSwitch?: (kind: RoutingKind, place: AccountPlace, shown?: UsedForShownBilling) => Promise<void>;
  disabled?: boolean;
  /** Optional replacement/extra block for machine sign-ins (e.g. MachineSignInFooter). */
  machineContent?: ReactNode;
  /** Subtle focus ring when opened via "Show" or ?account=. */
  highlighted?: boolean;
}

/**
 * The account's Used for switches inside the unified account window: reuses
 * `UsedForList`, `UsedForRowLine`, and `BillingConfirmDialog` so switching a
 * billable use on asks once with the exact same confirmation dialog. Confirmed
 * writes run in order through a per-account save queue so rapid clicks and
 * closing the window never lose a choice, while unconfirmed billable clicks
 * never enter the queue.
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
  const gw = useGateway();
  const { desiredByKind, allowingPaidExtra, freshOverride } = useUsedForSaveQueue(answer.profileId);
  const [asking, setAsking] = useState<{
    profileId: string;
    row: UsedForRow;
    phrase: Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra">;
  } | null>(null);
  const [askingPaidExtra, setAskingPaidExtra] = useState<{
    profileId: string;
    kinds: RoutingKind[];
    switchedOff: RoutingKind[];
  } | null>(null);
  const currentAnswer =
    freshOverride && isFreshOverrideActive(freshOverride, answer) ? freshOverride.fresh : answer;
  const rows = currentAnswer.rows;

  useEffect(() => registerUsedForSectionMount(answer.profileId), [answer.profileId]);

  useEffect(() => {
    syncUsedForPropAnswer(answer.profileId, answer);
  }, [answer]);

  if (rows.length === 0 && !machineContent) {
    return null;
  }

  const activeAsking = asking && asking.profileId === answer.profileId ? asking : null;
  const activeAskingPaidExtra =
    askingPaidExtra && askingPaidExtra.profileId === answer.profileId ? askingPaidExtra : null;
  const activeAskingPaidExtraKinds = activeAskingPaidExtra?.kinds ?? null;

  const heldPaidExtraRows = rows.filter(
    (row) => row.phrase === "plan_can_cost_extra" && row.canBill && !row.routable,
  );

  const enqueueSingle = (row: UsedForRow, place: AccountPlace, confirmedPhrase?: BillingPhrase) => {
    if (!onSwitch) return;
    const needsBillingRecheck = place === "routable" && !confirmedPhrase;
    const shown: UsedForShownBilling | undefined =
      place === "routable" ? (confirmedPhrase ?? "not_asked") : undefined;
    const kindLabel = ROUTING_KIND_LABELS[row.kind];
    enqueueUsedForWrites(answer.profileId, [
      {
        kind: row.kind,
        place,
        shown,
        onSwitch,
        serverRoutable: row.routable,
        baseAnswer: answer,
        verifyBeforeSend: needsBillingRecheck
          ? async () => {
              if (!gw?.request) return { ok: false, reason: "read_failed" as const };
              try {
                const fresh = await readUsedFor(gw, answer.profileId);
                const freshRow = fresh.rows.find((candidate) => candidate.kind === row.kind);
                if (!freshRow) {
                  return { ok: false, reason: "read_failed" as const };
                }
                if (freshRow.routable) {
                  return { ok: false, reason: "already_on" as const, freshAnswer: fresh };
                }
                if (freshRow.canBill) {
                  return { ok: false, reason: "can_bill" as const, freshAnswer: fresh };
                }
                return { ok: true, freshAnswer: fresh };
              } catch {
                return { ok: false, reason: "read_failed" as const };
              }
            }
          : undefined,
        onPreSendBlocked: needsBillingRecheck
          ? ({ reason }) => {
              if (reason === "already_on") return;
              if (reason === "can_bill") {
                toast.error(usedForBillingRefusedMessage(kindLabel, accountName, "not_asked"));
                return;
              }
              toast.error(billingCheckFailedBeforeSendMessage(kindLabel, accountName));
            }
          : undefined,
      },
    ]);
  };

  const allowHeldPaidExtra = (
    confirmedKinds: readonly RoutingKind[],
    switchedOffKinds: readonly RoutingKind[],
  ) => {
    if (!onSwitch || confirmedKinds.length === 0) return;
    const rowByKind = new Map(rows.map((row) => [row.kind, row]));
    const switchedOffSet = new Set(switchedOffKinds);
    const toEnqueue: UsedForRow[] = [];
    for (const kind of confirmedKinds) {
      if (switchedOffSet.has(kind)) continue;
      const row = rowByKind.get(kind);
      // Judge by the waiting choice first, and by the row only when nothing waits.
      const waitingChoice = desiredByKind.get(kind);
      const effectiveOn = waitingChoice !== undefined ? waitingChoice : Boolean(row?.routable);
      if (
        !row ||
        row.phrase !== "plan_can_cost_extra" ||
        !row.canBill ||
        effectiveOn
      ) {
        continue;
      }
      toEnqueue.push(row);
    }
    if (toEnqueue.length === 0) return;
    enqueueUsedForWrites(
      answer.profileId,
      toEnqueue.map((row) => ({
        kind: row.kind,
        place: "routable" as const,
        shown: "plan_can_cost_extra" as const,
        onSwitch,
        fromAllowAll: true,
        serverRoutable: row.routable,
      })),
    );
  };

  const change = (row: UsedForRow, on: boolean) => {
    if (on && row.canBill) {
      const dialogPhrase: Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra"> =
        row.phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use";
      setAsking({ profileId: answer.profileId, row, phrase: dialogPhrase });
      return;
    }
    if (!on) {
      setAskingPaidExtra((prev) => {
        if (!prev || prev.profileId !== answer.profileId || prev.switchedOff.includes(row.kind)) {
          return prev;
        }
        return { ...prev, switchedOff: [...prev.switchedOff, row.kind] };
      });
    }
    enqueueSingle(row, on ? "routable" : "not_routable");
  };

  const askingLabel = activeAsking ? ROUTING_KIND_LABELS[activeAsking.row.kind] : "";
  const askingPaidExtraNames = activeAskingPaidExtraKinds
    ? listSentence(activeAskingPaidExtraKinds.map((kind) => ROUTING_KIND_LABELS[kind]))
    : "";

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
                disabled={disabled || allowingPaidExtra}
                onClick={() => {
                  const kinds = heldPaidExtraRows
                    .filter((row) => desiredByKind.get(row.kind) !== true)
                    .map((row) => row.kind);
                  if (kinds.length > 0) {
                    setAskingPaidExtra({ profileId: answer.profileId, kinds, switchedOff: [] });
                  }
                }}
                className="inline-flex h-7 shrink-0 items-center rounded-full bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                {allowingPaidExtra ? "Allowing…" : "Allow"}
              </button>
            </div>
          ) : null}
          {rows.length > 0 ? (
            <UsedForList label={`What ${accountName} is used for`}>
              {rows.map((row) => {
                const effectiveOn = desiredByKind.has(row.kind)
                  ? (desiredByKind.get(row.kind) as boolean)
                  : row.routable;
                return (
                  <UsedForRowLine
                    key={row.kind}
                    row={row}
                    on={effectiveOn}
                    note={usedForNote(
                      row,
                      effectiveOn,
                      (id) => (id === answer.profileId ? undefined : nameOf(id)),
                      false,
                      routerName,
                    )}
                    accountName={accountName}
                    disabled={disabled}
                    onChange={onSwitch ? (on) => change(row, on) : undefined}
                  />
                );
              })}
            </UsedForList>
          ) : null}
          {machineContent ? <div className="py-1">{machineContent}</div> : null}
        </div>
      </DetailSection>

      {activeAsking ? (
        <BillingConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setAsking(null);
          }}
          biller={biller}
          phrase={activeAsking.phrase}
          uses={[{ label: `${askingLabel}, on ${accountName}` }]}
          confirmLabel={
            activeAsking.phrase === "plan_can_cost_extra" ? "Allow" : `Use for ${askingLabel.toLowerCase()}`
          }
          onConfirm={() => {
            const { row, phrase: shownPhrase } = activeAsking;
            setAsking(null);
            enqueueSingle(row, "routable", shownPhrase);
          }}
        />
      ) : null}

      {activeAskingPaidExtra ? (
        <BillingConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setAskingPaidExtra(null);
          }}
          biller={biller}
          phrase="plan_can_cost_extra"
          uses={[{ label: `${askingPaidExtraNames}, on ${accountName}` }]}
          confirmLabel="Allow"
          copy={{
            title: "Allow paid extra usage automatically?",
            intro: `${biller} can charge extra beyond your plan when included limits run out. Once allowed, Player One may use ${accountName} automatically.`,
            outro: "Switch any use off here at any time. What is already charged stays charged.",
          }}
          onConfirm={() => {
            const snapshot = activeAskingPaidExtra;
            setAskingPaidExtra(null);
            allowHeldPaidExtra(snapshot.kinds, snapshot.switchedOff);
          }}
        />
      ) : null}
    </div>
  );
}
