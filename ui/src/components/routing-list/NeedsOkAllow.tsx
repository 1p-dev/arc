import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import {
  BILLING_ASKING_AGAIN_LEAD,
  isBillingChangedFailure,
  setUsedForPlace,
  UsedForBillingChangedError,
} from "@/gateway/accountUsedFor";
import type { BillingPhrase } from "@/lib/billingPhrase";
import type { CoveredAccount } from "@/lib/coveredAccounts";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { BillingConfirmDialog } from "./BillingConfirmDialog";

/**
 * "Needs your OK" (Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes, for
 * that use). The operator allowed a model for a kind, but its account bills and was never allowed for that kind, so
 * the runtime passes it over (canon `needsOk`). The yes is the account's place for the kind: Allow asks the same once
 * as the account's Used for switch does, then writes that place (`providers.setAccountPlace`), and the row becomes
 * automatic as normal. With no account named, it is the way to Accounts, where the Used for panel asks.
 * A model that bills on an account that otherwise adds nothing to a bill has a yes of its own: Allow then writes the
 * model's switch, with the accounts it is for (`allowModel`).
 */

/** A yes to the model itself: the accounts it covers, which the question names, and the write for exactly those. */
type ModelYes = { accounts: readonly CoveredAccount[]; write: () => Promise<void> };

/** The small badge on a held row, in the row's right-hand cluster. */
export function NeedsOkBadge() {
  return (
    <span
      data-needs-ok
      className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-semibold ${availabilityToneClasses("automatic")}`}
    >
      Needs your OK
    </span>
  );
}

type Props = {
  kind: RoutingKind;
  /** The account the runtime says the OK is for (an account id); absent, the action is the way to Accounts. */
  profileId?: string;
  /** Who bills, for the dialog: "xAI". */
  biller: string;
  /** The row's name, for the dialog: "Grok Imagine". */
  name: string;
  phrase?: BillingPhrase;
  /** For a model that waits for its own yes. */
  allowModel?: ModelYes;
  disabled?: boolean;
  /** Read the runtime's answer again once the place is written. */
  onAllowed: () => Promise<void> | void;
};

type BillablePhrase = Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra">;
type AskingState = { id: number; phrase: BillablePhrase; askingAgain: boolean; autoOpened: boolean; allowModel?: ModelYes };

export function NeedsOkAllow({ kind, profileId, biller, name, phrase, allowModel, disabled, onAllowed }: Props) {
  const gateway = useGateway();
  const nextAskIdRef = useRef(1);
  const [asking, setAsking] = useState<AskingState | null>(null);
  const [writing, setWriting] = useState(false);
  const className = "text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline";
  if (!profileId && !allowModel) {
    return (
      <Link to="/admin/accounts" className={className}>
        Allow it on Accounts
      </Link>
    );
  }
  const use = ROUTING_KIND_LABELS[kind];
  const allow = async (shownPhrase: BillablePhrase) => {
    // The write as it was when the question opened: an account switched on since gets no yes from this answer.
    const allowAsked = asking?.allowModel;
    setAsking(null);
    setWriting(true);
    try {
      if (allowAsked) await allowAsked.write();
      else await setUsedForPlace(gateway, { profileId, kind, place: "routable", shown: shownPhrase });
      await onAllowed();
    } catch (err) {
      if (err instanceof UsedForBillingChangedError) {
        // Reopen at once with the runtime's current phrase so the next confirmation sends what it shows.
        setAsking({
          id: nextAskIdRef.current++,
          phrase: err.phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use",
          askingAgain: true,
          autoOpened: true,
        });
        void onAllowed();
        return;
      }
      toast.error(err instanceof Error ? err.message : "The change was not saved.");
      if (isBillingChangedFailure(err)) {
        void onAllowed();
      }
    } finally {
      setWriting(false);
    }
  };
  const openDialogPhrase: BillablePhrase =
    asking?.phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use";
  return (
    <>
      <button
        type="button"
        data-needs-ok-allow
        className={className}
        disabled={disabled || writing}
        onClick={() =>
          setAsking({
            id: nextAskIdRef.current++,
            // The runtime held it because it can bill; a phrase that disagrees still asks as pay per use.
            phrase: phrase === "plan_can_cost_extra" && !allowModel ? "plan_can_cost_extra" : "pay_per_use",
            askingAgain: false,
            autoOpened: false,
            allowModel,
          })
        }
      >
        Allow
      </button>
      {asking ? (
        <BillingConfirmDialog
          key={asking.id}
          open
          onOpenChange={(open) => (open ? undefined : setAsking(null))}
          biller={biller}
          phrase={openDialogPhrase}
          uses={[{ label: `${use}, on ${biller}, for ${name}` }]}
          accounts={asking.allowModel?.accounts}
          confirmLabel={`Use for ${use.toLowerCase()}`}
          copy={asking.askingAgain ? { lead: BILLING_ASKING_AGAIN_LEAD } : undefined}
          autoOpened={asking.autoOpened}
          onConfirm={() => void allow(openDialogPhrase)}
        />
      ) : null}
    </>
  );
}
