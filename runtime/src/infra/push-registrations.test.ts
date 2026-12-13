import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  approveDevicePairing,
  forgetStaleDevices,
  removePairedDevice,
  requestDevicePairing,
  revokeDeviceToken,
  STALE_AFTER_DAYS,
} from "./device-pairing.js";
import { loadApnsRegistration, registerApnsRegistration, registerApnsToken } from "./push-apns.js";
import { checkPushToken } from "./push-apps.js";
import {
  listPushRegistrations,
  peekPushRegistrationCount,
  prunePushToken,
  registerPushToken,
  removePushRegistrationsForDevices,
  resolvePushRegistrationsPath,
  setApnsPreviewForDevice,
  unregisterPushToken,
} from "./push-registrations.js";

const APNS_A = "a".repeat(64);
const APNS_B = "b".repeat(64);
const APNS_C = "c".repeat(64);
const FCM_A = `fcm-token-${"x".repeat(120)}`;
const APP = "playerone.sidekick" as const;

let baseDir = "";

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "player-one-push-registrations-"));
});

async function pair(deviceId: string, options: { role?: string } = {}): Promise<void> {
  const request = await requestDevicePairing(
    { deviceId, publicKey: `public-key-${deviceId}`, role: options.role ?? "operator", scopes: ["operator.write"] },
    baseDir,
  );
  await approveDevicePairing(request.request.requestId, baseDir);
}

function iphone(deviceId: string, token = APNS_A, extra: { userId?: string | null; now?: number } = {}) {
  return registerPushToken({
    deviceId,
    userId: extra.userId === undefined ? "user-1" : extra.userId,
    token,
    kind: "apns",
    appId: APP,
    now: extra.now,
    baseDir,
  });
}

