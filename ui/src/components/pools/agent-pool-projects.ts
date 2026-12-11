import type { GatewayClient } from "@/gateway/client";
import { parsePoolContext } from "@/gateway/poolContext";
import { DEFAULT_PROJECT_ID, getEntityProjectIds } from "@/monitors/projects";
import { isOutsideProject } from "./pool-chooser-model";

/** A project an agent works in whose allowed pools leave a picked pool out. */
export type ProjectOutsidePool = {
  projectId: string;
  projectName: string;
  /** The pools the project lets agents use without asking, by id, as the runtime counts them. */
  effectiveAllowedPools: string[];
};

/** More projects than this and the agent is read as working in all of them; none is ever skipped quietly. */
const MAX_PROJECTS_READ = 50;

/**
 * The projects an agent works in whose allowed pools do not include `poolId`: the ones a pool set on the agent would
 * cross a payer boundary in (an agent's pool outranks its project's, so its chats there run on it). An agent in no
 * project works in the Default Project. The rule that says which pools a project allows is the runtime's, read per
 * project from `routing.test`'s `projectPoolPolicy`; nothing here recomputes it.
 *
 * It refuses to answer (throws) when it cannot tell: a pick that might cross a payer boundary is never saved on a
 * guess. A project the runtime reports no policy for is one with no record to hold a list, so it allows what it allows.
 */
export async function projectsOutsidePool(
  gw: Pick<GatewayClient, "request">,
  params: { agentId: string; poolId: string },
): Promise<ProjectOutsidePool[]> {
  const ids = await getEntityProjectIds(gw as GatewayClient, "agent", params.agentId);
  const projectIds = (ids.length > 0 ? ids : [DEFAULT_PROJECT_ID]).slice(0, MAX_PROJECTS_READ);
  if (ids.length > MAX_PROJECTS_READ) {
    throw new Error("This agent works in too many projects to check each one's allowed pools.");
  }
  const answers = await Promise.all(
    projectIds.map(async (projectId) => {
      const res = await gw.request("routing.test", { context: { agentId: params.agentId, projectId } });
      if (!res?.ok) {
        throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not read a project's allowed pools.");
      }
      return { projectId, policy: parsePoolContext(res.payload).projectPoolPolicy };
    }),
  );
  return answers.flatMap(({ projectId, policy }) =>
    policy && isOutsideProject(policy, params.poolId)
      ? [{ projectId, projectName: policy.projectName ?? projectId, effectiveAllowedPools: policy.effectiveAllowedPools }]
      : [],
  );
}
