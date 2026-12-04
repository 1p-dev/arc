import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { FALLBACK_AGENT_ID } from "../../gateway/http-utils.js";

type Awaitable<T> = T | Promise<T>;

/**
 * Resolve ordinary agent skill and bootstrap resources lazily. Engram owns its
 * complete prompt, and passthrough is a bare LLM relay with no skills or
 * workspace bootstrap files, so discovering these resources would only waste
 * synchronous I/O or create an unnecessary side channel through skill
 * environment overrides or workspace bootstrap hooks.
 */
export async function resolveOrdinaryAgentPromptResources<TSkills, TBootstrap>(params: {
  agentId: string | undefined;
  resolveSkills: () => Awaitable<TSkills>;
  resolveBootstrap: () => Awaitable<TBootstrap>;
}): Promise<{ skills: TSkills; bootstrap: TBootstrap } | null> {
  if (isEngramAgentId(params.agentId) || params.agentId === FALLBACK_AGENT_ID) {
    return null;
  }
  const skills = await params.resolveSkills();
  const bootstrap = await params.resolveBootstrap();
  return { skills, bootstrap };
}
