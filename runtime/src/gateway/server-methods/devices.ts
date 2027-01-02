import { loadConfig } from "../../config/config.js";
import { resolveStateDir } from "../../config/paths.js";
import {
  resolveCanonicalGatewayDeviceIdentity,
  PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
} from "../../infra/canonical-gateway-device.js";
import {
  listSessionExecOverrides,
  listStoredThreadBindings,
  unbindStoredThreadBinding,
  type StoredThreadBindingChannel,
} from "../../infra/channel-state-review.js";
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
import {
  normalizeDeviceSignInMethod,
  resolveManualApprovalSignInMethod,
  type DeviceSignInMethod,
} from "../../infra/device-sign-in-method.js";
import { disarmPhoneControlState, readPhoneControlPublicStatus } from "../../infra/phone-control-state.js";
import { peekProcessPushService } from "../../push/process.js";
import type { DevicePushStatus } from "../../push/service.js";
import { normalizeDeviceAuthScopes } from "../../shared/device-auth.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import { resolveMissingRequestedScope } from "../../shared/operator-scope-compat.js";
import { connectionUser } from "../connection-user.js";
import { recordDeviceAccessEnded } from "../device-access-endings.js";
import { revokeAuthSessionForRemovedDevice, revokeCompanionKeysForRemovedDevice } from "../device-companion-keys.js";
import { isDirectOperatorChatConnection } from "../operator-chat-connection.js";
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
 * Both are read at request time rather than persisted, because both are about
 * the moment somebody looked: whether the computer is here now, and whether it
 * has been away long enough to be worth forgetting.
 */
type PairedDeviceLiveFlags = {
  connected: boolean;
  stale: boolean;
  pushStatus?: DevicePushStatus;
};

function redactPairedDevice(
  device: { deviceId: string; tokens?: Record<string, DeviceAuthToken> } & Record<string, unknown>,
  reservedDeviceId: string,
  live?: PairedDeviceLiveFlags,
) {
  const { tokens, approvedScopes: _approvedScopes, signedInUserId: _signedInUserId, ...rest } = device;
  const reserved = isReservedGatewayDevice(device.deviceId, reservedDeviceId);
  if (reserved) {
    const {
      displayName: _displayName,
      label: _label,
      platform: _platform,
      deviceFamily: _deviceFamily,
      hardware: _hardware,
      machineId: _machineId,
      clientVersion: _clientVersion,
      surface: _surface,
      signInMethod: _signInMethod,
      ...stableRest
    } = rest;
    return {
      ...stableRest,
      displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
      tokens: summarizeDeviceTokens(tokens), // secret-scan-ok -- summaries omit token values
      reserved: true,
      ...(live ? { connected: live.connected, stale: false } : {}),
    };
  }
  return {
    ...rest,
    signInMethod: normalizeDeviceSignInMethod(rest.signInMethod) ?? "unknown",
    tokens: summarizeDeviceTokens(tokens),
    reserved: false,
    ...live,
  };
}

