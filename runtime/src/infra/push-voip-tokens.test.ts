import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { approveDevicePairing, removePairedDevice, requestDevicePairing } from "./device-pairing.js";
import { listPushRegistrations, registerPushToken, removePushRegistrationsOfOtherUsers } from "./push-registrations.js";
import {
  listVoipTokens,
  pruneVoipToken,
  registerVoipToken,
  resolvePushVoipTokensPath,
  setVoipPreviewForDevice,
  unregisterVoipToken,
} from "./push-voip-tokens.js";

const VOIP_A = "c".repeat(64);
const VOIP_B = "d".repeat(64);
const APP = "playerone.sidekick" as const;

let baseDir = "";

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "player-one-push-voip-"));
});

async function voip(deviceId: string, token: string, now = 1_000) {
  return await registerVoipToken({ deviceId, userId: "sam", token, kind: "apns", appId: APP, now, baseDir });
}

describe("VoIP tokens", () => {
  it("one per device and app: a new token replaces the old, the first time is kept", async () => {
    await voip("phone-1", VOIP_A, 1_000);
    const next = await voip("phone-1", VOIP_B, 2_000);
    expect(next).toMatchObject({ token: VOIP_B, createdAtMs: 1_000, updatedAtMs: 2_000 });
    expect((await listVoipTokens(baseDir)).map((row) => row.token)).toEqual([VOIP_B]);
    // Owner only, as every secret beside the pairing records.
    expect((await stat(resolvePushVoipTokensPath(baseDir))).mode & 0o777).toBe(0o600);
  });

  it("a token belongs to one device: a reinstalled phone takes it over", async () => {
    await voip("old-identity", VOIP_A);
    await voip("new-identity", VOIP_A);
    expect((await listVoipTokens(baseDir)).map((row) => row.deviceId)).toEqual(["new-identity"]);
  });

  it("is kept apart from the phones' own tokens", async () => {
    await registerPushToken({
      deviceId: "phone-1",
      userId: "sam",
      token: "a".repeat(64),
      kind: "apns",
      appId: APP,
      baseDir,
    });
    await voip("phone-1", VOIP_A);
    expect((await listPushRegistrations(baseDir)).map((row) => row.token)).toEqual(["a".repeat(64)]);
    expect((await listVoipTokens(baseDir)).map((row) => row.token)).toEqual([VOIP_A]);
  });

  it("is taken back only by its own device, and pruned when Apple calls it gone", async () => {
    await voip("phone-1", VOIP_A);
    await voip("phone-2", VOIP_B);
    expect(await unregisterVoipToken({ deviceId: "phone-2", token: VOIP_A, baseDir })).toBe(false);
    expect(await unregisterVoipToken({ deviceId: "phone-1", token: VOIP_A, baseDir })).toBe(true);
    expect(await pruneVoipToken({ token: VOIP_B, baseDir })).toBe(true);
    expect(await listVoipTokens(baseDir)).toEqual([]);
  });

  it("goes with its pairing", async () => {
    for (const deviceId of ["phone-1", "phone-2"]) {
      const request = await requestDevicePairing(
        { deviceId, publicKey: `public-key-${deviceId}`, role: "operator", scopes: ["operator.write"] },
        baseDir,
      );
      await approveDevicePairing(request.request.requestId, baseDir);
    }
    await voip("phone-1", VOIP_A);
    await voip("phone-2", VOIP_B);
    await removePairedDevice("phone-1", baseDir);
    expect((await listVoipTokens(baseDir)).map((row) => row.deviceId)).toEqual(["phone-2"]);
  });

  it("drops another user's VoIP token when the device's signed-in user changes", async () => {
    await voip("phone-1", VOIP_A);
    await voip("phone-2", VOIP_B);
    await removePushRegistrationsOfOtherUsers({ deviceId: "phone-1", userId: "alex", baseDir });
    expect((await listVoipTokens(baseDir)).map((row) => row.deviceId)).toEqual(["phone-2"]);
  });
});

describe("the preview choice", () => {
  it("is set on the device's VoIP token for that app only, writing only when it changed", async () => {
    await registerVoipToken({
      deviceId: "phone-1",
      userId: "sam",
      token: VOIP_A,
      kind: "apns",
      appId: APP,
      preview: true,
      baseDir,
    }); // secret-scan-ok: a made-up value for the test
    await voip("phone-2", VOIP_B);
    expect(await setVoipPreviewForDevice({ deviceId: "phone-1", appId: APP, preview: false, baseDir })).toBe(true);
    expect(await setVoipPreviewForDevice({ deviceId: "phone-1", appId: APP, preview: false, baseDir })).toBe(false);
    const rows = await listVoipTokens(baseDir);
    expect(rows.find((row) => row.deviceId === "phone-1")?.preview).toBe(false);
    expect(rows.find((row) => row.deviceId === "phone-2")?.preview).toBe(false);
    expect(await setVoipPreviewForDevice({ deviceId: "no-such-phone", appId: APP, preview: true, baseDir })).toBe(
      false,
    );
  });
});
