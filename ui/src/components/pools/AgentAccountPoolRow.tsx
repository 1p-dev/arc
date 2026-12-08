import { useState } from "react";
import { toast } from "sonner";
import { AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { useProjectOptional } from "@/contexts/ProjectContext";
import {
  assignAgentAccountPool,
  DEFAULT_POOL_ID,
  DEFAULT_POOL_NAME,
  useAccountPools,
} from "@/gateway/accountPools";
import { useGateway } from "@/gateway/hooks";
import type { PoolFallback } from "@/gateway/poolContext";
import { AccountPoolChooser } from "./AccountPoolChooser";

/**
 * Agent > Settings > Models: the agent's own default account pool, in the same chooser the chat and the project use.
 * It holds for every chat of the agent that has no pool of its own; empty, a chat follows its project's default pool
 * and then the Default Pool. Written at once through `pools.assignAgent` (the one agent-pool store), so a pick is
 * live for the agent's next turn. A coding harness's agent has no such setting: it runs on its harness's own pool, which
 * its Settings > Model page names with a link (`HarnessAgentPoolRow`).
 */
export function AgentAccountPoolRow({ agentId }: { agentId: string }) {
  const gw = useGateway();
  const { pools, agentPools, supported, loading, reload } = useAccountPools();
  const project = useProjectOptional()?.selectedProject ?? null;
  const [saving, setSaving] = useState(false);
  if (!supported && !loading) return null;

  const own = agentPools[agentId] ?? null;
  // What clearing the agent's pool lands on in the project the page is scoped to: that project's default pool, else the Default Pool.
  const projectDefaultId = project?.defaultPoolId?.trim() || null;
  const projectDefault = projectDefaultId ? pools.find((pool) => pool.id === projectDefaultId) : undefined;
  const inheritTarget: PoolFallback = projectDefault
    ? { id: projectDefault.id, name: projectDefault.name, source: "project" }
    : { id: DEFAULT_POOL_ID, name: DEFAULT_POOL_NAME, source: "default" };

  const save = async (poolId: string | null) => {
    if (poolId === own) return;
    setSaving(true);
    try {
      await assignAgentAccountPool(gw, { agentId, poolId });
      await reload();
      toast.success(poolId === null ? "This agent's chats follow the project's pool again." : "Agent account pool updated.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the agent's account pool.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={SECTION_LIST_CLASS} data-agent-account-pool>
      <AdminSettingRow
        title="Default account pool"
        help="Used when a chat has no pool of its own. Which pool's accounts run this agent's chats and who pays for them."
        control={(titleId) => (
          <AccountPoolChooser
            variant="dropdown"
            label="Default account pool"
            triggerData={{ "data-agent-pool-select": true }}
            className="w-64"
            id={`${titleId}-pool`}
            pools={pools}
            value={own}
            allowInherit
            inheritTarget={inheritTarget}
            danglingPoolId={own !== null && !pools.some((pool) => pool.id === own) ? own : null}
            disabled={saving || loading}
            onChange={(next) => void save(next)}
          />
        )}
      />
    </div>
  );
}
