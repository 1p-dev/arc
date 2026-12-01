import { createVaultAgentContext } from "./access.js";
import { getVaultService } from "./runtime.js";
import { VaultAccessDeniedError, type VaultService } from "./service.js";
import type { VaultAuthorizationContext } from "./types.js";

/**
 * Does this agent, in its project, hold use of the item? The Vault's own answer, from its grants and the operator's
 * shares (`checkItemAccess`): the per-project and per-agent approvals Frank kept (20 Nov 2026). A context the Vault
 * gives no surface (a sandboxed or remote agent, the passthrough) holds none.
 */
export async function agentHoldsUse(
  service: Pick<VaultService, "checkItemAccess">,
  context: VaultAuthorizationContext,
  itemId: string,
): Promise<boolean> {
  const answer = await service.checkItemAccess(context, { itemId, mode: "use" }).catch((error: unknown) => {
    if (error instanceof VaultAccessDeniedError) {
      return undefined;
    }
    throw error;
  });
  return answer?.allowed === true;
}

/** `agentHoldsUse` for an agent in one of its sessions, the project being that session's. */
export async function agentInSessionHoldsUse(
  agent: { agentId?: string; sessionKey?: string },
  itemId: string,
  purpose: string,
): Promise<boolean> {
  let context: VaultAuthorizationContext;
  try {
    context = createVaultAgentContext(
      { agentId: agent.agentId, sessionKey: agent.sessionKey },
      { consumer: "providers", purpose },
    );
  } catch {
    return false;
  }
  return await agentHoldsUse(await getVaultService(), context, itemId);
}
