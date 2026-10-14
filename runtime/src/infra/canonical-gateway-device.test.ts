import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
  ensureCanonicalGatewayDevicePairing,
  resolveCanonicalGatewayDeviceIdentity,
} from "./canonical-gateway-device.js";
import { storeDeviceAuthToken } from "./device-auth-store.js";
import { publicKeyRawBase64UrlFromPem } from "./device-identity.js";
import {
  getPairedDevice,
  isDeviceRevoked,
  listDevicePairing,
  reconcileReservedDevicePairing,
  removePairedDevice,
  requestDevicePairing,
  updatePairedDeviceMetadata,
  verifyDeviceToken,
} from "./device-pairing.js";

async function createStateDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "player-one-canonical-gateway-device-"));
}

describe("canonical gateway device pairing", () => {
  test("creates the existing reserved identity on fresh state and is idempotent", async () => {
    const stateDir = await createStateDir();
    const first = await ensureCanonicalGatewayDevicePairing({ stateDir, env: {} });
    const identity = resolveCanonicalGatewayDeviceIdentity(stateDir);
    const paired = await getPairedDevice(identity.deviceId, stateDir);

    expect(first).toMatchObject({ created: true, changed: true });
    expect(paired).toMatchObject({
      deviceId: identity.deviceId,
      displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
      clientId: "gateway-client",
      clientMode: "backend",
      role: "operator",
    });
    expect(paired?.platform).toBeUndefined();
    expect(paired?.deviceFamily).toBeUndefined();
    expect(paired?.scopes).toEqual(
      expect.arrayContaining(["operator.admin", "operator.approvals", "operator.pairing"]),
    );
    expect(paired?.tokens?.operator?.token).toEqual(expect.any(String));

    const second = await ensureCanonicalGatewayDevicePairing({ stateDir, env: {} });
    expect(second).toMatchObject({ created: false, changed: false });
    expect(second.device.tokens?.operator?.token).toBe(paired?.tokens?.operator?.token);
  });

  test("restores the same deleted identity, cached token, revocation and pending state", async () => {
    const stateDir = await createStateDir();
    await ensureCanonicalGatewayDevicePairing({ stateDir, env: {} });
    const identity = resolveCanonicalGatewayDeviceIdentity(stateDir);
    const before = await getPairedDevice(identity.deviceId, stateDir);
    const token = before?.tokens?.operator?.token; // secret-scan-ok -- generated test token
    expect(token).toEqual(expect.any(String));
    if (!token) {
      throw new Error("expected canonical operator token");
    }
    storeDeviceAuthToken({
      deviceId: identity.deviceId,
      role: "operator",
      token,
      scopes: before?.tokens?.operator?.scopes,
      env: { PLAYER_ONE_STATE_DIR: stateDir },
    });
    await removePairedDevice(identity.deviceId, stateDir);
    await requestDevicePairing(
      {
        deviceId: identity.deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
        displayName: "node",
        platform: "linux",
        role: "operator",
        scopes: ["operator.admin"],
      },
      stateDir,
    );

    const repaired = await ensureCanonicalGatewayDevicePairing({ stateDir, env: {} });
    expect(repaired).toMatchObject({
      created: true,
      changed: true,
      revocationCleared: true,
      pendingRequestsCleared: 1,
    });
    expect(repaired.device.deviceId).toBe(identity.deviceId);
    expect(repaired.device.tokens?.operator?.token).toBe(token);
    await expect(isDeviceRevoked(identity.deviceId, stateDir)).resolves.toBe(false);
    await expect(listDevicePairing(stateDir)).resolves.toMatchObject({ pending: [] });
    await expect(
      verifyDeviceToken({
        deviceId: identity.deviceId,
        token,
        role: "operator",
        scopes: ["operator.approvals"],
        baseDir: stateDir,
      }),
    ).resolves.toEqual({ ok: true });
  });

  test("repairs pinned caller metadata once under parallel boot reconciliation", async () => {
    const stateDir = await createStateDir();
    await ensureCanonicalGatewayDevicePairing({ stateDir, env: {} });
    const identity = resolveCanonicalGatewayDeviceIdentity(stateDir);
    await updatePairedDeviceMetadata(
      identity.deviceId,
      { displayName: "node", platform: "node", deviceFamily: "linux" },
      stateDir,
    );

    const results = await Promise.all(
      Array.from({ length: 4 }, () => ensureCanonicalGatewayDevicePairing({ stateDir, env: {} })),
    );
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    const list = await listDevicePairing(stateDir);
    expect(list.paired.filter((device) => device.deviceId === identity.deviceId)).toHaveLength(1);
    expect(list.paired[0]).toMatchObject({
      displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
    });
    expect(list.paired[0]?.platform).toBeUndefined();
    expect(list.paired[0]?.deviceFamily).toBeUndefined();
  });

  test("refuses to reserve a device ID that does not match the public key", async () => {
    const stateDir = await createStateDir();
    const identity = resolveCanonicalGatewayDeviceIdentity(stateDir);
    await expect(
      reconcileReservedDevicePairing({
        deviceId: "not-the-key-fingerprint",
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
        displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
        clientId: "gateway-client",
        clientMode: "backend",
        role: "operator",
        scopes: ["operator.admin"],
        baseDir: stateDir,
      }),
    ).rejects.toThrow("does not match its public key");
  });
});
