/**
 * Agent id -> prompt role, for choosing prompt-config defaults.
 *
 * The answer is the agent's id: `main`, `coordinator`, `engram` and
 * `passthrough` are their own roles and every other agent is a `worker`
 * (`inferPromptConfigRoleHint`). It used to read the agent's card as well, for
 * words that chose a worker kind, which the prompt role never told apart; an
 * agent's kind is now what was declared about it, never words in its title
 * (operator, 2026-11-12), and the Prompt tab's reset reads it from the agent's
 * profile row (`prompt-config.skill-defaults` in rpc.ts).
 *
 * Moved out of `plugin/src/role-resolvers.ts` by chunk 13. That file also
 * re-exported `resolveAgentWorkspaceDir` as a convenience; the re-export is
 * gone and its callers import the workspace authority directly, so there is one
 * import path for it rather than two.
 */
import { type AgentRoleHint, inferPromptConfigRoleHint } from "./config.js";

/** Map agentId to a role hint for default prompt-config selection. */
export function resolveRoleHint(agentId: string): AgentRoleHint {
  return inferPromptConfigRoleHint({ agentId });
}
