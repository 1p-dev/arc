import { isEngramAgentId } from "../../engram/runtime-policy.js";

type Awaitable<T> = T | Promise<T>;

/**
 * Resolve ordinary agent skill and bootstrap resources lazily. Engram owns its
 * complete prompt, so even discovering these resources would create an
 * unnecessary side channel through skill environment overrides or workspace
 * bootstrap hooks.
 */
export async function resolveOrdinaryAgentPromptResources<TSkills, TBootstrap>(params: {
  agentId: string | undefined;
  resolveSkills: () => Awaitable<TSkills>;
  resolveBootstrap: () => Awaitable<TBootstrap>;
}): Promise<{ skills: TSkills; bootstrap: TBootstrap } | null> {
  if (isEngramAgentId(params.agentId)) {
    return null;
  }
  const skills = await params.resolveSkills();
  const bootstrap = await params.resolveBootstrap();
  return { skills, bootstrap };
}
