import { createSubsystemLogger } from "../logging/subsystem.js";
import { getSessionProjectId } from "../projects/store.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { createVaultHarnessContext } from "./access.js";
import { getVaultService } from "./runtime.js";

/**
 * The values a harness agent's own MCP servers are given when its session
 * starts (`acp/control-plane/harness-mcp-servers.ts`, `fillSecret`): each
 * `vault:{id}` the registry entry names, resolved as the harness agent
 * itself (`harness` principal, the session key's agent) in its session's
 * project, so it gets exactly the keys it was granted and no other agent's.
 *
 * Undefined, never a throw, when the agent may not have the item or it is
 * gone: the server is then left out, never sent the literal. The line logged
 * names the session and the item, never the value.
 */

const log = createSubsystemLogger("vault");

type Deps = {
  getService?: typeof getVaultService;
  projectOf?: (sessionKey: string) => string;
};

export function harnessMcpSecretFiller(
  sessionKey: string,
  deps: Deps = {},
): (itemId: string) => Promise<string | undefined> {
  const recipient = parseAgentSessionKey(sessionKey)?.agentId?.trim().toLowerCase();
  return async (itemId) => {
    if (!recipient) {
      return undefined;
    }
    try {
      const context = createVaultHarnessContext({
        harnessId: recipient,
        sessionKey,
        projectId: (deps.projectOf ?? getSessionProjectId)(sessionKey),
        consumer: "harness-mcp",
        purpose: "an MCP server a harness agent's session is given",
      });
      const material = await (await (deps.getService ?? getVaultService)()).resolveForHarnessMcp(context, itemId);
      const value = material.toString("utf8");
      material.fill(0);
      return value || undefined;
    } catch (error) {
      log.warn(
        `evt=harness_mcp_value_refused session=${sessionKey} item=${itemId} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
      return undefined;
    }
  };
}
