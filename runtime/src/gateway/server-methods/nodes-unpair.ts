import { revokeOrdinaryHarnessComputerConsentForComputer } from "../../agents/agent-harness/ordinary-computer-consent.js";
import { removePairedDevice } from "../../infra/device-pairing.js";
import { removePushRegistrationsForDevices } from "../../infra/push-registrations.js";
import { recordDeviceAccessEnded } from "../device-access-endings.js";
import { revokeCompanionKeysForRemovedDevice } from "../device-companion-keys.js";
import { teardownNodeConnection } from "../node-connection-teardown.js";
import { ErrorCodes, errorShape, validateNodeListParams } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Signing out is not an eviction, so the socket closes normally (1000) rather
 * than with the policy-violation code `device.pair.remove` uses. The companion
 * reads the difference: 1008 means "you were cut off, tell the user"; 1000 after
 * its own request means the sign-out it asked for completed.
 */
const UNPAIR_SELF_CLOSE_CODE = 1000;
const UNPAIR_SELF_CLOSE_REASON = "device unpaired";

/**
 * `node.unpair.self` -- a Sidekick computer forgetting its own pairing.
 *
 * Sign out in the companion "ends the connection and forgets the pairing on
 * both sides", so the instance side of that has to be callable BY the computer:
 * the operator-only `device.pair.remove` needs an operator token the companion
 * does not hold (PLAN.md section 6). The subject is always the calling
 * connection's own device, never a deviceId in the params, which is why the
 * method takes none -- a node cannot use it to unpair a different computer.
 *
 * The removal deliberately does not denylist. See `removePairedDevice`: the same
 * computer signs in again after a fresh login, and burning its device identity
 * on every sign-out is what left one machine with several rows on the Devices
 * page (operator finding, 2026-09-06). Revoking a device stays the operator's
 * action from that page.
 */
export const nodeUnpairHandlers: GatewayRequestHandlers = {
  "node.unpair.self": async ({ params, respond, context, client }) => {
    // Reuses the empty-params validator, as node.canvas.capability.refresh does.
    if (!validateNodeListParams(params)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "node.unpair.self takes no parameters"));
      return;
    }
    const deviceId = client?.connect?.device?.id?.trim() ?? "";
    if (!deviceId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "connection has no device identity"));
      return;
    }
    const removed = await removePairedDevice(deviceId, undefined, { revoke: false });
    recordDeviceAccessEnded(deviceId);
    if (!removed) {
      await removePushRegistrationsForDevices([deviceId]);
      revokeOrdinaryHarnessComputerConsentForComputer({ nodeId: deviceId });
      try {
        const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
        await getAcpSessionManager().endOrdinaryHarnessSessionsOnComputer({
          nodeId: deviceId,
          reason: "device-unpaired",
        });
      } catch {
        // Best-effort: runtime authorization and warm-handle checks also fail closed.
      }
    }
    const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(deviceId);
    const connId = client?.connId;
    const nodeId = connId
      ? teardownNodeConnection({
          connId,
          nodeRegistry: context.nodeRegistry,
          nodeUnsubscribeAll: context.nodeUnsubscribeAll,
        })
      : null;
    context.logGateway.info(
      `node unpaired itself device=${deviceId} node=${nodeId ?? "unregistered"} ` +
        `paired=${removed ? "yes" : "no"} companionKeys=${companionKeysRemoved}`,
    );
    // Reply first, then close: the companion is waiting on this response to know
    // the instance forgot it before it clears its own stored credentials.
    respond(true, { deviceId, removed: Boolean(removed), revoked: false }, undefined);
    context.closeDeviceConnections(deviceId, UNPAIR_SELF_CLOSE_CODE, UNPAIR_SELF_CLOSE_REASON);
  },
};