/**
 * The shown name of every paired device, by device id.
 *
 * Built once per listing so a pending request can name the computers it shares
 * a machine with without walking the paired list again.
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
    const now = Date.now();
    let pushStatuses: ReadonlyMap<string, DevicePushStatus> = new Map();
    const pushService = peekProcessPushService();
    if (pushService?.devicePushStatus) {
      try {
        pushStatuses = await pushService.devicePushStatus();
      } catch {
        // Push status is advisory; never fail device listing if push state cannot be read.
      }
    }
    const phoneControl = await readPhoneControlPublicStatus(resolveStateDir(), now).catch(() => undefined);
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
          const pushStatus = pushStatuses.get(device.deviceId);
          return redactPairedDevice(device, reservedDeviceId, {
            connected,
            stale: isPairedDeviceStale({ device, connected, now }),
            ...(pushStatus ? { pushStatus } : {}),
          });
        }),
        ...(phoneControl ? { phoneControl } : {}),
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
    const reservedDeviceId = resolveReservedGatewayDeviceId();
    const callerDeviceId = client?.connect?.device?.id?.trim();
    let signInMethod: DeviceSignInMethod = "manual";
    let signedInUserId: string | undefined;
    if (callerDeviceId && !isReservedGatewayDevice(callerDeviceId, reservedDeviceId)) {
      const approver = await getPairedDevice(callerDeviceId);
      signInMethod = resolveManualApprovalSignInMethod(approver?.signInMethod);
      const connUser = connectionUser(client);
      signedInUserId = approver?.signedInUserId ?? (connUser && connUser.role !== "software" ? connUser.id : undefined);
    }
    // A device connected right now is a second computer, not a reinstall's dead
    // key, so the row it holds is kept whoever says yes (Sidekick plan, decided
    // 2026-11-12). The operator's approval still revokes what it does retire.
    const approved = await approveDevicePairing(requestId, {
      callerScopes,
      replace,
      connectedDeviceIds: context.listConnectedDeviceIds(),
      signInMethod,
      ...(signedInUserId ? { signedInUserId } : {}),
    });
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
      recordDeviceAccessEnded(replacedDeviceId);
      context.closeDeviceConnections(replacedDeviceId, 1008, "device replaced");
      const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(replacedDeviceId);
      await revokeAuthSessionForRemovedDevice(replacedDeviceId);
      context.logGateway.info(
        `device pairing replaced device=${replacedDeviceId} by=${approved.device.deviceId} ` +
          `revoked=yes companionKeys=${companionKeysRemoved}`,
      );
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
  "device.pair.remove": async ({ params, respond, context, client }) => {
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
    // A phone signed in to the platform that removes itself is signing out of this instance: its record is forgotten,
    // never revoked, so it comes back with its next instance token (contract v1.1). Revoking would denylist its
    // platform device here for good, which is the operator's call on the Devices page, not the phone's.
    const signsItselfOut = client?.internal?.platformToken !== undefined && client.connect.device?.id === deviceId;
    const revokes = revoke !== false && !signsItselfOut;
    const removed = await removePairedDevice(deviceId, undefined, { revoke: revokes });
    if (!removed) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown deviceId"));
      return;
    }
    recordDeviceAccessEnded(removed.deviceId);
    // [patch:g1] Cut off the revoked device's live socket immediately, so it
    // cannot keep using an already-open connection until it reconnects.
    // A non-revoking removal is a clean-up rather than an eviction, so it gets
    // the normal close code the companion reads as "forgotten, do not retry".
    context.closeDeviceConnections(
      removed.deviceId,
      revokes ? 1008 : 1000,
      revokes ? "device removed" : "device unpaired",
    );
    const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(removed.deviceId);
    await revokeAuthSessionForRemovedDevice(removed.deviceId);
    context.logGateway.info(
      `device pairing removed device=${removed.deviceId} revoked=${revokes ? "yes" : "no"} ` +
        `companionKeys=${companionKeysRemoved}`,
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
    recordDeviceAccessEnded(removed.deviceId);
    // 1000, not 1008: forgetting is a clean-up, and the companion reads the
    // normal close as "forgotten, do not retry" rather than as an eviction.
    context.closeDeviceConnections(removed.deviceId, 1000, "device unpaired");
    const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(removed.deviceId);
    await revokeAuthSessionForRemovedDevice(removed.deviceId);
    context.logGateway.info(
      `device pairing forgotten device=${removed.deviceId} revoked=no companionKeys=${companionKeysRemoved}`,
    );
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
      recordDeviceAccessEnded(deviceId);
      context.closeDeviceConnections(deviceId, 1000, "device unpaired");
      const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(deviceId);
      await revokeAuthSessionForRemovedDevice(deviceId);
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
   * shown and is the name `node` resolves, so a name another paired device
   * already shows is refused: two devices showing one name would leave one of
   * them unreachable by it. A cleared label may come back numbered, and the
   * answer carries the name the device now has.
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
    if (renamed.status === "name-taken") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `Another device is already called "${renamed.takenBy}". Choose a name of its own.`,
        ),
      );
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
    recordDeviceAccessEnded(deviceId);
    // [patch:g1] Cut off the revoked device's live socket immediately.
    context.closeDeviceConnections(deviceId, 1008, "device token revoked");
    const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(deviceId);
    await revokeAuthSessionForRemovedDevice(deviceId);
    context.logGateway.info(
      `device token revoked device=${deviceId} role=${entry.role} companionKeys=${companionKeysRemoved}`,
    );
    respond(true, { deviceId, role: entry.role, revokedAtMs: entry.revokedAtMs ?? Date.now() }, undefined);
  },
  "device.phoneControl.lock": async ({ respond, client }) => {
    const scopes = client?.connect?.scopes ?? [];
    if (!isDirectOperatorChatConnection(client) || !scopes.includes("operator.admin")) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an operator admin connection can lock phone controls."),
      );
      return;
    }
    const res = await disarmPhoneControlState(resolveStateDir());
    respond(true, { ok: true, ...res }, undefined);
  },
  "sessions.bindings.list": async ({ respond, client }) => {
    const scopes = client?.connect?.scopes ?? [];
    if (!isDirectOperatorChatConnection(client) || !scopes.includes("operator.admin")) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an operator admin connection can inspect channel bindings."),
      );
      return;
    }
    const bindings = listStoredThreadBindings({
      stateDir: resolveStateDir(),
      cfg: loadConfig(),
    });
    respond(true, { bindings }, undefined);
  },
  "sessions.bindings.unbind": async ({ params, respond, client }) => {
    const scopes = client?.connect?.scopes ?? [];
    if (!isDirectOperatorChatConnection(client) || !scopes.includes("operator.admin")) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an operator admin connection can unbind channel bindings."),
      );
      return;
    }
    const input = (params && typeof params === "object" ? params : {}) as {
      channel?: unknown;
      accountId?: unknown;
      conversationId?: unknown;
    };
    const channel = typeof input.channel === "string" ? input.channel.trim().toLowerCase() : "";
    const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
    const accountId =
      typeof input.accountId === "string" && input.accountId.trim() ? input.accountId.trim() : undefined;
    if ((channel !== "telegram" && channel !== "discord" && channel !== "matrix") || !conversationId) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "channel (telegram|discord|matrix) and conversationId are required."),
      );
      return;
    }
    const res = await unbindStoredThreadBinding({
      stateDir: resolveStateDir(),
      channel: channel as StoredThreadBindingChannel,
      accountId,
      conversationId,
    });
    respond(true, { ok: true, ...res }, undefined);
  },
  "sessions.execOverrides.list": async ({ respond, client }) => {
    const scopes = client?.connect?.scopes ?? [];
    if (!isDirectOperatorChatConnection(client) || !scopes.includes("operator.admin")) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an operator admin connection can inspect session exec overrides."),
      );
      return;
    }
    const overrides = listSessionExecOverrides({ stateDir: resolveStateDir() });
    respond(true, { overrides }, undefined);
  },
};
