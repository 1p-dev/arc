import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  grantOrdinaryHarnessComputerConsent,
  listOrdinaryHarnessComputerConsents,
} from "../agents/agent-harness/ordinary-computer-consent.js";
import {
  approveDevicePairing,
  findPlatformDeviceRecord,
  getPairedDevice,
  isDeviceRevoked,
  platformDeviceRevocationId,
  removePairedDevice,
  requestDevicePairing,
  revokeDeviceToken,
  undoPlatformSignInWrites,
} from "./device-pairing.js";
import { bindPairedDeviceToPlatform, retireAllPlatformDeviceTokens } from "./platform-device-binding.js";
import { listPushRegistrations, registerPushToken } from "./push-registrations.js";

/**
 * One platform device, one record (contract v1, section 3): Arc's record of a device signed in to the platform is
 * bound to its `device_id`, a second key for the same platform device is refused and never takes the first one's place,
 * and revoking the record shuts the platform device out along with the key. Real stores in a temporary state folder.
 */

let baseDir = "";

async function pair(deviceId: string, role = "operator", scopes = ["operator.write"]): Promise<void> {
  const request = await requestDevicePairing(
    { deviceId, publicKey: `public-key-${deviceId}`, role, scopes, clientId: "player-one-ios", platform: "ios" },
    baseDir,
  );
  await approveDevicePairing(request.request.requestId, baseDir);
}

async function registerPhone(deviceId: string, userId: string): Promise<void> {
  await registerPushToken({
    deviceId,
    userId,
    token: "ab".repeat(32),
    kind: "apns",
    appId: "playerone.sidekick",
    baseDir,
  });
}

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "player-one-platform-binding-"));
});

describe("binding a record to the platform device it signed in as", () => {
  it("marks the record and says it is the first time", async () => {
    await pair("arc-key-a");
    const result = await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    expect(result).toEqual({ ok: true, previous: null });
    expect((await getPairedDevice("arc-key-a", baseDir))?.platformSignIn).toEqual({
      deviceId: "device-1",
      subject: "person-1",
    });
  });

  it("refuses a second key for a platform device another record holds, and leaves that record as it was", async () => {
    // A copied instance token under a fresh key: it must not take the real phone's record, push registrations or node.
    await pair("arc-key-a");
    await pair("arc-key-b");
    await registerPhone("arc-key-a", "person-1");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    const result = await bindPairedDeviceToPlatform({
      deviceId: "arc-key-b",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    expect(result).toEqual({ ok: false, reason: "bound-elsewhere", heldBy: "arc-key-a" });
    expect((await getPairedDevice("arc-key-a", baseDir))?.platformSignIn).toEqual({
      deviceId: "device-1",
      subject: "person-1",
    });
    expect((await getPairedDevice("arc-key-b", baseDir))?.platformSignIn).toBeUndefined();
    expect((await listPushRegistrations(baseDir)).map((entry) => entry.deviceId)).toEqual(["arc-key-a"]);
    expect(await findPlatformDeviceRecord("device-1", baseDir)).toBe("arc-key-a");
  });

  it("binds exactly one of two keys that bind the same platform device at once", async () => {
    await pair("arc-key-a");
    await pair("arc-key-b");
    const binding = { deviceId: "device-1", subject: "person-1" };
    const results = await Promise.all([
      bindPairedDeviceToPlatform({ deviceId: "arc-key-a", binding, baseDir }),
      bindPairedDeviceToPlatform({ deviceId: "arc-key-b", binding, baseDir }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
    const bound = [
      (await getPairedDevice("arc-key-a", baseDir))?.platformSignIn,
      (await getPairedDevice("arc-key-b", baseDir))?.platformSignIn,
    ].filter(Boolean);
    expect(bound).toEqual([binding]);
  });

  it("lets a new key bind the platform device once the owner forgot the record that held it", async () => {
    await pair("arc-key-a");
    await pair("arc-key-b");
    const binding = { deviceId: "device-1", subject: "person-1" };
    await bindPairedDeviceToPlatform({ deviceId: "arc-key-a", binding, baseDir });
    await removePairedDevice("arc-key-a", baseDir, { revoke: false });
    expect(await bindPairedDeviceToPlatform({ deviceId: "arc-key-b", binding, baseDir })).toEqual({
      ok: true,
      previous: null,
    });
  });

  it("leaves a record of another platform device alone", async () => {
    await pair("arc-key-a");
    await pair("arc-key-b");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    const result = await bindPairedDeviceToPlatform({
      deviceId: "arc-key-b",
      binding: { deviceId: "device-2", subject: "person-1" },
      baseDir,
    });
    expect(result).toEqual({ ok: true, previous: null });
    expect(await getPairedDevice("arc-key-a", baseDir)).not.toBeNull();
  });

  it("drops the push registrations of a record that changes person, and keeps them when only the device changes", async () => {
    await pair("arc-key-a");
    await registerPhone("arc-key-a", "person-1");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-2", subject: "person-1" },
      baseDir,
    });
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);
    const result = await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-3", subject: "person-2" },
      baseDir,
    });
    expect(result).toEqual({ ok: true, previous: { deviceId: "device-2", subject: "person-1" } });
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("keeps the push registration the new person already holds when the record changes person", async () => {
    await pair("arc-key-a");
    await registerPhone("arc-key-a", "person-1");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    // Only the old person's registrations belonged to the other person's chats.
    await registerPhone("arc-key-a", "person-2");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-2" },
      baseDir,
    });
    expect((await listPushRegistrations(baseDir)).map((entry) => entry.userId)).toEqual(["person-2"]);
  });

  it("survives a role added later, as a phone's node is", async () => {
    await pair("arc-key-a");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    await pair("arc-key-a", "node", []);
    const record = await getPairedDevice("arc-key-a", baseDir);
    expect(record?.roles?.toSorted()).toEqual(["node", "operator"]);
    expect(record?.platformSignIn).toEqual({ deviceId: "device-1", subject: "person-1" });
  });
});

