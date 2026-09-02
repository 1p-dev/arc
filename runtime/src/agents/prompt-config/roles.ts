/**
 * Agent id -> role hint, for choosing prompt and skill defaults.
 *
 * Four lines each, and the load-bearing part is the JOIN: the agent's
 * registered profile supplies the domain, name and strengths the inference
 * reads. Drop the registry lookup and every named specialist quietly resolves
 * to the generic default, with nothing failing.
 *
 * `resolveRoleHint` collapses onto the six prompt roles; `resolveSkillsRoleHint`
 * keeps the wider skills taxonomy. Conflating them is how a coder agent gets
 * main's skill list.
 *
 * Moved out of `plugin/src/role-resolvers.ts` by chunk 13. That file also
 * re-exported `resolveAgentWorkspaceDir` as a convenience; the re-export is
 * gone and its callers import the workspace authority directly, so there is one
 * import path for it rather than two.
 */
import { getAgentProfile } from "../registry/profiles.js";
import {
  type AgentRoleHint,
  inferPromptConfigRoleHint,
  inferSkillsRoleHint,
} from "./config.js";

/** Map agentId to a role hint for default prompt-config selection. */
export function resolveRoleHint(agentId: string): AgentRoleHint {
  const profile = getAgentProfile(agentId);
  return inferPromptConfigRoleHint({
    agentId,
    domain: profile?.domain,
    title: profile?.name,
    description: profile?.strengths,
  });
}

export function resolveSkillsRoleHint(agentId: string): string {
  const profile = getAgentProfile(agentId);
  return inferSkillsRoleHint({
    agentId,
    domain: profile?.domain,
    title: profile?.name,
    description: profile?.strengths,
  });
}
