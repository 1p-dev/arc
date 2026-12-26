import { appIsTheOperator } from "../../apps/permissions/index.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { isOperatorChatConnection } from "../operator-chat-connection.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

/**
 * Pure. Whether an answer to an operator request is the operator's own, so the turn it starts in the asking chat
 * carries the operator's origin (T-7c41d2e9a8b3, Frank 28 Nov 2026: a yes on a Now card carries his authority exactly
 * as a reply in his own chat does). Only `operator.respondToRequest` asks it, and only of the connection the answer came
 * over: the rule a card answered in a chat meets (`isOperatorChatConnection`), so a Now card and a chat card agree.
 * That is the operator's own chat UI (the Now page, the bell), or an app of this installation an owner's device opened
 * (Live arc). Never a coding harness on its API key (`decision_answer`), any other app, a local runtime capability, or
 * a connection that only holds the shared gateway token's scopes (the CLI, a backend, a plugin process); never anything
 * the request's params say (`via`, `from`, which stay display-only). Every non-operator RPC caller carries an explicit
 * `"api"` origin so its answer never inherits the asking chat's last turn origin.
 *
 * The stamp only names where the answer came from. The asking chat's own refusals stand: a session or job an outside
 * turn started keeps that origin before any stamp (`resolveTurnOrigin`), and a shared, hosted, sandboxed or harness
 * session is refused by the session half of the inside rule (`insideTurnDrives`).
 */
export function operatorAnswerOrigin(client: GatewayRequestHandlerOptions["client"]): {
  answeredAsOperator?: true;
  answerOrigin?: MessageOrigin;
} {
  return isOperatorChatConnection(client) ? { answeredAsOperator: true } : { answerOrigin: "api" };
}

/**
 * Pure. Whether a dismissal came directly over the operator's own chat UI or
 * owner-minted Arc app (`isOperatorChatConnection`), so the `dismissed` turn in
 * the asking chat carries `"operator"`. Stricter than `isOperatorDismissCaller`:
 * the CLI may dismiss an entry, but its dismissal turn carries `"api"`.
 */
export function operatorDismissOrigin(client: GatewayRequestHandlerOptions["client"]): { dismissedAsOperator?: true } {
  return isOperatorChatConnection(client) ? { dismissedAsOperator: true } : {};
}

/**
 * Pure. Whether this connection may dismiss an inbox entry (`operator.dismissRequest`).
 *
 * Permits:
 * - the operator's own connections (Web UI, mobile, operator CLI — `isOperatorCaller` with `role === "operator"`),
 * - this installation's own apps minted by an owner's device (`appIsTheOperator(client) === true` with `role === "operator"`).
 *
 * Refuses:
 * - agents and loopback `gateway-client` tools,
 * - MCP API keys (`internal.apiKeyCaller`),
 * - local runtime capabilities (`internal.localRuntimeCapability`),
 * - software platform callers (`internal.platformCaller`),
 * - downloaded or non-owner apps (`appIsTheOperator(client) === false`),
 * - missing clients or non-operator roles.
 */
export function isOperatorDismissCaller(client: GatewayClient | null | undefined): boolean {
  if (
    !client?.connect?.client ||
    client.connect.role !== "operator" ||
    client.internal?.apiKeyCaller ||
    client.internal?.localRuntimeCapability ||
    client.internal?.platformCaller
  ) {
    return false;
  }
  const appAsOperator = appIsTheOperator(client);
  if (appAsOperator !== undefined) {
    return appAsOperator;
  }
  return isOwnerOperatorCaller(client);
}
