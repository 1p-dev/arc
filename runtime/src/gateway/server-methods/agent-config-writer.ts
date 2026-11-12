import {
  AGENT_TOOL_CLIENT_DISPLAY_NAME,
  GATEWAY_CLIENT_IDS,
  normalizeGatewayClientId,
} from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

/**
 * Is this request an agent's? An agent reaches the gateway's methods through
 * its tools, which connect as the runtime's backend client under the agent
 * display name (`agents/tools/gateway.ts`), or through a local runtime
 * capability issued to its process. The operator's UI, and the operator's own
 * CLI or RPC client, are neither. The config writes (`config.ts`) and the
 * seat-key switch (`api-keys.ts`) refuse an agent's change of what only the
 * operator decides. A leaf, so a method that asks it does not take on the
 * config methods' imports.
 */
export function isAgentConfigWriter(client: GatewayClient | null | undefined): boolean {
  if (client?.internal?.localRuntimeCapability) {
    return true;
  }
  const info = client?.connect?.client;
  return (
    normalizeGatewayClientId(info?.id) === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT &&
    info?.displayName === AGENT_TOOL_CLIENT_DISPLAY_NAME
  );
}
