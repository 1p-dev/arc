import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { setUsedForPlace } from "@/gateway/accountUsedFor";
import type { BillingPhrase } from "@/lib/billingPhrase";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { BillingConfirmDialog } from "./BillingConfirmDialog";

/**
 * "Needs your OK" (Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes, for
 * that use). The operator allowed a model for a kind, but its account bills and was never allowed for that kind, so
 * the runtime passes it over (canon `needsOk`). The yes is the account's place for the kind: Allow asks the same once
 * as the account's Used for switch does, then writes that place (`providers.setAccountPlace`), and the row becomes
 * automatic as normal. With no account named, it is the way to Accounts, where the Used for panel asks.
 */

/** The words on a held row: what it is waiting for. */
export function needsOkReason(kind: RoutingKind): string {
  return `Needs your OK: you chose to use it automatically, but its account is not allowed for ${ROUTING_KIND_LABELS[kind].toLowerCase()} yet, and it bills.`;
}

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
  disabled?: boolean;
  /** Read the runtime's answer again once the place is written. */
  onAllowed: () => Promise<void> | void;
};

export function NeedsOkAllow({ kind, profileId, biller, name, phrase, disabled, onAllowed }: Props) {
  const gateway = useGateway();
  const [asking, setAsking] = useState(false);
  const [writing, setWriting] = useState(false);
  const className = "text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline";
  if (!profileId) {
    return (
      <Link to="/admin/accounts" className={className}>
        Allow it on Accounts
      </Link>
    );
  }
  const use = ROUTING_KIND_LABELS[kind];
  const allow = async () => {
    setAsking(false);
    setWriting(true);
    try {
      await setUsedForPlace(gateway, { profileId, kind, place: "routable" });
      await onAllowed();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The change was not saved.");
    } finally {
      setWriting(false);
    }
  };
  return (
    <>
      <button
        type="button"
        data-needs-ok-allow
        className={className}
        disabled={disabled || writing}
        onClick={() => setAsking(true)}
      >
        Allow
      </button>
      {asking ? (
        <BillingConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : setAsking(false))}
          biller={biller}
          // The runtime held it because it can bill; a phrase that disagrees still asks, as the one that bills per use.
          phrase={phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use"}
          uses={[{ label: `${use}, on ${biller}, for ${name}` }]}
          confirmLabel={`Use for ${use.toLowerCase()}`}
          onConfirm={() => void allow()}
        />
      ) : null}
    </>
  );
}
