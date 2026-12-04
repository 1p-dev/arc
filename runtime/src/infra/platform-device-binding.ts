/**
 * Binding Arc's record of a device to the device the platform signed in (contract v1, section 3).
 *
 * Arc's record stays keyed by its own device id, the digest of the key the connect frame is signed with, because the
 * connection table, the signature and every removal path rest on it. What the platform names is `device_id`, and this
 * keeps the two one to one: the record a platform device first connects under carries `platformSignIn`, and that
 * record keeps the platform device. Another key presenting the same `device_id` is refused, never put in its place: an
 * instance token is a bearer token bound to no key (DPoP is not done), so a token copied off a phone must not let a
 * fresh key take over the phone's record, its push registrations and its node. The phone itself keeps its key for an
 * instance it signs in to this way again, so a new key with a known `device_id` is not the phone's ordinary path. The
 * way out for a phone that did lose its key is the owner's Forget on the Devices page, or the person signing out of
 * Player One and in again, which the auth server makes a new device with a new `device_id`.
 *
 * A record that changes person takes its push registrations away with the old person, since they were bound to that
 * person's chats.
 *
 * Such a device is handed a device token too in each role it connects in (the operator's for the HTTP routes it uses:
 * uploads, signed file links, Vault answers), and those tokens die with its platform sign-in (contract v1.1): each is
 * rotated, never revoked, when the device's last connection in its role closes, and every one of every such device
 * when the gateway starts, so a device the platform ended keeps no credential here once its last instance token has
 * run out, whether or not the gateway still takes instance tokens.
 */

import {
  bindPairedDeviceToPlatformDevice,
  listDevicePairing,
  restorePlatformSignInBinding,
  rotateDeviceToken,
  type PlatformSignInBinding,
} from "./device-pairing.js";
import { removePushRegistrationsOfOtherUsers } from "./push-registrations.js";

export type PlatformDeviceBindingResult =
  /** `previous` is the binding the record had before, or null the first time it signed in through the platform. */
  | { ok: true; previous: PlatformSignInBinding | null }
  /** Another record (`heldBy`) already holds this platform device, or the record is gone; nothing was written. */
  | { ok: false; reason: "bound-elsewhere"; heldBy: string }
  | { ok: false; reason: "missing" };

export async function bindPairedDeviceToPlatform(params: {
  deviceId: string;
  binding: PlatformSignInBinding;
  baseDir?: string;
}): Promise<PlatformDeviceBindingResult> {
  const { deviceId, binding, baseDir } = params;
  const outcome = await bindPairedDeviceToPlatformDevice(deviceId, binding, baseDir);
  if (outcome.kind === "bound-elsewhere") {
    return { ok: false, reason: "bound-elsewhere", heldBy: outcome.deviceId };
  }
  if (outcome.kind === "missing") {
    return { ok: false, reason: "missing" };
  }
  const previous = outcome.previous;
  // Only the old person's registrations go: one the phone made for its new person on an earlier connect stays.
  if (previous && previous.subject !== binding.subject) {
    await removePushRegistrationsOfOtherUsers({ deviceId, userId: binding.subject, baseDir });
  }
  return { ok: true, previous };
}

/** Undo a binding whose connect did not go through (`restorePlatformSignInBinding`). */
export async function undoPlatformDeviceBinding(params: {
  deviceId: string;
  binding: PlatformSignInBinding;
  previous: PlatformSignInBinding | null;
  baseDir?: string;
}): Promise<boolean> {
  return await restorePlatformSignInBinding(params.deviceId, params.binding, params.previous, params.baseDir);
}

/**
 * Rotate a platform device's token for a role, so the copy its phone holds stops working without the device being
 * denylisted: its next instance token pairs it again and hands it a fresh one. False when there was nothing to rotate.
 */
export async function retirePlatformDeviceToken(
  deviceId: string,
  baseDir?: string,
  role: string = "operator",
): Promise<boolean> {
  return (await rotateDeviceToken({ deviceId, role, baseDir })).ok;
}

/**
 * At start no connection is live, so no platform device's token may still work, in any role: the operator token for
 * the HTTP routes and the node token alike. Answers how many devices had one to go.
 */
export async function retireAllPlatformDeviceTokens(baseDir?: string): Promise<number> {
  const { paired } = await listDevicePairing(baseDir);
  let retired = 0;
  for (const device of paired) {
    if (!device.platformSignIn) {
      continue;
    }
    let any = false;
    for (const [role, token] of Object.entries(device.tokens ?? {})) {
      if (token && !token.revokedAtMs && (await retirePlatformDeviceToken(device.deviceId, baseDir, role))) {
        any = true;
      }
    }
    if (any) {
      retired += 1;
    }
  }
  return retired;
}
