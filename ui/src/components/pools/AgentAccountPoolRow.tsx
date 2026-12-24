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
import { CrossPayerPoolDialog, type CrossPayerRequest } from "./CrossPayerPoolDialog";
import {
  buildAgentCrossPayerRequest,
  ProjectPoolPolicyUnreadableError,
  projectsOutsidePool,
} from "./agent-pool-projects";
import { projectEffectivePoolId } from "./pool-chooser-model";

/**
 * Agent > Settings > Models: the agent's own default account pool, in the same chooser the chat and the project use.
 * It holds for chats of the agent with no pool of their own in projects that allow this pool or have no pool settings;
 * in a project with pool settings that leave it out, chats use that project's pool (its default pool, else the first
 * pool on its saved allowed-pools list). Empty, a chat follows its project's pool and then the Default Pool. Written
 * at once through `pools.assignAgent` (the one agent-pool store), so a pick is live for the agent's next turn. A pick
 * outside the allowed pools of any project the agent works in asks first through `CrossPayerPoolDialog`, explaining
 * what happens in projects with settings and projects without (`projectsOutsidePool`). Endpoint-routed harness agents
 * use `HarnessAgentPoolRow`, which follows the same rule with the harness's bound pool as the final fallback.
 */
export function AgentAccountPoolRow({ agentId }: { agentId: string }) {
  const gw = useGateway();
  const { pools, agentPools, supported, loading, reload } = useAccountPools();
  const projectCtx = useProjectOptional();
  const project = projectCtx?.selectedProject ?? null;
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<{ poolId: string; request: CrossPayerRequest } | null>(null);
  if (!supported && !loading) return null;

  const own = agentPools[agentId] ?? null;
  // What clearing the agent's pool lands on in the project the page is scoped to: that project's pool
  // (default, else first saved allowed pool), else the Default Pool.
  const projectPoolId = projectEffectivePoolId(project);
  const inheritTarget: PoolFallback = projectPoolId
    ? {
        id: projectPoolId,
        name: pools.find((pool) => pool.id === projectPoolId)?.name ?? projectPoolId,
        source: "project",
      }
    : { id: DEFAULT_POOL_ID, name: DEFAULT_POOL_NAME, source: "default" };

  const save = async (poolId: string | null): Promise<void> => {
    setSaving(true);
    try {
      await assignAgentAccountPool(gw, { agentId, poolId });
      await reload();
      toast.success(poolId === null ? "This agent no longer has a pool of its own." : "Agent account pool updated.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the agent's account pool.");
    } finally {
      setSaving(false);
    }
  };

  // Clearing the agent's pool changes nothing beyond what each project already says, so it asks nothing. A pool is
  // checked against every project the agent works in first, and saved only when none of them leaves it out or the
  // operator says to use it anyway.
  const pick = async (poolId: string | null): Promise<void> => {
    if (poolId === own) return;
    if (poolId === null) {
      await save(null);
      return;
    }
    setSaving(true);
    const projectNames = new Map<string, string>();
    for (const p of projectCtx?.projects ?? []) {
      if (p.id && p.name?.trim()) projectNames.set(p.id, p.name.trim());
    }
    if (project?.id && project.name?.trim()) projectNames.set(project.id, project.name.trim());
    let outside: Awaited<ReturnType<typeof projectsOutsidePool>>;
    try {
      outside = await projectsOutsidePool(gw, { agentId, poolId, projectNames });
    } catch (error) {
      setSaving(false);
      toast.error(
        error instanceof ProjectPoolPolicyUnreadableError
          ? error.message
          : `Could not check which projects this agent works in, so its pool was not changed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    setSaving(false);
    if (outside.length === 0) {
      await save(poolId);
      return;
    }
    setPending({
      poolId,
      request: buildAgentCrossPayerRequest({ poolId, pools, outside }),
    });
  };

  return (
    <div className={SECTION_LIST_CLASS} data-agent-account-pool>
      <AdminSettingRow
        title="Default account pool"
        help="Used when a chat has no pool of its own, in projects that allow this pool or have no pool settings. Which pool's accounts run this agent's chats and who pays for them."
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
            onChange={(next) => void pick(next)}
          />
        )}
      />
      <CrossPayerPoolDialog
        request={pending?.request ?? null}
        busy={saving}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (!pending) return;
          void save(pending.poolId).finally(() => setPending(null));
        }}
      />
    </div>
  );
}
