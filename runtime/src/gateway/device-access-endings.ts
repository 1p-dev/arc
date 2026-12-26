/**
 * Ends what a device may still do here once its person's sign-in ends on purpose: they signed out, their password
 * changed, or their account was removed.
 *
 * The auth service ends what signs a person in (sessions, renewal keys, sign-in codes, bootstrap tokens) and says so
 * (`onDeviceAccessEnded`). This is the gateway's half: the device's tokens are rotated, so the pairing stays and
 * signing in again pairs the same device, its apps end, and its connections close. A session that only ran out its
 * 24 hours does not come through here: the person's open pages stay as they are.
 */

import { getAppCredentialStore } from "../apps/app-credential.js";
import { resolveCanonicalGatewayDeviceIdentity } from "../infra/canonical-gateway-device.js";
import { rotateDeviceTokensWhere } from "../infra/device-pairing.js";
import { removePushRegistrationsForDevices } from "../infra/push-registrations.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DeviceAccessEndedEvent } from "./player-one-auth-service.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/** Read by the browser as "go to the login page" (`forceLoginNoCredential` in `ui/src/gateway/client.ts`). */
export const SIGN_IN_ENDED_CLOSE_REASON = "token expired: sign-in ended";

/** The page that signs out closes its own connection; its other tabs are closed this long after. */
export const SIGNED_OUT_CLOSE_DELAY_MS = 2_000;

type AccessEndings = {
  count: number;
  devices: Map<string, number>;
  users: Map<string, { at: number; keptDeviceId: string | null }>;
};

// Process-wide, because the handshake and the auth routes may be loaded through different module graphs.
const endings = resolveGlobalSingleton<AccessEndings>(Symbol.for("player-one.gateway.deviceAccessEndings"), () => ({
  count: 0,
  devices: new Map(),
  users: new Map(),
}));

/** Taken before a connect's credential is checked, for `deviceAccessEndedSince` once its handshake is done. */
export function deviceAccessMark(): number {
  return endings.count;
}

/**
 * Whether this device's access, or its person's, ended while its handshake ran. Closing connections reaches only the
 * registered ones, so a connect asks this in the same breath as it registers.
 */
export function deviceAccessEndedSince(mark: number, who: { deviceId: string; userId?: string }): boolean {
  if ((endings.devices.get(who.deviceId) ?? 0) > mark) {
    return true;
  }
  const user = who.userId ? endings.users.get(who.userId) : undefined;
  return user !== undefined && user.at > mark && user.keptDeviceId !== who.deviceId;
}

export async function endDeviceAccess(
  event: DeviceAccessEndedEvent,
  gateway: {
    clients: Iterable<GatewayWsClient>;
    log: { info: (msg: string) => void; warn: (msg: string) => void };
    baseDir?: string;
  },
): Promise<void> {
  const signedOut = event.reason === "signed_out";
  const named = new Set(event.deviceIds);
  const ended = new Set<string>();
  let unnamed = 0;
  // The gateway's own identity is nobody's sign-in, whatever device id a login request named.
  const ownDeviceId = gatewayDeviceId();
  const mayEnd = (deviceId: string) => deviceId !== event.keptDeviceId && deviceId !== ownDeviceId;
  let failure: unknown;
  try {
    const rotated = await rotateDeviceTokensWhere({
      // A record says who signed in on it last; a device named by a session or a renewal key answers for one that
      // does not say yet.
      matches: (device) => {
        if (!mayEnd(device.deviceId)) {
          return false;
        }
        if (device.signedInUserId === undefined) {
          unnamed += named.has(device.deviceId) ? 0 : 1;
          return named.has(device.deviceId);
        }
        return device.signedInUserId === event.userId && (!signedOut || named.has(device.deviceId));
      },
      // A phone holds one record for two roles, and signing out of a page ends the page's.
      ...(signedOut ? { roles: ["operator"] } : {}),
      baseDir: gateway.baseDir,
    });
    for (const deviceId of rotated) {
      ended.add(deviceId);
    }
  } catch (error) {
    // The connections still close below; the caller hears that the tokens stand.
    failure = error;
    for (const deviceId of named) {
      if (mayEnd(deviceId)) {
        ended.add(deviceId);
      }
    }
  }

  // Nothing is awaited from here to the closing, so no connect can register between the two.
  endings.count += 1;
  for (const deviceId of ended) {
    endings.devices.set(deviceId, endings.count);
    getAppCredentialStore().revokeForDevice(deviceId);
  }
  if (!signedOut) {
    endings.users.set(event.userId, { at: endings.count, keptDeviceId: event.keptDeviceId });
  }
  const open = [...gateway.clients].filter(
    (client) => ended.has(client.connect.device?.id ?? "") && !(signedOut && client.connect.role === "node"),
  );
  if (signedOut) {
    setTimeout(() => closeAll(open), SIGNED_OUT_CLOSE_DELAY_MS).unref();
  } else {
    closeAll(open);
  }
  gateway.log.info(
    `gateway: sign-in ended for user ${event.userId} (${event.reason}), devices signed out: ${ended.size}` +
      (!signedOut && unnamed > 0 ? `; ${unnamed} paired devices name no person, see the Devices page` : ""),
  );
  if (!signedOut) {
    await removePushRegistrationsForDevices(ended, gateway.baseDir);
  }
  if (failure !== undefined) {
    throw failure;
  }
}

function gatewayDeviceId(): string | null {
  try {
    return resolveCanonicalGatewayDeviceIdentity().deviceId;
  } catch {
    return null;
  }
}

function closeAll(clients: readonly GatewayWsClient[]): void {
  for (const client of clients) {
    try {
      client.socket.close(1008, SIGN_IN_ENDED_CLOSE_REASON);
    } catch {
      /* already gone */
    }
  }
}
