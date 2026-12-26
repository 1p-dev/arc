import { BillingChip } from "@/components/routing-list/BillingChip";
import { billingCanCost } from "@/lib/billingPhrase";
import { poolAccountTerms } from "@/lib/harness-pool-copy";
import { harnessPoolPlace, harnessRunsOnSignIn, type HarnessPoolChange } from "./harness-pool-change";

/**
 * The terms on a `harness-pool` card (the `harness_pools` tool's add, for an account that bills or is another
 * project's): the account, how it bills, where it would go, who bills and what stops it (`lib/harness-pool-copy.ts`).
 * When it is used is the card's question, which the runtime writes. The provider's logo is the card's icon
 * (`PermissionRequestCard`). Allow adds the account with the yes recorded; Not now changes nothing.
 */

export function HarnessPoolTerms({ change, biller }: { change: HarnessPoolChange; biller: string }) {
  return (
    <div className="mt-1.5 space-y-2 text-[11px] text-muted-foreground" data-harness-pool-terms>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1" data-harness-pool-account>
        <span className="font-medium text-foreground">{change.label}</span>
        <BillingChip phrase={change.phrase} />
      </p>
      <p data-harness-pool-place>{harnessPoolPlace(change)}</p>
      <p data-harness-pool-billing>
        {poolAccountTerms({
          biller,
          harness: change.harnessLabel,
          form: change.accountForm,
          canBill: billingCanCost(change.phrase),
          runsOnSignIn: harnessRunsOnSignIn(change),
        })}
      </p>
    </div>
  );
}