describe("the phone notification registrations", () => {
  it("binds a token to its device and its person", async () => {
    await iphone("phone-1");
    expect(await listPushRegistrations(baseDir)).toEqual([
      expect.objectContaining({ deviceId: "phone-1", userId: "user-1", token: APNS_A, kind: "apns", appId: APP }),
    ]);
  });

  it("previews are off unless the phone asked for them", async () => {
    await iphone("phone-1");
    await registerPushToken({
      deviceId: "phone-2",
      userId: null,
      token: FCM_A,
      kind: "fcm",
      appId: APP,
      preview: true,
      baseDir,
    });
    const rows = await listPushRegistrations(baseDir);
    expect(rows.map((row) => [row.deviceId, row.preview])).toEqual([
      ["phone-1", false],
      ["phone-2", true],
    ]);
  });

  it("registering the same token again updates the row and keeps when it was first made", async () => {
    const first = await iphone("phone-1", APNS_A, { now: 1_000 });
    await registerPushToken({
      deviceId: "phone-1",
      userId: "user-1",
      token: APNS_A,
      kind: "apns",
      appId: APP,
      deviceName: "  Sam's iPhone  ",
      locale: "en-GB",
      preview: true,
      now: 5_000,
      baseDir,
    });
    expect(await listPushRegistrations(baseDir)).toEqual([
      {
        deviceId: "phone-1",
        userId: "user-1",
        token: APNS_A,
        kind: "apns",
        appId: APP,
        deviceName: "Sam's iPhone",
        locale: "en-GB",
        preview: true,
        refKey: first.refKey,
        createdAtMs: 1_000,
        updatedAtMs: 5_000,
      },
    ]);
  });

  it("a device holds one token per kind and app: a new token replaces the old one", async () => {
    await iphone("phone-1", APNS_A);
    await iphone("phone-1", APNS_B);
    expect((await listPushRegistrations(baseDir)).map((row) => row.token)).toEqual([APNS_B]);
  });

  it("the sandbox and production tokens of one phone are two kinds and both stay", async () => {
    await iphone("phone-1", APNS_A);
    await registerPushToken({
      deviceId: "phone-1",
      userId: "user-1",
      token: APNS_B,
      kind: "apns-sandbox",
      appId: APP,
      baseDir,
    });
    expect((await listPushRegistrations(baseDir)).map((row) => row.kind).toSorted()).toEqual(["apns", "apns-sandbox"]);
  });

  it("a token belongs to one device: a reinstalled phone takes its token from its old row", async () => {
    await iphone("phone-old", APNS_A);
    await iphone("phone-new", APNS_A);
    expect((await listPushRegistrations(baseDir)).map((row) => row.deviceId)).toEqual(["phone-new"]);
  });

  it("unregister drops the caller's own token and says whether it held one", async () => {
    await iphone("phone-1", APNS_A);
    expect(await unregisterPushToken({ deviceId: "phone-1", token: APNS_B, baseDir })).toBe(false);
    expect(await unregisterPushToken({ deviceId: "phone-1", token: APNS_A, baseDir })).toBe(true);
    expect(await unregisterPushToken({ deviceId: "phone-1", token: APNS_A, baseDir })).toBe(false);
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("one device cannot unregister another device's token by naming it", async () => {
    await iphone("phone-1", APNS_A);
    expect(await unregisterPushToken({ deviceId: "phone-2", token: APNS_A, baseDir })).toBe(false);
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);
  });

  it("prune drops exactly the token the provider called gone", async () => {
    await iphone("phone-1", APNS_A);
    await iphone("phone-2", APNS_B);
    expect(await prunePushToken({ token: APNS_A, kind: "apns", baseDir })).toBe(true);
    expect((await listPushRegistrations(baseDir)).map((row) => row.deviceId)).toEqual(["phone-2"]);
  });

  it("prune keeps a newer token the phone registered while the send was in flight", async () => {
    await iphone("phone-1", APNS_A);
    await iphone("phone-1", APNS_B);
    expect(await prunePushToken({ token: APNS_A, kind: "apns", baseDir })).toBe(false);
    expect((await listPushRegistrations(baseDir)).map((row) => row.token)).toEqual([APNS_B]);
  });

  it("prune reads the kind: the same string under another kind is another token", async () => {
    await iphone("phone-1", APNS_A);
    expect(await prunePushToken({ token: APNS_A, kind: "apns-sandbox", baseDir })).toBe(false);
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);
  });

  it("is written beside the pairing records, readable by the owner alone", async () => {
    await iphone("phone-1");
    const filePath = resolvePushRegistrationsPath(baseDir);
    expect(filePath).toBe(join(baseDir, "devices", "push-registrations.json"));
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  });

  it("a stored file survives being read back, and rows this build cannot use are left out", async () => {
    await iphone("phone-1", APNS_A, { now: 7 });
    const filePath = resolvePushRegistrationsPath(baseDir);
    const stored = JSON.parse(await readFile(filePath, "utf8")) as { version: number; registrations: unknown[] };
    expect(stored.version).toBe(1);
    stored.registrations.push(
      { deviceId: "phone-2", token: APNS_B, kind: "carrier-pigeon", appId: APP },
      { deviceId: "phone-3", token: APNS_B, kind: "apns", appId: "com.example.other" },
      { deviceId: "", token: APNS_B, kind: "apns", appId: APP },
      "not a row",
    );
    await writeFile(filePath, JSON.stringify(stored));
    expect(await listPushRegistrations(baseDir)).toEqual([
      {
        deviceId: "phone-1",
        userId: "user-1",
        token: APNS_A,
        kind: "apns",
        appId: APP,
        preview: false,
        refKey: (stored.registrations[0] as { refKey: string }).refKey,
        createdAtMs: 7,
        updatedAtMs: 7,
      },
    ]);
  });

  it("each row holds a key of its own for the chat references, kept while its slot is", async () => {
    const first = await iphone("phone-1", APNS_A);
    expect(first.refKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first.refKey, "base64url")).toHaveLength(32);
    const other = await iphone("phone-2", APNS_B);
    expect(other.refKey).not.toBe(first.refKey);
    // A new token for the same device, kind and app keeps the key, so the phone's matches stay good.
    const renewed = await iphone("phone-1", APNS_C);
    expect(renewed.refKey).toBe(first.refKey);
  });

  it("keeps a platform device id the relay can take, and drops one it cannot", async () => {
    const register = (platformDeviceId: string) =>
      registerPushToken({
        deviceId: "phone-1",
        userId: null,
        token: APNS_A,
        kind: "apns",
        appId: APP,
        platformDeviceId,
        baseDir,
      });
    expect((await register("  dev_7Hq2 ")).platformDeviceId).toBe("dev_7Hq2");
    expect(await register("d".repeat(129))).not.toHaveProperty("platformDeviceId");
    expect(await register("dev 1")).not.toHaveProperty("platformDeviceId");
  });

  it("a row stored before the key existed is given one on read, and keeps it", async () => {
    await iphone("phone-1", APNS_A, { now: 7 });
    const filePath = resolvePushRegistrationsPath(baseDir);
    const stored = JSON.parse(await readFile(filePath, "utf8")) as { registrations: Record<string, unknown>[] };
    delete stored.registrations[0]?.refKey;
    await writeFile(filePath, JSON.stringify(stored));
    const [row] = await listPushRegistrations(baseDir);
    expect(row?.refKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await listPushRegistrations(baseDir))[0]?.refKey).toBe(row?.refKey);
    const written = JSON.parse(await readFile(filePath, "utf8")) as { registrations: { refKey?: string }[] };
    expect(written.registrations[0]?.refKey).toBe(row?.refKey);
  });

  it.each([["not json"], ["[]"], ['{"version":1}'], ['{"registrations":"none"}']])(
    "an unreadable file reads as no registrations: %s",
    async (content) => {
      const filePath = resolvePushRegistrationsPath(baseDir);
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, content);
      expect(await listPushRegistrations(baseDir)).toEqual([]);
    },
  );

  it("knows how many rows there are without a read, once it has looked", async () => {
    expect(peekPushRegistrationCount(baseDir)).toBeUndefined();
    expect(await listPushRegistrations(baseDir)).toEqual([]);
    expect(peekPushRegistrationCount(baseDir)).toBe(0);
    await iphone("phone-1", APNS_A);
    await iphone("phone-2", APNS_B);
    expect(peekPushRegistrationCount(baseDir)).toBe(2);
    await removePushRegistrationsForDevices(["phone-1"], baseDir);
    expect(peekPushRegistrationCount(baseDir)).toBe(1);
  });
});

