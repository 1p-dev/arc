import type { AccountPool } from "@/gateway/accountPools";
import type { GatewayClient } from "@/gateway/client";
import { parsePoolContext } from "@/gateway/poolContext";
import { DEFAULT_PROJECT_ID, getAgentChatProjectIds } from "@/monitors/projects";
import type { CrossPayerRequest } from "./CrossPayerPoolDialog";
import { AGENT_APPLIES_TO, isOutsideProject, projectHasPoolSettings } from "./pool-chooser-model";

/** A project an agent's chats are in, or can be filed in, whose allowed pools leave a picked pool out. */
export type ProjectOutsidePool = {
  projectId: string;
  projectName: string;
  /** The pools the project lets agents use without asking, by id, as the runtime counts them. */
  effectiveAllowedPools: string[];
  /** Whether the project has pool settings of its own (`defaultPoolId` or non-empty `allowedPools`). */
  hasPoolSettings: boolean;
  /** True when the picked pool is the project's own default pool even though it isn't on its allowed list. */
  isProjectOwnDefault?: boolean;
};

/** More projects than this and the agent is read as working in all of them; none is ever skipped quietly. */
const MAX_PROJECTS_READ = 50;

function joinProjectNames(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Thrown when the runtime returns no `projectPoolPolicy` for one of an agent's projects: never save without the check. */
export class ProjectPoolPolicyUnreadableError extends Error {
  constructor(projectName?: string | null) {
    const cleanName = typeof projectName === "string" ? projectName.trim() : "";
    super(
      cleanName
        ? `Couldn't read ${cleanName}'s pool settings, so nothing was saved. Try again.`
        : "Couldn't read a project's pool settings, so nothing was saved. Try again.",
    );
    this.name = "ProjectPoolPolicyUnreadableError";
  }
}

/**
 * The projects an agent works in whose allowed pools do not include `poolId`: those its chats are in or can be filed
 * in, member or not (`project.chatProjects.get`). An agent's pool holds in projects that allow it or have no pool
 * settings; in a project with pool settings that leave `poolId` out, chats use that project's own pool instead
 * (`hasPoolSettings` tells the two apart so the confirmation dialog explains both accurately). An agent in no project
 * works in the Default Project. The rule that says which pools a project allows is the runtime's, read per project from
 * `routing.test`'s `projectPoolPolicy`; nothing here recomputes it.
 *
 * It refuses to answer (throws) when it cannot tell: a pick that might cross a payer boundary is never saved on a
 * guess. If the runtime omits `projectPoolPolicy` for any project, it throws `ProjectPoolPolicyUnreadableError` so the
 * agent's pool is never saved without checking that project.
 */
export async function projectsOutsidePool(
  gw: Pick<GatewayClient, "request">,
  params: { agentId: string; poolId: string; projectNames?: ReadonlyMap<string, string> },
): Promise<ProjectOutsidePool[]> {
  const ids = await getAgentChatProjectIds(gw as GatewayClient, params.agentId);
  // The runtime names the Default Project for an agent in no project, so an empty answer is not one to trust.
  if (ids.length === 0) {
    throw new ProjectPoolPolicyUnreadableError();
  }
  if (ids.length > MAX_PROJECTS_READ) {
    throw new Error("This agent works in too many projects to check each one's allowed pools.");
  }
  const answers = await Promise.all(
    ids.map(async (projectId) => {
      const res = await gw.request("routing.test", { context: { agentId: params.agentId, projectId } });
      if (!res?.ok) {
        throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not read a project's allowed pools.");
      }
      return { projectId, policy: parsePoolContext(res.payload).projectPoolPolicy };
    }),
  );
  const unreadable = answers.find(({ policy }) => !policy);
  if (unreadable) {
    const knownName =
      unreadable.projectId === DEFAULT_PROJECT_ID
        ? "Default Project"
        : params.projectNames?.get(unreadable.projectId)?.trim() || undefined;
    throw new ProjectPoolPolicyUnreadableError(knownName);
  }
  const normalizedPoolId = params.poolId.trim().toLowerCase();
  return answers.flatMap(({ projectId, policy }) => {
    if (!policy || !isOutsideProject(policy, params.poolId)) return [];
    const defaultPoolId =
      typeof policy.defaultPoolId === "string" ? policy.defaultPoolId.trim().toLowerCase() : "";
    return [
      {
        projectId,
        projectName: policy.projectName ?? projectId,
        effectiveAllowedPools: policy.effectiveAllowedPools,
        hasPoolSettings: projectHasPoolSettings(policy),
        isProjectOwnDefault: defaultPoolId.length > 0 && defaultPoolId === normalizedPoolId,
      },
    ];
  });
}

/**
 * Build the confirmation dialog request when setting an agent's pool that one or more of its projects leave out.
 * Shared by Agent > Settings > Models, Harness agent Settings > Model, and Admin > Harnesses > Coders.
 */
export function buildAgentCrossPayerRequest(params: {
  poolId: string;
  pools: readonly AccountPool[];
  outside: readonly ProjectOutsidePool[];
}): CrossPayerRequest {
  const { poolId, pools, outside } = params;
  const pool = pools.find((entry) => entry.id === poolId);
  const poolName = pool?.name ?? poolId;
  const nameOf = (id: string) => pools.find((entry) => entry.id === id)?.name ?? id;

  const withSettings = outside.filter((entry) => entry.hasPoolSettings);
  const disallowed = withSettings.filter((entry) => !entry.isProjectOwnDefault);
  const ownDefault = withSettings.filter((entry) => Boolean(entry.isProjectOwnDefault));
  const withoutSettings = outside.filter((entry) => !entry.hasPoolSettings);

  const sentences: string[] = [];
  if (disallowed.length === 1) {
    sentences.push(
      `${disallowed[0].projectName} doesn't allow this pool, so this agent's chats there use the project's pool.`,
    );
  } else if (disallowed.length > 1) {
    sentences.push(
      `${joinProjectNames(disallowed.map((entry) => entry.projectName))} don't allow this pool, so this agent's chats there use each project's own pool.`,
    );
  }
  if (ownDefault.length === 1) {
    sentences.push(
      `${ownDefault[0].projectName} doesn't list this pool as allowed, but it's the project's own pool, so this pool's accounts run and pay for this agent's chats there.`,
    );
  } else if (ownDefault.length > 1) {
    sentences.push(
      `${joinProjectNames(ownDefault.map((entry) => entry.projectName))} don't list this pool as allowed, but it's each project's own pool, so this pool's accounts run and pay for this agent's chats there.`,
    );
  }
  if (withoutSettings.length === 1) {
    sentences.push(
      `In ${withoutSettings[0].projectName}, which has no pool settings, this pool's accounts run and pay for this agent's chats.`,
    );
  } else if (withoutSettings.length > 1) {
    sentences.push(
      `In ${joinProjectNames(withoutSettings.map((entry) => entry.projectName))}, which have no pool settings, this pool's accounts run and pay for this agent's chats.`,
    );
  }

  return {
    title: `Use ${poolName} for this agent?`,
    description: sentences.join(" "),
    poolName,
    payerSummary: pool?.payerSummary ?? null,
    projectNames: outside.map((entry) => entry.projectName),
    projectAllows: withSettings.length === 1 ? withSettings[0].effectiveAllowedPools.map(nameOf) : [],
    projectAllowsBy:
      withSettings.length > 1
        ? withSettings.map((entry) => ({
            project: entry.projectName,
            allows: entry.effectiveAllowedPools.map(nameOf),
          }))
        : undefined,
    appliesTo: AGENT_APPLIES_TO,
  };
}
