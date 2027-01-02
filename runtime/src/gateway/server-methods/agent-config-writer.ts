import { appIsTheOperator, isAppClient } from "../../apps/permissions/index.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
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
 * CLI or RPC client, are neither. The config writes (`config.ts`) refuse an
 * agent's change of what only the operator decides. A leaf, so a method that asks it does not take on the
 * config methods' imports.
 */
export function isAgentConfigWriter(client: GatewayClient | null | undefined): boolean {
  if (client?.internal?.localRuntimeCapability) {
    return true;
  }
  // An Arc app's own connection: this installation's app that an owner's device minted is the operator, like the UI
  // (Frank, 24 Nov 2026, 23:00-23:03); any other app writes no more than an agent may.
  const appAsOperator = appIsTheOperator(client);
  if (appAsOperator !== undefined) {
    return !appAsOperator;
  }
  const info = client?.connect?.client;
  return (
    normalizeGatewayClientId(info?.id) === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT &&
    info?.displayName === AGENT_TOOL_CLIENT_DISPLAY_NAME
  );
}

/**
 * Is this request the operator's own? Only a connection that is neither an
 * agent's (above) nor the runtime's own backend client, which every tool,
 * plugin and the provider seam connect as under one id whatever display name
 * they give, and not a request with no connection at all. An action that spends
 * the operator's money (making a per-token key routable) asks this, so a tool
 * that reaches the method over the loopback is refused as an agent is. An Arc
 * app's connection is the operator's when the app is the operator
 * (`appIsTheOperator`), and is refused as an agent is otherwise.
 */
export function isOperatorCaller(client: GatewayClient | null | undefined): boolean {
  if (!client?.connect?.client || client?.internal?.platformCaller || isAgentConfigWriter(client)) {
    return false;
  }
  return normalizeGatewayClientId(client.connect.client.id) !== GATEWAY_CLIENT_IDS.GATEWAY_CLIENT;
}

/**
 * Is this gateway request from the owner's own connection?
 *
 * Enforces the owner flag at the RPC boundary for money/payer mutations
 * (`pools.*` writes, `onboard.auth.remove`, T-1208):
 * - refuses agents, loopback `gateway-client` tools, all API keys (which
 *   connect as `gateway-client`, plus defence-in-depth `apiKeyCaller` check),
 *   local runtime capabilities, software platform callers, outside/downloaded
 *   apps, and missing clients (`isOperatorCaller`);
 * - allows this installation's own apps minted by the owner (`appIsTheOperator`);
 * - requires `role === "operator"` (when set) and `operator.admin` scope on
 *   every other connection so a write-only device cannot change which accounts
 *   pay or disconnect a provider.
 */
export function isOwnerOperatorCaller(client: GatewayClient | null | undefined): boolean {
  if (!isOperatorCaller(client)) {
    return false;
  }
  const apiKeyCaller = client?.internal?.apiKeyCaller;
  if (apiKeyCaller && !apiKeyCaller.scopes.includes("mcp.owner")) {
    return false;
  }
  const role = client?.connect?.role;
  if (role !== undefined && role !== "operator") {
    return false;
  }
  if (appIsTheOperator(client) === true) {
    return true;
  }
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

/**
 * Direct operator connection excluding every Arc app (even this installation's own),
 * without requiring `operator.admin` (for operator-only READ RPCs and config-write guards
 * where `authorizeGatewayMethod` already enforces `ADMIN_SCOPE`).
 */
export function isDirectOperatorCaller(client: GatewayClient | null | undefined): boolean {
  if (!isOperatorCaller(client) || isAppClient(client) || client?.internal?.apiKeyCaller) {
    return false;
  }
  const role = client?.connect?.role;
  return role === undefined || role === "operator";
}

/**
 * Owner operator connection excluding every Arc app (even this installation's own).
 * Used for irreversible actions that require the operator's own confirmation in Arc.
 */
export function isDirectOwnerOperatorCaller(client: GatewayClient | null | undefined): boolean {
  if (client?.internal?.apiKeyCaller) {
    return false;
  }
  return isOwnerOperatorCaller(client) && !isAppClient(client);
}

/**
 * True only for the runtime's own admin-scoped loopback `gateway-client` connection (used by
 * in-process agent tools via `withLoopbackGateway`), excluding platform callers, local runtime
 * capabilities, and non-owner Arc apps. Used alongside `isHeldRunOwnerTurn` so only a genuine
 * in-process tool call can resolve its live run's server-held owner flag.
 */
export function isInternalLoopbackToolCaller(client: GatewayClient | null | undefined): boolean {
  if (
    !client?.connect?.client ||
    client?.internal?.platformCaller ||
    client?.internal?.localRuntimeCapability ||
    // An API key connects as `gateway-client` too, from outside: never the runtime's own tool connection.
    client?.internal?.apiKeyCaller ||
    appIsTheOperator(client) === false
  ) {
    return false;
  }
  if (normalizeGatewayClientId(client.connect.client.id) !== GATEWAY_CLIENT_IDS.GATEWAY_CLIENT) {
    return false;
  }
  const scopes = client.connect.scopes;
  return Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

/**
 * True for the runtime's own canonical-device backend connection (such as
 * `callGatewayTool` with least-privilege scopes or `withLoopbackGateway`),
 * excluding platform callers, local runtime capabilities, API keys, and Arc apps.
 * External paired devices never receive `internal.allowMessageOrigin`.
 */
export function isInternalGatewayRuntimeCaller(client: GatewayClient | null | undefined): boolean {
  if (
    !client?.connect?.client ||
    client.internal?.platformCaller ||
    client.internal?.localRuntimeCapability ||
    client.internal?.apiKeyCaller ||
    appIsTheOperator(client) !== undefined
  ) {
    return false;
  }
  if (normalizeGatewayClientId(client.connect.client.id) !== GATEWAY_CLIENT_IDS.GATEWAY_CLIENT) {
    return false;
  }
  return isInternalLoopbackToolCaller(client) || client.internal?.allowMessageOrigin === true;
}
