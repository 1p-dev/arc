import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  LIVE_ACTIVITY_MAX_AGE_MS,
  LIVE_ACTIVITY_MAX_PER_DEVICE,
  listLiveActivityRegistrations,
  registerLiveActivityToken,
  removeLiveActivityTokens,
} from "./push-live-activities.js";
import {
  listPushRegistrations,
  peekLiveActivityCount,
  peekRunPushTargets,
  prunePushToken,
  registerPushToken,
  removePushRegistrationsOfOtherUsers,
  resolvePushRegistrationsPath,
} from "./push-registrations.js";

const T0 = 1_700_000_000_000;
let baseDir = "";

const token = (n: number) => n.toString(16).padStart(2, "0").repeat(40);

async function activity(chatId: string | undefined, n: number, now = T0, deviceId = "sams-phone") {
  return await registerLiveActivityToken({
    deviceId,
    userId: "sam",
    token: token(n),
    kind: "apns",
    appId: "playerone.sidekick",
    ...(chatId ? { chatId } : {}),
    accountId: "acct-1",
    now,
    baseDir,
  });
}

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "player-one-live-activities-"));
});

describe("the Live Activity tokens", () => {
  it("share the phones' registration file without touching the phones' own rows", async () => {
    await registerPushToken({
      deviceId: "sams-phone",
      userId: "sam",
      token: "ab".repeat(32),
      kind: "apns",
      appId: "playerone.sidekick",
      baseDir,
    });
    await activity("agent:main:aa:1", 1);
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);
    expect(await listLiveActivityRegistrations({ now: T0, baseDir })).toHaveLength(1);
    const file = JSON.parse(await readFile(resolvePushRegistrationsPath(baseDir), "utf8"));
    expect(file.version).toBe(1);
    expect(file.liveActivities).toHaveLength(1);
    // A phone token that Apple called gone leaves the activities alone, and the other way round.
    await prunePushToken({ token: "ab".repeat(32), kind: "apns", baseDir });
    expect(await listLiveActivityRegistrations({ now: T0, baseDir })).toHaveLength(1);
    await removeLiveActivityTokens({ match: () => true, now: T0, baseDir });
    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("an activity's token expires; the push-to-start token does not", async () => {
    await activity("agent:main:aa:1", 1);
    await activity(undefined, 2);
    const later = T0 + LIVE_ACTIVITY_MAX_AGE_MS + 1;
    const rows = await listLiveActivityRegistrations({ now: later, baseDir });
    expect(rows.map((row) => row.chatId ?? "start")).toEqual(["start"]);
  });

  it("registering again keeps when it was first made", async () => {
    await activity("agent:main:aa:1", 1, T0);
    const again = await activity("agent:main:aa:1", 1, T0 + 5_000);
    expect(again).toMatchObject({ createdAtMs: T0, updatedAtMs: T0 + 5_000 });
  });

  it("a device holds a bounded number of activities, the oldest going first", async () => {
    for (let n = 0; n <= LIVE_ACTIVITY_MAX_PER_DEVICE; n += 1) {
      await activity(`agent:main:aa:${n}`, n + 1, T0 + n);
    }
    const rows = await listLiveActivityRegistrations({ now: T0 + 100, baseDir });
    expect(rows).toHaveLength(LIVE_ACTIVITY_MAX_PER_DEVICE);
    expect(rows.some((row) => row.chatId === "agent:main:aa:0")).toBe(false);
  });

  it("a token belongs to one device: another device registering it takes it over", async () => {
    await activity("agent:main:aa:1", 1, T0, "sams-phone");
    await activity("agent:main:aa:1", 1, T0, "alexs-phone");
    const rows = await listLiveActivityRegistrations({ now: T0, baseDir });
    expect(rows.map((row) => row.deviceId)).toEqual(["alexs-phone"]);
  });

  it("removal by match takes only the rows it names", async () => {
    await activity("agent:main:aa:1", 1);
    await activity("agent:main:aa:2", 2);
    expect(await removeLiveActivityTokens({ match: (row) => row.chatId === "agent:main:aa:1", now: T0, baseDir })).toBe(
      1,
    );
    const rows = await listLiveActivityRegistrations({ now: T0, baseDir });
    expect(rows.map((row) => row.chatId)).toEqual(["agent:main:aa:2"]);
  });

  it("shares the phone's own refKey and platform device, so its pushes name the chat by the same chatRef", async () => {
    const phone = await registerPushToken({
      deviceId: "sams-phone",
      userId: "sam",
      token: "ab".repeat(32),
      kind: "apns",
      appId: "playerone.sidekick",
      platformDeviceId: "dev_7Hq2",
      baseDir,
    });
    const start = await activity(undefined, 1);
    const run = await activity("agent:main:aa:1", 2);
    expect(start.refKey).toBe(phone.refKey);
    expect(run.refKey).toBe(phone.refKey);
    expect(run.platformDeviceId).toBe("dev_7Hq2");
    // A platform device the registration names wins over the phone's.
    const named = await registerLiveActivityToken({
      deviceId: "sams-phone",
      userId: "sam",
      token: token(3),
      kind: "apns",
      appId: "playerone.sidekick",
      chatId: "agent:main:aa:3",
      platformDeviceId: "dev_other",
      now: T0,
      baseDir,
    });
    expect(named.platformDeviceId).toBe("dev_other");
    // Another device's phone key is not shared.
    const alex = await activity("agent:main:aa:1", 4, T0, "alexs-phone");
    expect(alex.refKey).not.toBe(phone.refKey);
    expect(alex.refKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(alex.platformDeviceId).toBeUndefined();
  });

  it("an activity registered before the phone's own token hands the phone its key", async () => {
    const run = await activity("agent:main:aa:1", 1);
    const phone = await registerPushToken({
      deviceId: "sams-phone",
      userId: "sam",
      token: "ab".repeat(32),
      kind: "apns",
      appId: "playerone.sidekick",
      baseDir,
    });
    expect(phone.refKey).toBe(run.refKey);
  });

  it("a row stored without a key is not used: no push to it could name its chat", async () => {
    await activity("agent:main:aa:1", 1);
    const path = resolvePushRegistrationsPath(baseDir);
    const file = JSON.parse(await readFile(path, "utf8"));
    delete file.liveActivities[0].refKey;
    await writeFile(path, JSON.stringify(file));
    expect(await listLiveActivityRegistrations({ now: T0, baseDir })).toEqual([]);
  });

  it("keeps the cached summary of who a run could reach true on every write", async () => {
    await registerPushToken({
      deviceId: "pixel",
      userId: "sam",
      token: "fcm-token-1",
      kind: "fcm",
      appId: "playerone.sidekick",
      baseDir,
    });
    await activity(undefined, 1);
    await activity("agent:main:aa:1", 2);
    expect(peekRunPushTargets(baseDir)).toEqual({
      fcm: 1,
      liveActivities: 2,
      pushToStart: 1,
      chats: new Set(["agent:main:aa:1"]),
    });
    expect(peekLiveActivityCount(baseDir)).toBe(2);
    await removeLiveActivityTokens({ match: () => true, now: T0, baseDir });
    expect(peekRunPushTargets(baseDir)).toMatchObject({ liveActivities: 0, pushToStart: 0, chats: new Set() });
  });

  it("a phone that changes person keeps only the new person's activities", async () => {
    await activity("agent:main:aa:1", 1);
    await registerLiveActivityToken({
      deviceId: "sams-phone",
      userId: "alex",
      token: token(2),
      kind: "apns",
      appId: "playerone.sidekick",
      chatId: "agent:main:aa:2",
      now: T0,
      baseDir,
    });
    await activity("agent:main:aa:3", 3, T0, "other-phone");
    await removePushRegistrationsOfOtherUsers({ deviceId: "sams-phone", userId: "alex", baseDir });
    const left = await listLiveActivityRegistrations({ now: T0, baseDir });
    expect(left.map((row) => [row.deviceId, row.userId])).toHaveLength(2);
    expect(left.map((row) => [row.deviceId, row.userId])).toEqual(
      expect.arrayContaining([
        ["other-phone", "sam"],
        ["sams-phone", "alex"],
      ]),
    );
  });

  it("refuses a blank device", async () => {
    await expect(activity("agent:main:aa:1", 1, T0, "  ")).rejects.toThrow("deviceId required");
  });
});
