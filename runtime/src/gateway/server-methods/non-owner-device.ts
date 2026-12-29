import { connectionCarriesOwnerAuthority } from "../../agents/session-owner-authority.js";
import { appIsTheOperator, appSenderFields } from "../../apps/permissions/index.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { platformCallerSenderFields } from "../platform-caller.js";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
  normalizeGatewayClientId,
  normalizeGatewayClientMode,
} from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

/**
 * Default provenance for a turn started by a connected non-owner operator device:
 * external user on the webchat transport, stamped `origin: "api"`.
 */
export const NON_OWNER_DEVICE_INPUT_PROVENANCE = Object.freeze({
  kind: "external_user",
  sourceChannel: "webchat",
  origin: "api",
} as const satisfies InputProvenance);

/**
 * True when `internal` carries an explicit server-issued runtime caller mark.
 * Only known truthy/object runtime marks qualify; `false` values and external
 * connection metadata (such as `platformToken`) do not. Dedicated external caller
 * gates (`app`, `platformCaller`, `apiKeyCaller`) are filtered before this runs.
 */
export function hasRuntimeInternalCallerMark(internal: GatewayClient["internal"]): boolean {
  if (!internal) {
    return false;
  }
  return (
    internal.syntheticOperator === true ||
    internal.allowModelOverride === true ||
    internal.allowPoolOverride === true ||
    internal.operatorQueuedMessage === true ||
    internal.allowInternalSystemEntry === true ||
    internal.allowEphemeralSessionDelete === true ||
    internal.allowAcpSessionCreate === true ||
    internal.allowCronCreatedBy === true ||
    internal.allowRemoteAuthorAttribution === true ||
    internal.allowMessageOrigin === true ||
    internal.trustedRunAuthority === "owner" ||
    internal.ownerTurnAuthority === true ||
    internal.localHostOperator === true ||
    internal.uiCardChannelPress !== undefined ||
    internal.localRuntimeCapability !== undefined ||
    internal.engramAdmission !== undefined
  );
}

/**
 * True when `client` is an external operator device connection without owner
 * authority (such as a device granted `operator.write` without `operator.admin`).
 *
 * Excludes:
 * - missing/role-less/scope-less callers and non-operator roles,
 * - in-process synthetic runtime clients (`createSyntheticOperatorClient`), durable queue
 *   dispatches, card channel presses, local runtime capabilities, and canonical runtime
 *   self-connections (`allowGatewayRuntimeSessionMutation`),
 * - device-less `gateway-client` backend re-entry callers (on the wire, external device-less
 *   backend clients have their scopes stripped or are rejected at handshake, whereas any
 *   paired external device claiming `gateway-client`/`backend` carries `connect.device.id`
 *   and is still classified here),
 * - Arc apps, software platform callers, and MCP API keys (handled by their own gates).
 */
export function isNonOwnerDeviceConnection(client: GatewayClient | null | undefined): boolean {
  if (!client?.connect?.client) {
    return false;
  }
  if (client.connect.role !== "operator" || !Array.isArray(client.connect.scopes)) {
    return false;
  }
  if (
    appIsTheOperator(client) !== undefined ||
    client.internal?.platformCaller !== undefined ||
    client.internal?.apiKeyCaller !== undefined
  ) {
    return false;
  }
  if (hasRuntimeInternalCallerMark(client.internal)) {
    return false;
  }
  const hasDeviceIdentity = Boolean(client.connect.device?.id?.trim());
  const isGatewayBackendClient =
    normalizeGatewayClientId(client.connect.client.id) === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT &&
    normalizeGatewayClientMode(client.connect.client.mode) === GATEWAY_CLIENT_MODES.BACKEND;
  if (isGatewayBackendClient && !hasDeviceIdentity && client.internal?.platformToken === undefined) {
    return false;
  }
  const appSender = appSenderFields(client);
  const platformSender = platformCallerSenderFields(client);
  return !connectionCarriesOwnerAuthority({
    scopes: client.connect.scopes,
    ...appSender.ownerConnection,
    ...platformSender.ownerConnection,
  });
}

/**
 * Build turn provenance for a non-owner device connection: stamps `origin: "api"`
 * onto any declared provenance, or returns `NON_OWNER_DEVICE_INPUT_PROVENANCE`.
 */
export function nonOwnerDeviceTurnProvenance(declared?: InputProvenance): InputProvenance {
  return declared ? { ...declared, origin: "api" as const } : { ...NON_OWNER_DEVICE_INPUT_PROVENANCE };
}
