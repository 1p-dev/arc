import {
  PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
  resolveCanonicalGatewayDeviceIdentity,
} from "../../infra/canonical-gateway-device.js";
import {
  approveDevicePairing,
  forgetStaleDevices,
  getPairedDevice,
  isPairedDeviceStale,
  listDevicePairing,
  normalizeDeviceLabel,
  removePairedDevice,
  setPairedDeviceLabel,
  type DeviceAuthToken,
  type PairedDevice,
  type RotateDeviceTokenDenyReason,
  rejectDevicePairing,
  revokeDeviceToken,
  rotateDeviceToken,
  summarizeDeviceTokens,
} from "../../infra/device-pairing.js";
import { normalizeDeviceAuthScopes } from "../../shared/device-auth.js";
import { findClashingDeviceNames, resolveShownDeviceName } from "../../shared/device-name.js";
import { resolveMissingRequestedScope } from "../../shared/operator-scope-compat.js";
import { peekProcessPlayerOneAuthService } from "../player-one-auth-process.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateDevicePairApproveParams,
  validateDevicePairForgetParams,
  validateDevicePairForgetStaleParams,
  validateDevicePairListParams,
  validateDevicePairRemoveParams,
  validateDevicePairRenameParams,
  validateDevicePairRejectParams,
  validateDeviceTokenRevokeParams,
  validateDeviceTokenRotateParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const DEVICE_TOKEN_ROTATION_DENIED_MESSAGE = "device token rotation denied";
const RESERVED_DEVICE_MUTATION_DENIED_MESSAGE = "reserved system device cannot be revoked";

function resolveReservedGatewayDeviceId(): string {
  return resolveCanonicalGatewayDeviceIdentity().deviceId;
}

function isReservedGatewayDevice(deviceId: string, reservedDeviceId: string): boolean {
  return deviceId.trim() === reservedDeviceId;
}

/**
 * What a Devices row says beyond what the record stores.
 *
 * All three are read at request time rather than persisted, because all three
 * are about the moment somebody looked: whether the computer is here now,
 * whether it has been away long enough to be worth forgetting, and whether the
 * row beside it is showing the same name.
 */
type PairedDeviceLiveFlags = {
  connected: boolean;
  stale: boolean;
  nameClash: boolean;
};

function redactPairedDevice(
  device: { deviceId: string; tokens?: Record<string, DeviceAuthToken> } & Record<string, unknown>,
  reservedDeviceId: string,
  live?: PairedDeviceLiveFlags,
) {
  const { tokens, approvedScopes: _approvedScopes, ...rest } = device;
  const reserved = isReservedGatewayDevice(device.deviceId, reservedDeviceId);
  if (reserved) {
    const {
      displayName: _displayName,
      label: _label,
      platform: _platform,
      deviceFamily: _deviceFamily,
      hardware: _hardware,
      machineId: _machineId,
      ...stableRest
    } = rest;
    return {
      ...stableRest,
      displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
      tokens: summarizeDeviceTokens(tokens), // secret-scan-ok -- summaries omit token values
      reserved: true,
      ...(live ? { ...live, stale: false } : {}),
    };
  }
  return {
    ...rest,
    tokens: summarizeDeviceTokens(tokens),
    reserved: false,
    ...live,
  };
}

/**
 * The shown name of every paired device, by device id.
 *
 * Built once per listing so a pending request can name the computers it shares
 * a machine with, and so a row can be told it shares its name with another,
 * without either walking the paired list again.
 */
function buildShownNameIndex(paired: readonly PairedDevice[], reservedDeviceId: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const device of paired) {
    const shown = isReservedGatewayDevice(device.deviceId, reservedDeviceId)
      ? PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME
      : resolveShownDeviceName(device);
    if (shown) {
      names.set(device.deviceId, shown);
    }
  }
  return names;
}

/**
 * Drop the renewal authority a device holds, and say how many keys went.
 *
 * A companion that signed in through the browser keeps a persisted renewal key
 * (`infra/companion-keys.ts`) so its chat windows can mint a bootstrap token
 * long after the ten-minute one from sign-in expired. Every path that takes a
 * device away has to take that key with it, or a removed computer keeps the
 * authority to hand itself a fresh connection. The peek never constructs an
 * auth service: when this process has not started one there is no store to
 * clear either.
 */
