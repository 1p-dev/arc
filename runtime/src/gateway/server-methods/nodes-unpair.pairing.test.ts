import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  approveDevicePairing,
  getPairedDevice,
  isDeviceRevoked,
  removePairedDevice,
  requestDevicePairing,
  verifyDeviceToken,
} from "../../infra/device-pairing.js";

/**
 * The state `node.unpair.self` leaves behind, against the real pairing store.
 *
 * The handler test proves the method calls the non-revoking removal; this one
 * proves what that removal MEANS on the next connection, which is the whole
 * reason for the parameter. A revoked device is refused with DEVICE_REVOKED and
 * has to mint a fresh identity; an unpaired one is simply not paired, and the
 * same computer pairs again after a normal sign-in.
 */

const DEVICE_ID = "sidekick-device-1";

async function pairNodeDevice(baseDir: string) {
  const request = await requestDevicePairing(
    { deviceId: DEVICE_ID, publicKey: "public-key-1", role: "node", scopes: [] },
    baseDir,
  );
  await approveDevicePairing(request.request.requestId, baseDir);
  const paired = await getPairedDevice(DEVICE_ID, baseDir);
  const token = paired?.tokens?.node?.token;
  expect(typeof token).toBe("string");
  return token ?? "";
}

function verifyNodeToken(baseDir: string, token: string) {
  return verifyDeviceToken({ deviceId: DEVICE_ID, token, role: "node", scopes: [], baseDir });
}

describe("a self-unpaired device", () => {
  it("is refused as not paired, not as revoked", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-unpair-self-"));
    const token = await pairNodeDevice(baseDir);

    // Control: the token works while the pairing stands, so the refusal below
    // is the removal and not the fixture.
    await expect(verifyNodeToken(baseDir, token)).resolves.toEqual({ ok: true });

    await expect(removePairedDevice(DEVICE_ID, baseDir, { revoke: false })).resolves.toEqual({
      deviceId: DEVICE_ID,
    });

    await expect(verifyNodeToken(baseDir, token)).resolves.toEqual({ ok: false, reason: "device-not-paired" });
    await expect(isDeviceRevoked(DEVICE_ID, baseDir)).resolves.toBe(false);
  });

  it("can pair again on the same device identity", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-unpair-self-"));
    await pairNodeDevice(baseDir);
    await removePairedDevice(DEVICE_ID, baseDir, { revoke: false });

    const token = await pairNodeDevice(baseDir);
    await expect(verifyNodeToken(baseDir, token)).resolves.toEqual({ ok: true });
  });

  it("is the opposite of the operator's remove, which revokes the identity", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-unpair-self-"));
    await pairNodeDevice(baseDir);

    await removePairedDevice(DEVICE_ID, baseDir);

    await expect(isDeviceRevoked(DEVICE_ID, baseDir)).resolves.toBe(true);
  });
});
