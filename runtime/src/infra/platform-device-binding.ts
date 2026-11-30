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
 * Such a device is handed an operator device token too, for the HTTP routes it uses (uploads, signed file links,
 * Vault answers), and that token dies with its platform sign-in (contract v1.1): it is rotated, never revoked, when the
 * device's last operator connection closes, and for every such device when the gateway starts, so a device the
 * platform ended keeps no credential here once its last instance token has run out.
 */

import {
  bindPairedDeviceToPlatformDevice,
  listDevicePairing,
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
  // The binding is written once hello-ok has gone out, so the phone may already have registered for its new person.
  if (previous && previous.subject !== binding.subject) {
    await removePushRegistrationsOfOtherUsers({ deviceId, userId: binding.subject, baseDir });
  }
  return { ok: true, previous };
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

/** At start no connection is live, so no platform device's operator token may still work. Answers how many went. */
export async function retireAllPlatformDeviceTokens(baseDir?: string): Promise<number> {
  const { paired } = await listDevicePairing(baseDir);
  let retired = 0;
  for (const device of paired) {
    const operator = device.tokens?.operator;
    if (
      device.platformSignIn &&
      operator &&
      !operator.revokedAtMs &&
      (await retirePlatformDeviceToken(device.deviceId, baseDir))
    ) {
      retired += 1;
    }
  }
  return retired;
}