async function revokeCompanionKeysForRemovedDevice(deviceId: string): Promise<number> {
  return (await peekProcessPlayerOneAuthService()?.revokeCompanionKeysForDevice(deviceId)) ?? 0;
}

function logDeviceTokenRotationDenied(params: {
  log: { warn: (message: string) => void };
  deviceId: string;
  role: string;
  reason: RotateDeviceTokenDenyReason | "caller-missing-scope" | "unknown-device-or-role";
  scope?: string | null;
}) {
  const suffix = params.scope ? ` scope=${params.scope}` : "";
  params.log.warn(
    `device token rotation denied device=${params.deviceId} role=${params.role} reason=${params.reason}${suffix}`,
  );
}

export const deviceHandlers: GatewayRequestHandlers = {
  "device.pair.list": async ({ params, respond, context }) => {
    if (!validateDevicePairListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.pair.list params: ${formatValidationErrors(validateDevicePairListParams.errors)}`,
        ),
      );
      return;
    }
    const list = await listDevicePairing();
    const reservedDeviceId = resolveReservedGatewayDeviceId();
    const connectedDeviceIds = context.listConnectedDeviceIds();
    const shownNames = buildShownNameIndex(list.paired, reservedDeviceId);
    const clashingNames = findClashingDeviceNames(
      list.paired.map((device) => ({ displayName: shownNames.get(device.deviceId) })),
    );
    const now = Date.now();
    respond(
      true,
      {
        // A pending request carries device ids; nobody approving one knows a
        // device id by sight. The names are resolved here rather than copied
        // onto the request when it was written, because the paired list moves
        // under a request that sits there for its five minutes.
        pending: list.pending.map((request) =>
          request.sameMachineAs?.length
            ? {
                ...request,
                sameMachineAsNames: request.sameMachineAs.map(
                  (deviceId) => shownNames.get(deviceId) ?? deviceId.slice(0, 8),
                ),
              }
            : request,
        ),
        paired: list.paired.map((device) => {
          const connected = connectedDeviceIds.has(device.deviceId);
          const shown = shownNames.get(device.deviceId);
          return redactPairedDevice(device, reservedDeviceId, {
            connected,
            stale: isPairedDeviceStale({ device, connected, now }),
            nameClash: Boolean(shown && clashingNames.has(shown.toLowerCase())),
          });
        }),
      },
      undefined,
    );
  },
  "device.pair.approve": async ({ params, respond, context, client }) => {
    if (!validateDevicePairApproveParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.pair.approve params: ${formatValidationErrors(validateDevicePairApproveParams.errors)}`,
        ),
      );
      return;
    }
    const { requestId, replace } = params as { requestId: string; replace?: boolean };
    const callerScopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
    const approved = await approveDevicePairing(requestId, { callerScopes, replace });
    if (!approved) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
      return;
    }
    if (approved.status === "forbidden") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `missing scope: ${approved.missingScope}`));
      return;
    }
    context.logGateway.info(
      `device pairing approved device=${approved.device.deviceId} role=${approved.device.role ?? "unknown"}`,
    );
    // Every retired row loses its renewal keys and its live socket as well as
    // its record: the keypair died with the reinstall, so anything still
    // holding one of these is a browser tab or a session that must not be able
    // to hand itself a fresh connection under the old identity.
    for (const replacedDeviceId of approved.replaced) {
      const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(replacedDeviceId);
      context.logGateway.info(
        `device pairing replaced device=${replacedDeviceId} by=${approved.device.deviceId} ` +
          `revoked=yes companionKeys=${companionKeysRemoved}`,
      );
      context.closeDeviceConnections(replacedDeviceId, 1008, "device replaced");
    }
    context.broadcast(
      "device.pair.resolved",
      {
        requestId,
        deviceId: approved.device.deviceId,
        decision: "approved",
        ts: Date.now(),
      },
      { dropIfSlow: true },
    );
    respond(
      true,
      {
        requestId,
        device: redactPairedDevice(approved.device, resolveReservedGatewayDeviceId()),
        replaced: approved.replaced,
      },
      undefined,
    );
  },
  "device.pair.reject": async ({ params, respond, context }) => {
    if (!validateDevicePairRejectParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.pair.reject params: ${formatValidationErrors(validateDevicePairRejectParams.errors)}`,
        ),
      );
      return;
    }
    const { requestId } = params as { requestId: string };
    const rejected = await rejectDevicePairing(requestId);
    if (!rejected) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown requestId"));
      return;
    }
    context.broadcast(
      "device.pair.resolved",
      {
        requestId,
        deviceId: rejected.deviceId,
        decision: "rejected",
        ts: Date.now(),
      },
      { dropIfSlow: true },
    );
    respond(true, rejected, undefined);
  },
  "device.pair.remove": async ({ params, respond, context }) => {
    if (!validateDevicePairRemoveParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.pair.remove params: ${formatValidationErrors(validateDevicePairRemoveParams.errors)}`,
        ),
      );
      return;
    }
    const { deviceId, revoke } = params as { deviceId: string; revoke?: boolean };
    if (isReservedGatewayDevice(deviceId, resolveReservedGatewayDeviceId())) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, RESERVED_DEVICE_MUTATION_DENIED_MESSAGE));
      return;
    }
    const revokes = revoke !== false;
    const removed = await removePairedDevice(deviceId, undefined, { revoke: revokes });
    if (!removed) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown deviceId"));
      return;
    }
    const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(removed.deviceId);
    context.logGateway.info(
      `device pairing removed device=${removed.deviceId} revoked=${revokes ? "yes" : "no"} ` +
        `companionKeys=${companionKeysRemoved}`,
    );
    // [patch:g1] Cut off the revoked device's live socket immediately, so it
    // cannot keep using an already-open connection until it reconnects.
    // A non-revoking removal is a clean-up rather than an eviction, so it gets
    // the normal close code the companion reads as "forgotten, do not retry".
    context.closeDeviceConnections(
      removed.deviceId,
      revokes ? 1008 : 1000,
      revokes ? "device removed" : "device unpaired",
    );
    respond(true, { ...removed, revoked: revokes }, undefined);
  },
  /**
   * Forget a pairing: the row goes, the identity lives.
   *
   * A thin alias of `device.pair.remove` with `revoke: false`, and that is the
   * point of it. Remove defaults to revoking because the Devices page's
   * "remove" has always meant "this must not come back"; a surface that wants
   * the other meaning should not have to remember a flag, because getting it
   * wrong burns a working computer's identity and it comes back tomorrow as a
   * second row (operator ruling 2026-09-12).
   */
  "device.pair.forget": async ({ params, respond, context }) => {
    if (!validateDevicePairForgetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.pair.forget params: ${formatValidationErrors(validateDevicePairForgetParams.errors)}`,
        ),
      );
      return;
    }
    const { deviceId } = params as { deviceId: string };
    if (isReservedGatewayDevice(deviceId, resolveReservedGatewayDeviceId())) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, RESERVED_DEVICE_MUTATION_DENIED_MESSAGE));
      return;
    }
    const removed = await removePairedDevice(deviceId, undefined, { revoke: false });
    if (!removed) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown deviceId"));
      return;
    }
    const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(removed.deviceId);
    context.logGateway.info(
      `device pairing forgotten device=${removed.deviceId} revoked=no companionKeys=${companionKeysRemoved}`,
    );
    // 1000, not 1008: forgetting is a clean-up, and the companion reads the
    // normal close as "forgotten, do not retry" rather than as an eviction.
    context.closeDeviceConnections(removed.deviceId, 1000, "device unpaired");
    respond(true, { ...removed, revoked: false }, undefined);
  },
  /**
   * Forget every computer nothing has seen for `STALE_AFTER_DAYS`.
   *
   * The tidy-up for a Devices page full of reinstalls. It forgets, never
   * revokes, and it skips two kinds of row whatever their stamps say: one that
   * is connected right now, and the reserved internal identity.
   */
  "device.pair.forgetStale": async ({ params, respond, context }) => {
    if (!validateDevicePairForgetStaleParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.pair.forgetStale params: ${formatValidationErrors(
            validateDevicePairForgetStaleParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { forgotten } = await forgetStaleDevices({
      connectedDeviceIds: context.listConnectedDeviceIds(),
      protectedDeviceIds: [resolveReservedGatewayDeviceId()],
    });
    for (const deviceId of forgotten) {
      const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(deviceId);
      context.logGateway.info(
        `device pairing forgotten device=${deviceId} reason=stale revoked=no companionKeys=${companionKeysRemoved}`,
      );
    }
    respond(true, { forgotten }, undefined);
  },
  /**
   * Name a computer, or take the name off again.
   *
   * The label wins over the machine's own `displayName` everywhere a computer is
   * shown, so this is how two rows both calling themselves `host.example.com` stop
   * being a guessing game.
   */
  "device.pair.rename": async ({ params, respond, context }) => {
    if (!validateDevicePairRenameParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.pair.rename params: ${formatValidationErrors(validateDevicePairRenameParams.errors)}`,
        ),
      );
      return;
    }
    const { deviceId, label } = params as { deviceId: string; label: string };
    if (isReservedGatewayDevice(deviceId, resolveReservedGatewayDeviceId())) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, RESERVED_DEVICE_MUTATION_DENIED_MESSAGE));
      return;
    }
    const normalized = normalizeDeviceLabel(label);
    if (!normalized.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, normalized.reason));
      return;
    }
    const renamed = await setPairedDeviceLabel(deviceId, normalized.label);
    if (!renamed) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown deviceId"));
      return;
    }
    // A computer that is connected right now is already named in the standing
    // prompt line and in every live listing, so the registry learns the new
    // name here rather than at its next reconnect.
    context.nodeRegistry.setNodeLabel(renamed.deviceId, renamed.label);
    context.logGateway.info(`device renamed device=${renamed.deviceId} label=${renamed.label ? "set" : "cleared"}`);
    respond(true, { deviceId: renamed.deviceId, label: renamed.label }, undefined);
  },
  "device.token.rotate": async ({ params, respond, context, client }) => {
    if (!validateDeviceTokenRotateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.token.rotate params: ${formatValidationErrors(validateDeviceTokenRotateParams.errors)}`,
        ),
      );
      return;
    }
    const { deviceId, role, scopes } = params as {
      deviceId: string;
      role: string;
      scopes?: string[];
    };
    const pairedDevice = await getPairedDevice(deviceId);
    if (!pairedDevice) {
      logDeviceTokenRotationDenied({
        log: context.logGateway,
        deviceId,
        role,
        reason: "unknown-device-or-role",
      });
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, DEVICE_TOKEN_ROTATION_DENIED_MESSAGE));
      return;
    }
    const callerScopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
    const requestedScopes = normalizeDeviceAuthScopes(
      scopes ?? pairedDevice.tokens?.[role.trim()]?.scopes ?? pairedDevice.scopes,
    );
    const missingScope = resolveMissingRequestedScope({
      role,
      requestedScopes,
      allowedScopes: callerScopes,
    });
    if (missingScope) {
      logDeviceTokenRotationDenied({
        log: context.logGateway,
        deviceId,
        role,
        reason: "caller-missing-scope",
        scope: missingScope,
      });
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, DEVICE_TOKEN_ROTATION_DENIED_MESSAGE));
      return;
    }
    const rotated = await rotateDeviceToken({ deviceId, role, scopes });
    if (!rotated.ok) {
      logDeviceTokenRotationDenied({
        log: context.logGateway,
        deviceId,
        role,
        reason: rotated.reason,
      });
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, DEVICE_TOKEN_ROTATION_DENIED_MESSAGE));
      return;
    }
    const entry = rotated.entry;
    context.logGateway.info(
      `device token rotated device=${deviceId} role=${entry.role} scopes=${entry.scopes.join(",")}`,
    );
    respond(
      true,
      {
        deviceId,
        role: entry.role,
        token: entry.token,
        scopes: entry.scopes,
        rotatedAtMs: entry.rotatedAtMs ?? entry.createdAtMs,
      },
      undefined,
    );
  },
  "device.token.revoke": async ({ params, respond, context }) => {
    if (!validateDeviceTokenRevokeParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid device.token.revoke params: ${formatValidationErrors(validateDeviceTokenRevokeParams.errors)}`,
        ),
      );
      return;
    }
    const { deviceId, role } = params as { deviceId: string; role: string };
    if (isReservedGatewayDevice(deviceId, resolveReservedGatewayDeviceId())) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, RESERVED_DEVICE_MUTATION_DENIED_MESSAGE));
      return;
    }
    const entry = await revokeDeviceToken({ deviceId, role });
    if (!entry) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown deviceId/role"));
      return;
    }
    const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(deviceId);
    context.logGateway.info(
      `device token revoked device=${deviceId} role=${entry.role} companionKeys=${companionKeysRemoved}`,
    );
    // [patch:g1] Cut off the revoked device's live socket immediately.
    context.closeDeviceConnections(deviceId, 1008, "device token revoked");
    respond(true, { deviceId, role: entry.role, revokedAtMs: entry.revokedAtMs ?? Date.now() }, undefined);
  },
};
