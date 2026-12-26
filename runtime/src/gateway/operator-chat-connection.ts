import { connectionCarriesOwnerAuthority } from "../agents/session-owner-authority.js";
import { appIsTheOperator, isAppClient } from "../apps/permissions/index.js";
import { isChatUiClient } from "../utils/message-channel.js";
import type { GatewayClient } from "./server-methods/types.js";

/**
 * Is this connection the operator's own chat UI? Decided from facts the
 * gateway established at connect, never from the request: the authenticated
 * operator role with owner authority (`operator.admin`), server-issued caller
 * marks (`app`, `apiKeyCaller`, `localRuntimeCapability`) and the chat client
 * identity. A node, an API key, a write-only device connection, a peer's
 * dispatch and the platform's own synthetic clients all answer no, whatever
 * client identity their connect frame declared.
 */
export function isOperatorChatConnection(client: GatewayClient | null | undefined): boolean {
  // An Arc app's connection: this installation's app that an owner's device minted is the operator, like the UI
  // (Frank, 24 Nov 2026, 23:00-23:03), so it answers a card as the person does; any other app never does.
  const appAsOperator = appIsTheOperator(client);
  if (appAsOperator !== undefined) {
    return appAsOperator && client?.connect?.role === "operator";
  }
  if (client?.internal?.apiKeyCaller || client?.internal?.localRuntimeCapability || client?.internal?.platformCaller) {
    return false;
  }
  return (
    client?.connect?.role === "operator" &&
    connectionCarriesOwnerAuthority({ scopes: client.connect.scopes }) &&
    isChatUiClient(client.connect.client)
  );
}

/**
 * Is this connection directly the operator's own browser chat UI, excluding all Arc apps
 * (even apps minted on this installation)? Used by credential-binding endpoints that must
 * only run from the operator's Connections page.
 */
export function isDirectOperatorChatConnection(client: GatewayClient | null | undefined): boolean {
  if (isAppClient(client)) {
    return false;
  }
  return isOperatorChatConnection(client);
}