describe("revoking a record signed in through the platform", () => {
  it.each([
    ["removing it", async () => void (await removePairedDevice("arc-key-a", baseDir, { revoke: true }))],
    [
      "revoking one of its tokens",
      async () => void (await revokeDeviceToken({ deviceId: "arc-key-a", role: "operator", baseDir })),
    ],
  ])("by %s shuts the platform device out too, so a new key cannot bring it back", async (_name, revoke) => {
    await pair("arc-key-a");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    await revoke();
    expect(await isDeviceRevoked("arc-key-a", baseDir)).toBe(true);
    expect(await isDeviceRevoked(platformDeviceRevocationId("device-1"), baseDir)).toBe(true);
    expect(await isDeviceRevoked(platformDeviceRevocationId("device-2"), baseDir)).toBe(false);
  });

  it("but forgetting it does not", async () => {
    await pair("arc-key-a");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    await removePairedDevice("arc-key-a", baseDir, { revoke: false });
    expect(await isDeviceRevoked(platformDeviceRevocationId("device-1"), baseDir)).toBe(false);
  });
});

describe("taking back what a sign-in that did not go through wrote", () => {
  const first = { deviceId: "device-1", subject: "person-1" };

  it("asks about the record as it is now, and puts back the binding it is given", async () => {
    await pair("arc-key-a");
    await bindPairedDeviceToPlatform({ deviceId: "arc-key-a", binding: first, baseDir });
    await undoPlatformSignInWrites("arc-key-a", () => undefined, baseDir);
    expect((await getPairedDevice("arc-key-a", baseDir))?.platformSignIn).toEqual(first);
    const asked: unknown[] = [];
    await undoPlatformSignInWrites(
      "arc-key-a",
      (record) => {
        asked.push(record.platformSignIn);
        return { binding: null };
      },
      baseDir,
    );
    expect(asked).toEqual([first]);
    const record = await getPairedDevice("arc-key-a", baseDir);
    expect(record?.platformSignIn).toBeUndefined();
    expect(record?.tokens?.operator?.token).toBeDefined();
  });

  it("puts no platform device back that another record holds by now", async () => {
    await pair("arc-key-a");
    await pair("arc-key-b");
    await bindPairedDeviceToPlatform({ deviceId: "arc-key-b", binding: first, baseDir });
    await undoPlatformSignInWrites("arc-key-a", () => ({ binding: first }), baseDir);
    expect((await getPairedDevice("arc-key-a", baseDir))?.platformSignIn).toBeUndefined();
    expect(await findPlatformDeviceRecord("device-1", baseDir)).toBe("arc-key-b");
  });

  it("removes a record without denylisting it, its push registrations with it", async () => {
    await pair("arc-key-a");
    await registerPhone("arc-key-a", "person-1");
    await undoPlatformSignInWrites("arc-key-a", () => "remove", baseDir);
    expect(await getPairedDevice("arc-key-a", baseDir)).toBeNull();
    expect(await isDeviceRevoked("arc-key-a", baseDir)).toBe(false);
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("removes a record's paired-computer approvals with it, and no other computer's", async () => {
    const filePath = join(baseDir, "ordinary-harness-computer-consent.json");
    await pair("arc-key-a");
    for (const nodeId of ["arc-key-a", "arc-key-b"]) {
      grantOrdinaryHarnessComputerConsent({
        agentId: "helper",
        nodeId,
        machine: `machine-${nodeId}`,
        approvedBy: "operator",
        filePath,
      });
    }
    await undoPlatformSignInWrites("arc-key-a", () => "remove", baseDir);
    expect(listOrdinaryHarnessComputerConsents(undefined, filePath).map((entry) => entry.nodeId)).toEqual([
      "arc-key-b",
    ]);
  });
});

describe("the device tokens of a device signed in to the platform", () => {
  it("is rotated at start for every such device, and for no other", async () => {
    await pair("arc-key-a");
    await pair("arc-key-b");
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    const before = {
      a: (await getPairedDevice("arc-key-a", baseDir))?.tokens?.operator?.token,
      b: (await getPairedDevice("arc-key-b", baseDir))?.tokens?.operator?.token,
    };

    expect(await retireAllPlatformDeviceTokens(baseDir)).toBe(1);
    const a = await getPairedDevice("arc-key-a", baseDir);
    expect(a?.tokens?.operator?.token).not.toBe(before.a);
    // Rotated, not revoked: the device is not denylisted and its next instance token brings it back.
    expect(a?.tokens?.operator?.revokedAtMs).toBeUndefined();
    expect(await isDeviceRevoked("arc-key-a", baseDir)).toBe(false);
    expect((await getPairedDevice("arc-key-b", baseDir))?.tokens?.operator?.token).toBe(before.b);
  });

  it("are rotated at start in every role, the phone's node token as well as its operator token", async () => {
    await pair("arc-key-a");
    await pair("arc-key-a", "node", []);
    await bindPairedDeviceToPlatform({
      deviceId: "arc-key-a",
      binding: { deviceId: "device-1", subject: "person-1" },
      baseDir,
    });
    const before = (await getPairedDevice("arc-key-a", baseDir))?.tokens;
    expect(before?.operator?.token).toBeDefined();
    expect(before?.node?.token).toBeDefined();

    expect(await retireAllPlatformDeviceTokens(baseDir)).toBe(1);
    const after = (await getPairedDevice("arc-key-a", baseDir))?.tokens;
    expect(after?.operator?.token).not.toBe(before?.operator?.token);
    expect(after?.node?.token).not.toBe(before?.node?.token);
    expect(after?.node?.revokedAtMs).toBeUndefined();
  });
});
