import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { approveDevicePairing, removePairedDevice, requestDevicePairing } from "./device-pairing.js";
import { registerLiveActivityToken } from "./push-live-activities.js";
import {
  listPushRegistrations,
  registerPushToken,
  registerVoipTokenWithRefKey,
  removePushRegistrationsOfOtherUsers,
  unregisterPushToken,
} from "./push-registrations.js";
import {
  listVoipTokens,
  peekCallKeyCount,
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

describe("the key of a phone rung for calls", () => {
  const OWN = "a".repeat(64);
  const KEY = /^[A-Za-z0-9_-]{43}$/;
  const withKey = async (deviceId: string, token = VOIP_A) =>
    await registerVoipTokenWithRefKey({
      deviceId,
      userId: "sam",
      token,
      kind: "apns",
      appId: APP,
      now: 1_000,
      baseDir,
    });
  const own = async (deviceId: string, token = OWN) =>
    await registerPushToken({ deviceId, userId: "sam", token, kind: "apns", appId: APP, baseDir });

  it("a registration that asks for a key gets one, and one that does not has none, also when it had one", async () => {
    const asked = await withKey("phone-1");
    expect(asked.refKey).toMatch(KEY);
    expect((await listVoipTokens(baseDir))[0]?.refKey).toBe(asked.refKey);
    expect(peekCallKeyCount(baseDir)).toBe(1);
    const plain = await voip("phone-1", VOIP_A, 2_000);
    expect(plain.refKey).toBeUndefined();
    expect((await listVoipTokens(baseDir))[0]?.refKey).toBeUndefined();
    expect(peekCallKeyCount(baseDir)).toBe(0);
  });

  it("shares the phone's own registration's key, whichever came first", async () => {
    const first = await own("phone-1");
    expect((await withKey("phone-1")).refKey).toBe(first.refKey);
    const callFirst = await withKey("phone-2", VOIP_B);
    expect((await own("phone-2", "b".repeat(64))).refKey).toBe(callFirst.refKey);
  });

  it("keeps the key when the phone's own registration goes and comes back", async () => {
    const called = await withKey("phone-1");
    const ordinary = await own("phone-1");
    expect(ordinary.refKey).toBe(called.refKey);
    expect(await unregisterPushToken({ deviceId: "phone-1", token: OWN, baseDir })).toBe(true);
    expect((await own("phone-1")).refKey).toBe(called.refKey);
    // A call registration again, with the ordinary one gone, keeps it too.
    await unregisterPushToken({ deviceId: "phone-1", token: OWN, baseDir });
    expect((await withKey("phone-1", VOIP_B)).refKey).toBe(called.refKey);
  });

  it("is one key with a Live Activity, whichever came first", async () => {
    const activity = { userId: "sam", kind: "apns", appId: APP, baseDir } as const;
    const early = await registerLiveActivityToken({ ...activity, deviceId: "phone-1", token: "e".repeat(64) });
    expect((await withKey("phone-1")).refKey).toBe(early.refKey);
    const called = await withKey("phone-2", VOIP_B);
    const late = await registerLiveActivityToken({ ...activity, deviceId: "phone-2", token: "f".repeat(64) });
    expect(late.refKey).toBe(called.refKey);
  });

  it.each([
    ["the call registration first", true],
    ["the phone's own registration first", false],
  ])("both at the same moment, %s, end with one key", async (_name, callFirst) => {
    const call = async () => await withKey("phone-1");
    const ordinary = async () => await own("phone-1");
    const [one, two] = await Promise.all(callFirst ? [call(), ordinary()] : [ordinary(), call()]);
    expect(one.refKey).toMatch(KEY);
    expect(one.refKey).toBe(two.refKey);
    expect((await listPushRegistrations(baseDir))[0]?.refKey).toBe(one.refKey);
    expect((await listVoipTokens(baseDir))[0]?.refKey).toBe(one.refKey);
  });

  it("an Android registration does not take the call key", async () => {
    const called = await withKey("phone-1");
    const android = await registerPushToken({
      deviceId: "phone-1",
      userId: "sam",
      token: `cXyZ:APA91b${"Q".repeat(120)}`, // secret-scan-ok: a made-up value for the test
      kind: "fcm",
      appId: APP,
      baseDir,
    });
    expect(android.refKey).not.toBe(called.refKey);
  });
});
