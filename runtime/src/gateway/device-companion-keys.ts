import { logInfo } from "../logger.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";

/**
 * Drop the renewal authority a device holds, and say how many keys went.
 *
 * A companion that signed in through the browser keeps a persisted renewal key
 * (`infra/companion-keys.ts`) so its chat windows can mint a bootstrap token
 * long after the ten-minute one from sign-in expired. Every path that takes a
 * device away has to take that key with it, or a removed computer keeps the
 * authority to hand itself a fresh connection: the manual removals on the
 * Devices page, a device unpairing itself (`node.unpair.self`), and both
 * approvals that retire a reinstall's old row (`device.pair.approve` and the
 * automatic one in the connect handler). The peek never constructs an auth
 * service: when this process has not started one there is no store to clear
 * either.
 */
export async function revokeCompanionKeysForRemovedDevice(deviceId: string): Promise<number> {
  return (await peekProcessPlayerOneAuthService()?.revokeCompanionKeysForDevice(deviceId)) ?? 0;
}

/**
 * End any server-side auth session bound to a removed or revoked device, and
 * wait for that removal to reach disk.
 *
 * Without this, a device revoked through `device.pair.remove`,
 * `device.token.revoke`, or a replacement approval keeps a live auth session
 * that could still call `/api/auth/refresh`. The peek never constructs an auth
 * service when this process has not started one.
 */
export async function revokeAuthSessionForRemovedDevice(deviceId: string): Promise<boolean> {
  const service = peekProcessPlayerOneAuthService();
  if (!service) {
    return false;
  }
  const revoked = service.revokeDevice(deviceId);
  if (revoked) {
    await service.whenSessionsPersisted();
    logInfo(`player-one-auth: session ended for removed device ${deviceId}`);
  }
  return revoked;
}
