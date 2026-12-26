import { appIsTheOperator } from "../apps/permissions/index.js";
import { resolveCallerIdentity } from "./api-key-caller.js";
import type { GatewayClient } from "./server-methods/types.js";

/**
 * Whether a caller is kept from where a chat runs: an app that doesn't act as the operator, and an API key. The one
 * rule for every read that carries it: `sessionTarget` on `sessions.list`, and `harness` on the chat list's reads
 * (`chat-harness.ts`).
 */
export function withholdsSessionTarget(client: GatewayClient | null | undefined): boolean {
  return appIsTheOperator(client) === false || resolveCallerIdentity(client).kind === "api-key";
}