describe("a registration never outlives its pairing", () => {
  it("removing a paired device removes its tokens, and leaves the other phones'", async () => {
    await pair("phone-1");
    await pair("phone-2");
    await iphone("phone-1", APNS_A);
    await iphone("phone-2", APNS_B);
    await removePairedDevice("phone-1", baseDir);
    expect((await listPushRegistrations(baseDir)).map((row) => row.deviceId)).toEqual(["phone-2"]);
  });

  it("forgetting a pairing without revoking it removes its tokens too", async () => {
    await pair("phone-1");
    await iphone("phone-1");
    await removePairedDevice("phone-1", baseDir, { revoke: false });
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("revoking a device's token removes its registrations", async () => {
    await pair("phone-1");
    await iphone("phone-1");
    expect(await revokeDeviceToken({ deviceId: "phone-1", role: "operator", baseDir })).not.toBeNull();
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("a revoke that names no token leaves the registration alone", async () => {
    await pair("phone-1");
    await iphone("phone-1");
    expect(await revokeDeviceToken({ deviceId: "phone-1", role: "node", baseDir })).toBeNull();
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);
  });

  it("the stale sweep takes a forgotten phone's tokens with its row", async () => {
    await pair("phone-1");
    await iphone("phone-1");
    const longAfter = Date.now() + (STALE_AFTER_DAYS + 1) * 24 * 60 * 60 * 1000;
    const { forgotten } = await forgetStaleDevices({ connectedDeviceIds: [], now: longAfter, baseDir });
    expect(forgotten).toEqual(["phone-1"]);
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("clears direct and relay APNs registrations when a paired device is removed, forgotten, revoked, or swept", async () => {
    await pair("phone-1");
    await pair("phone-2");
    await registerApnsToken({
      nodeId: "phone-1",
      token: APNS_A,
      topic: "dev.1p.sidekick",
      environment: "production",
      baseDir,
    });
    await registerApnsRegistration({
      nodeId: "phone-2",
      transport: "relay",
      relayHandle: "relay-handle-2",
      sendGrant: "send-grant-2", // secret-scan-ok: test fixture
      installationId: "install-2",
      topic: "dev.1p.sidekick",
      environment: "production",
      distribution: "official",
      baseDir,
    });

    await removePairedDevice("phone-1", baseDir);
    expect(await loadApnsRegistration("phone-1", baseDir)).toBeNull();
    expect(await loadApnsRegistration("phone-2", baseDir)).not.toBeNull();

    // Non-revoking removal (forget / self-unpair) clears relay APNs registration too.
    await removePairedDevice("phone-2", baseDir, { revoke: false });
    expect(await loadApnsRegistration("phone-2", baseDir)).toBeNull();

    // Token revocation clears APNs registration.
    await pair("phone-3");
    await registerApnsToken({
      nodeId: "phone-3",
      token: APNS_B,
      topic: "dev.1p.sidekick",
      environment: "sandbox",
      baseDir,
    });
    expect(await revokeDeviceToken({ deviceId: "phone-3", role: "operator", baseDir })).not.toBeNull();
    expect(await loadApnsRegistration("phone-3", baseDir)).toBeNull();

    // Stale sweep clears APNs registration.
    await pair("phone-4");
    await registerApnsToken({
      nodeId: "phone-4",
      token: APNS_C,
      topic: "dev.1p.sidekick",
      environment: "sandbox",
      baseDir,
    });
    const longAfter = Date.now() + (STALE_AFTER_DAYS + 1) * 24 * 60 * 60 * 1000;
    const { forgotten } = await forgetStaleDevices({ connectedDeviceIds: [], now: longAfter, baseDir });
    expect(forgotten).toContain("phone-4");
    expect(await loadApnsRegistration("phone-4", baseDir)).toBeNull();

    // Replacing a reinstalled device on approval clears the retired device's APNs registration.
    const originalReq = await requestDevicePairing(
      {
        deviceId: "phone-5-old",
        publicKey: "public-key-phone-5-old",
        machineId: "machine-phone-5",
        role: "operator",
        scopes: ["operator.write"],
      },
      baseDir,
    );
    await approveDevicePairing(originalReq.request.requestId, baseDir);
    await registerApnsToken({
      nodeId: "phone-5-old",
      token: APNS_A,
      topic: "dev.1p.sidekick",
      environment: "production",
      baseDir,
    });
    const reinstallReq = await requestDevicePairing(
      {
        deviceId: "phone-5-new",
        publicKey: "public-key-phone-5-new",
        machineId: "machine-phone-5",
        role: "operator",
        scopes: ["operator.write"],
      },
      baseDir,
    );
    const approved = await approveDevicePairing(reinstallReq.request.requestId, { replace: true }, baseDir);
    expect(approved?.status === "approved" && approved.replaced).toEqual(["phone-5-old"]);
    expect(await loadApnsRegistration("phone-5-old", baseDir)).toBeNull();
  });
});

describe("an iPhone's preview choice", () => {
  it("is set on the device's own APNs rows for the app, never an FCM row or another device's", async () => {
    await registerPushToken({
      deviceId: "phone-1",
      userId: null,
      token: APNS_A,
      kind: "apns",
      appId: APP,
      preview: true,
      baseDir,
    }); // secret-scan-ok: a made-up value for the test
    await registerPushToken({
      deviceId: "phone-1",
      userId: null,
      token: FCM_A,
      kind: "fcm",
      appId: APP,
      preview: true,
      baseDir,
    }); // secret-scan-ok: a made-up value for the test
    await registerPushToken({
      deviceId: "phone-2",
      userId: null,
      token: APNS_B,
      kind: "apns",
      appId: APP,
      preview: true,
      baseDir,
    }); // secret-scan-ok: a made-up value for the test
    expect(await setApnsPreviewForDevice({ deviceId: "phone-1", appId: APP, preview: false, baseDir })).toBe(1);
    const rows = await listPushRegistrations(baseDir);
    expect(rows.map((row) => [row.deviceId, row.kind, row.preview])).toEqual([
      ["phone-1", "apns", false],
      ["phone-1", "fcm", true],
      ["phone-2", "apns", true],
    ]);
    expect(await setApnsPreviewForDevice({ deviceId: "phone-1", appId: APP, preview: false, baseDir })).toBe(0);
  });
});

describe("what counts as a token", () => {
  it("an APNs token is hex and is stored lower-cased", () => {
    expect(checkPushToken("apns", ` ${"AB".repeat(32)} `)).toEqual({ ok: true, token: "ab".repeat(32) });
    expect(checkPushToken("apns-sandbox", "ab".repeat(32))).toEqual({ ok: true, token: "ab".repeat(32) });
  });

  it("an FCM token keeps its case", () => {
    const token = `cXyZ:APA91b${"Q".repeat(120)}`; // secret-scan-ok: a made-up value for the test
    expect(checkPushToken("fcm", token)).toEqual({ ok: true, token });
  });

  it.each([
    ["apns", ""],
    ["apns", "abc"],
    ["apns", "g".repeat(64)],
    ["apns", `${"a".repeat(63)}/`],
    ["apns", `<${"a".repeat(64)}>`],
    ["apns", "a".repeat(513)],
    ["apns", `${"a".repeat(32)}\n${"a".repeat(32)}`],
    ["fcm", ""],
    ["fcm", "short"],
    ["fcm", `${"a".repeat(40)} ${"b".repeat(40)}`],
    ["fcm", `${"a".repeat(40)}\u0000${"b".repeat(40)}`],
    ["fcm", `${"a".repeat(40)}\r\nx-injected: 1`],
    ["fcm", "é".repeat(64)],
    ["fcm", "a".repeat(4097)],
  ] as const)("refuses a %s token that is not one: %j", (kind, raw) => {
    expect(checkPushToken(kind, raw).ok).toBe(false);
  });
});
