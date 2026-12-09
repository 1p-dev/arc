import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { DEFAULT_POOL_ID, useAccountPools } from "@/gateway/accountPools";
import { useHarnessPool } from "@/gateway/harnessPool";
import type { AgentHarness } from "@/lib/harness-agents";
import { harnessPath } from "@/pages/admin/harnesses/model";

/** One setting: its label above its control on a phone, beside it from `sm` up (as the Model section's rows). */
const ROW = "grid gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-x-6";

/**
 * Settings > Model on a harness agent's page: which account pool its chats run on, as a line and not a control. A
 * harness agent ignores the per-agent pool (`agent_pools`) and runs on the pool its harness is bound to, so offering a
 * chooser here would set something that changes nothing. The line names that pool, from the harness's own read
 * (`harnesses.pool.get`), and links to where it is set (Admin > Harnesses). A harness with its own sign-in has no pool.
 */
export function HarnessAgentPoolRow({ harness }: { harness: AgentHarness }) {
  const { pools, supported } = useAccountPools();
  const { view } = useHarnessPool(harness.id);
  if (harness.ownSignIn || !supported) return null;
  const poolId = view?.poolId?.trim() || DEFAULT_POOL_ID;
  return (
    <div className={ROW} data-harness-agent-pool={poolId}>
      <span className="text-sm font-medium text-foreground">Account pool</span>
      <div className="space-y-1.5">
        <AccountPoolChooser
          variant="readonly-link"
          label={`${harness.displayName} account pool`}
          pools={pools}
          value={poolId}
          linkTo={harnessPath(harness.id)}
          linkLabel={`Set on Admin › Harnesses`}
        />
        <p className="text-sm text-muted-foreground">
          {harness.displayName} chats run on the pool their harness is bound to, not on a pool set for this agent.
        </p>
      </div>
    </div>
  );
}
