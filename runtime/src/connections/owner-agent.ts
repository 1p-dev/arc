import { loadConfig } from "../config/config.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import { resolveDefaultAgentId } from "../vault/access.js";

/**
 * The agent a connection belongs to when a person makes it, and the one that may set connections
 * up: this installation's default agent, as Vault itself decides which agent is main. Most
 * installations call it `main`, but not all do; an instance whose default is another agent would
 * otherwise give every connection to an agent that does not exist.
 */
export function connectionOwnerAgentId(): string {
  try {
    return resolveDefaultAgentId(composeAgentsIntoConfig(loadConfig() as Record<string, unknown>) as never);
  } catch {
    return "main";
  }
}

export function isConnectionOwnerAgent(agentId: string | undefined): boolean {
  return Boolean(agentId) && agentId === connectionOwnerAgentId();
}
