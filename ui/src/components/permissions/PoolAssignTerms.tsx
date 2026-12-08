import { PoolPayerFacts } from "@/components/pools/PoolPayerFacts";
import { poolAssignAllowedNames, poolAssignAppliesTo, type PoolAssignChange } from "./pool-assign-change";

/**
 * The terms on a `pool-assign` card (an agent's ask to use or assign an account pool outside its project's allowed
 * pools): the pool, who pays, what the project allowed and what an approval covers, drawn by `PoolPayerFacts`, the same
 * block the operator's own cross-payer dialog shows, so one yes reads the same whoever raises it. The card's own
 * question already says what is asked; Approve applies it, No changes nothing.
 */
export function PoolAssignTerms({ change }: { change: PoolAssignChange }) {
  return (
    <div className="mt-1.5" data-pool-assign-terms>
      <PoolPayerFacts
        poolName={change.poolName}
        payerSummary={change.payerSummary}
        projectName={change.projectName}
        projectAllows={poolAssignAllowedNames(change)}
        appliesTo={poolAssignAppliesTo(change)}
        className="px-3 py-1.5"
      />
    </div>
  );
}
