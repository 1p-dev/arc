/**
 * Who may start a chat on an account pool through a message's `sessionOverrides` (`poolId` /
 * `poolCoversChildren`): the `agent` RPC and the composer queue (`chat.queue.enqueue`, and the RPC's race fallback
 * into it). The pool is stored as the operator's own pick (`poolAssignedBy: "operator"`), which the agent-side
 * cross-payer guard never second-guesses, so admin scope alone is not enough. The runtime's own clients hold it too:
 * the loopback tool client, a plugin route's client, `callGateway`'s backend clients.
 */
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

type Client = GatewayRequestHandlerOptions["client"];

/**
 * The owner's own connection: admin scope, nothing the runtime marked on it (`client.internal`: no app, platform token,
 * loopback CLI, harness API key or runtime re-entry), and not a runtime backend client by its connect frame. The
 * composer queue asks it too before it marks a row's text as the operator's (`operatorConnection`).
 */
export function isOwnerConnectionForPoolPick(client: Client): boolean {
  if (!client || client.internal !== undefined) {
    return false;
  }
  const info = client.connect?.client;
  if (info?.id === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT || info?.mode === GATEWAY_CLIENT_MODES.BACKEND) {
    return false;
  }
  const scopes = Array.isArray(client.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE);
}

/**
 * The `agent` RPC's rule: the owner's own connection, or the durable queue's dispatch of a row the gateway stamped on
 * one (`internal.allowPoolOverride`, set only by `runGatewaySubagentFromSessionInput` for a `poolOverrideAuthorized`
 * row).
 */
export function mayPickSessionPool(client: Client): boolean {
  return client?.internal?.allowPoolOverride === true || isOwnerConnectionForPoolPick(client);
}
