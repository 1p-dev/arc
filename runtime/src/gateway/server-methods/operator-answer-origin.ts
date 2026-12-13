import type { MessageOrigin } from "../../sessions/message-origin.js";
import { isOperatorChatConnection } from "../operator-chat-connection.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/**
 * Pure. Whether an answer to an operator request is the operator's own, so the turn it starts in the asking chat
 * carries the operator's origin (T-7c41d2e9a8b3, Frank 28 Nov 2026: a yes on a Now card carries his authority exactly
 * as a reply in his own chat does). Only `operator.respondToRequest` asks it, and only of the connection the answer came
 * over: the rule a card answered in a chat meets (`isOperatorChatConnection`), so a Now card and a chat card agree.
 * That is the operator's own chat UI (the Now page, the bell), or an app of this installation an owner's device opened
 * (Live arc). Never a coding harness on its API key (`decision_answer`), any other app, a local runtime capability, or
 * a connection that only holds the shared gateway token's scopes (the CLI, a backend, a plugin process); never anything
 * the request's params say (`via`, `from`, which stay display-only). Every non-operator RPC caller carries an explicit
 * `"api"` origin so its answer never inherits the asking chat's last turn origin (T-4e8a2c6f1b93).
 *
 * The stamp only names where the answer came from. The asking chat's own refusals stand: a session or job an outside
 * turn started keeps that origin before any stamp (`resolveTurnOrigin`), and a shared, hosted, sandboxed or harness
 * session is refused by the session half of the inside rule (`insideTurnDrives`).
 */
export function operatorAnswerOrigin(
  client: GatewayRequestHandlerOptions["client"],
): { answeredAsOperator?: true; answerOrigin?: MessageOrigin } {
  return isOperatorChatConnection(client) ? { answeredAsOperator: true } : { answerOrigin: "api" };
}
