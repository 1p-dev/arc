import { Check } from "lucide-react";
import { BillingChip } from "@/components/routing-list/BillingChip";
import type { BillingPhrase } from "@/lib/billingPhrase";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";

/**
 * One use on an `account-place` card: ticked when it goes on, what that means, and how it bills. On a phone the note
 * goes under the use's name, where it has the room: between the name and the chip its words broke in the middle.
 */
export function AccountUseRow({
  kind,
  on,
  note,
  phrase,
}: {
  kind: RoutingKind;
  on: boolean;
  note: string;
  phrase?: BillingPhrase;
}) {
  return (
    <li
      data-account-place-kind={kind}
      data-on={on}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5"
    >
      {on ? (
        <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-done))]" />
      ) : (
        <span aria-hidden className="h-3.5 w-3.5 shrink-0" />
      )}
      <span className="min-w-[7rem] font-medium max-sm:flex-1 text-foreground">{ROUTING_KIND_LABELS[kind]}</span>
      <span className="min-w-0 max-sm:order-1 max-sm:-mt-1 max-sm:basis-full max-sm:pl-[22px] sm:flex-1">{note}</span>
      <BillingChip phrase={phrase} />
    </li>
  );
}
