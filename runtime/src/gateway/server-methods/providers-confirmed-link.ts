import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { loadConfig } from "../../config/config.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { agentInSessionHoldsUse } from "../../vault/agent-item-use.js";

/**
 * The gateway's own check of a `confirmedLink` from a caller that is not the operator (T-ed83194ae649). The `providers`
 * tool already runs the confirm step and refuses a sandboxed session and an agent without use of the item; this does it
 * again here, from the session the call names, so a second agent-facing caller of `providers.connect` cannot skip them.
 * The confirmed link never widens where a key may go: the destination rule runs whatever the caller says
 * (vault/provider-credential-destination.ts).
 */
export type ConfirmedLinkCallerDeps = {
  sessionOf?: (sessionKey: string) => { agentId: string; sandboxed: boolean };
  holdsUse?: (agent: { agentId: string; sessionKey: string }, itemId: string) => Promise<boolean>;
};

export async function confirmedLinkCallerProblem(
  params: { requestedBy?: string; requestedFrom?: string; itemId: string },
  deps: ConfirmedLinkCallerDeps = {},
): Promise<string | undefined> {
  const agentId = params.requestedBy?.trim();
  const sessionKey = params.requestedFrom?.trim();
  if (!agentId || !sessionKey) {
    return "a confirmedLink from an agent names the agent and the session it confirmed in (requestedBy, requestedFrom)";
  }
  // Only an agent's own session key: anything else would resolve to the default agent.
  if (parseAgentSessionKey(sessionKey)?.agentId !== agentId.toLowerCase()) {
    return "requestedFrom is not a session of the agent in requestedBy";
  }
  const session = (
    deps.sessionOf ?? ((key: string) => resolveSandboxRuntimeStatus({ cfg: loadConfig(), sessionKey: key }))
  )(sessionKey);
  if (session.agentId.trim().toLowerCase() !== agentId.toLowerCase()) {
    return "requestedFrom is not a session of the agent in requestedBy";
  }
  if (session.sandboxed) {
    return "a sandboxed session can't connect a key stored for something else";
  }
  const holdsUse =
    deps.holdsUse ??
    ((agent: { agentId: string; sessionKey: string }, itemId: string) =>
      agentInSessionHoldsUse(agent, itemId, "connect a stored key to a provider"));
  if (!(await holdsUse({ agentId, sessionKey }, params.itemId))) {
    return `${agentId} holds no use of the Vault item ${params.itemId} in that session's project`;
  }
  return undefined;
}
