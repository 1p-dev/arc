/**
 * Binding Arc's record of a device to the device the platform signed in (contract v1, section 3).
 *
 * Arc's record stays keyed by its own device id, the digest of the key the connect frame is signed with, because the
 * connection table, the signature and every removal path rest on it. What the platform names is `device_id`, and this
 * keeps the two one to one: the record a platform device connects under carries `platformSignIn`, and any other record
 * bound to the same platform device (the same phone under an older key) is forgotten, with its notification tokens,
 * so that device has one record, one set of push registrations and one node. A record that changes person takes its
 * push registrations away with the old person, since they were bound to that person's chats.
 *
 * Such a device is handed an operator device token too, for the HTTP routes it uses (uploads, signed file links,
 * Vault answers), and that token dies with its platform sign-in (contract v1.1): it is rotated, never revoked, when the
 * device's last operator connection closes, and for every such device when the gateway starts, so a device the
 * platform ended keeps no credential here once its last instance token has run out.
 */

import {
  getPairedDevice,
  listDevicePairing,
  removePairedDevice,
  rotateDeviceToken,
  updatePairedDeviceMetadata,
  type PlatformSignInBinding,
} from "./device-pairing.js";
import { removePushRegistrationsOfOtherUsers } from "./push-registrations.js";

export type PlatformDeviceBindingResult = {
  /** Arc device ids forgotten because they were bound to the same platform device; their sockets are the caller's. */
  replaced: string[];
  /** The binding the record had before, or null the first time it signed in through the platform. */
  previous: PlatformSignInBinding | null;
};

export async function bindPairedDeviceToPlatform(params: {
  deviceId: string;
  binding: PlatformSignInBinding;
  baseDir?: string;
}): Promise<PlatformDeviceBindingResult> {
  const { deviceId, binding, baseDir } = params;
  const { paired } = await listDevicePairing(baseDir);
  const replaced: string[] = [];
  for (const other of paired) {
    if (other.deviceId !== deviceId && other.platformSignIn?.deviceId === binding.deviceId) {
      // Forgotten, not revoked: the platform device is the one connecting now, under its new key.
      if (await removePairedDevice(other.deviceId, baseDir, { revoke: false })) {
        replaced.push(other.deviceId);
      }
    }
  }
  const current = await getPairedDevice(deviceId, baseDir);
  const previous = current?.platformSignIn ?? null;
  if (current && (previous?.deviceId !== binding.deviceId || previous?.subject !== binding.subject)) {
    await updatePairedDeviceMetadata(deviceId, { platformSignIn: { ...binding } }, baseDir);
    // The binding is written once hello-ok has gone out, so the phone may already have registered for its new person.
    if (previous && previous.subject !== binding.subject) {
      await removePushRegistrationsOfOtherUsers({ deviceId, userId: binding.subject, baseDir });
    }
  }
  return { replaced, previous };
}

/**
 * Rotate a platform device's operator token, so the copy its phone holds stops working without the device being
 * denylisted: its next instance token pairs it again and hands it a fresh one. False when there was nothing to rotate.
 */
export async function retirePlatformDeviceToken(deviceId: string, baseDir?: string): Promise<boolean> {
  return (await rotateDeviceToken({ deviceId, role: "operator", baseDir })).ok;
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
