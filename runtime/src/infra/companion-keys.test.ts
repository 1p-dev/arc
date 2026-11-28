import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import {
  COMPANION_KEY_PREFIX,
  COMPANION_KEY_UNPAIRED_GRACE_MS,
  companionKeyUserIdForDevice,
  issueCompanionKey,
  lookupCompanionKey,
  revokeCompanionKey,
  revokeCompanionKeysForDevice,
} from "./companion-keys.js";
import { approveDevicePairing, removePairedDevice, requestDevicePairing } from "./device-pairing.js";

const tempDirs = createTrackedTempDirs();
const createTempDir = () => tempDirs.make("player-one-companion-keys-test-");

function resolveStorePath(baseDir: string): string {
  return path.join(baseDir, "devices", "companion-keys.json");
}

async function readStore(baseDir: string): Promise<Record<string, Record<string, unknown>>> {
  const raw = await fs.readFile(resolveStorePath(baseDir), "utf8");
  return JSON.parse(raw) as Record<string, Record<string, unknown>>;
}

afterEach(async () => {
  await tempDirs.cleanup();
});

describe("companion renewal keys", () => {
  it("issues a prefixed key and writes only its digest", async () => {
    const baseDir = await createTempDir();
    const key = await issueCompanionKey({
      userId: "seed-user",
      deviceId: "sidekick-device-1",
      baseDir,
      now: () => 1_700_000_000_000,
    });

    expect(key.startsWith(COMPANION_KEY_PREFIX)).toBe(true);
    expect(key.slice(COMPANION_KEY_PREFIX.length)).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const raw = await fs.readFile(resolveStorePath(baseDir), "utf8");
    // The key itself must be nowhere on disk, neither as a value nor as a
    // record key: the store is a list of digests and what they name.
    expect(raw).not.toContain(key);
    expect(raw).not.toContain(key.slice(COMPANION_KEY_PREFIX.length));

    const store = await readStore(baseDir);
    expect(Object.keys(store)).toHaveLength(1);
    expect(Object.values(store)[0]).toEqual({
      userId: "seed-user",
      deviceId: "sidekick-device-1",
      createdAtMs: 1_700_000_000_000,
      lastUsedAtMs: 1_700_000_000_000,
    });
  });

  it("looks a key up, stamps its last use, and refuses anything it did not issue", async () => {
    const baseDir = await createTempDir();
    const key = await issueCompanionKey({
      userId: "seed-user",
      deviceId: "sidekick-device-1",
      baseDir,
      now: () => 1_700_000_000_000,
    });

    const found = await lookupCompanionKey(key, baseDir, () => 1_700_000_060_000);
    expect(found).toEqual({ userId: "seed-user", deviceId: "sidekick-device-1" });
    expect(Object.values(await readStore(baseDir))[0]).toMatchObject({
      createdAtMs: 1_700_000_000_000,
      lastUsedAtMs: 1_700_000_060_000,
    });

    for (const candidate of ["", "   ", "not-a-key", COMPANION_KEY_PREFIX, `${key}x`]) {
      expect(await lookupCompanionKey(candidate, baseDir), candidate).toBeNull();
    }
  });

  it("keeps one live key per device, so a re-issue retires the previous one", async () => {
    const baseDir = await createTempDir();
    const first = await issueCompanionKey({ userId: "seed-user", deviceId: "sidekick-device-1", baseDir });
    const second = await issueCompanionKey({ userId: "seed-user", deviceId: "sidekick-device-1", baseDir });

    expect(second).not.toBe(first);
    expect(await lookupCompanionKey(first, baseDir)).toBeNull();
    expect(await lookupCompanionKey(second, baseDir)).toEqual({
      userId: "seed-user",
      deviceId: "sidekick-device-1",
    });
    expect(Object.keys(await readStore(baseDir))).toHaveLength(1);
  });

  it("retires a device's key even when the computer signs in as someone else", async () => {
    const baseDir = await createTempDir();
    const first = await issueCompanionKey({ userId: "seed-user", deviceId: "shared-laptop", baseDir });
    const second = await issueCompanionKey({ userId: "other-user", deviceId: "shared-laptop", baseDir });

    expect(await lookupCompanionKey(first, baseDir)).toBeNull();
    expect(await lookupCompanionKey(second, baseDir)).toEqual({
      userId: "other-user",
      deviceId: "shared-laptop",
    });
  });

  it("revokes one key without touching the others", async () => {
    const baseDir = await createTempDir();
    const mine = await issueCompanionKey({ userId: "seed-user", deviceId: "sidekick-device-1", baseDir });
    const theirs = await issueCompanionKey({ userId: "seed-user", deviceId: "sidekick-device-2", baseDir });

    expect(await revokeCompanionKey(mine, baseDir)).toBe(true);
    // A key nobody holds any more is not an error, it is simply gone.
    expect(await revokeCompanionKey(mine, baseDir)).toBe(false);
    expect(await revokeCompanionKey("crk_never-issued", baseDir)).toBe(false);
    expect(await lookupCompanionKey(mine, baseDir)).toBeNull();
    expect(await lookupCompanionKey(theirs, baseDir)).not.toBeNull();
  });

  it("revokes by device and says how many keys went", async () => {
    const baseDir = await createTempDir();
    const removed = await issueCompanionKey({ userId: "seed-user", deviceId: "sidekick-device-1", baseDir });
    const kept = await issueCompanionKey({ userId: "seed-user", deviceId: "sidekick-device-2", baseDir });

    expect(await revokeCompanionKeysForDevice("sidekick-device-1", baseDir)).toBe(1);
    expect(await revokeCompanionKeysForDevice("sidekick-device-1", baseDir)).toBe(0);
    expect(await revokeCompanionKeysForDevice("  ", baseDir)).toBe(0);
    expect(await lookupCompanionKey(removed, baseDir)).toBeNull();
    expect(await lookupCompanionKey(kept, baseDir)).toEqual({
      userId: "seed-user",
      deviceId: "sidekick-device-2",
    });
  });

  it("names the person who signed a device in, without counting as a use of the key", async () => {
    const baseDir = await createTempDir();
    await issueCompanionKey({ userId: "sam", deviceId: "sams-phone", baseDir, now: () => 1_000 });
    await issueCompanionKey({ userId: "alex", deviceId: "alexs-phone", baseDir, now: () => 1_000 });
    const before = await readStore(baseDir);

    expect(await companionKeyUserIdForDevice(" sams-phone ", baseDir)).toBe("sam");
    expect(await companionKeyUserIdForDevice("alexs-phone", baseDir)).toBe("alex");
    expect(await companionKeyUserIdForDevice("a-browser", baseDir)).toBeNull();
    expect(await companionKeyUserIdForDevice("  ", baseDir)).toBeNull();
    // Asking who a device belongs to stamps nothing.
    expect(await readStore(baseDir)).toEqual(before);
  });

  it("names nobody once the device's key is gone", async () => {
    const baseDir = await createTempDir();
    await issueCompanionKey({ userId: "sam", deviceId: "sams-phone", baseDir });
    await revokeCompanionKeysForDevice("sams-phone", baseDir);
    expect(await companionKeyUserIdForDevice("sams-phone", baseDir)).toBeNull();
  });

  it("survives a store it did not write", async () => {
    const baseDir = await createTempDir();
    const key = await issueCompanionKey({ userId: "seed-user", deviceId: "sidekick-device-1", baseDir });
    const store = await readStore(baseDir);
    const digest = Object.keys(store)[0];

    await fs.writeFile(
      resolveStorePath(baseDir),
      JSON.stringify({
        [digest]: store[digest],
        "half-a-record": { userId: "seed-user" },
        "not-a-record": "string",
      }),
      "utf8",
    );

    expect(await lookupCompanionKey(key, baseDir)).toEqual({
      userId: "seed-user",
      deviceId: "sidekick-device-1",
    });
    // The malformed neighbors are dropped rather than carried forward.
    expect(Object.keys(await readStore(baseDir))).toEqual([digest]);
  });
});

/**
 * The exchange mints a key for any device id the caller names, before that
 * device has connected. Without a check at redemption, a key for an id nobody
 * ever pairs mints operator bootstrap tokens for ever and shows on no list.
 * A key with no paired device keeps working for a day after it was made, for
 * someone who signed in and came back later, and is refused from then on.
 */
describe("a renewal key and the pairing behind it", () => {
  const MINUTE = 60 * 1000;
  const DAY = 24 * 60 * MINUTE;
  const ISSUED_AT = 1_700_000_000_000;

  async function pair(baseDir: string, deviceId: string): Promise<void> {
    const pending = await requestDevicePairing(
      { deviceId, publicKey: `${deviceId}-public-key`, role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(pending.request.requestId, baseDir);
  }

  async function issue(baseDir: string, deviceId: string): Promise<string> {
    return await issueCompanionKey({ userId: "seed-user", deviceId, baseDir, now: () => ISSUED_AT });
  }

  it("gives an unpaired device a day", () => {
    expect(COMPANION_KEY_UNPAIRED_GRACE_MS).toBe(DAY);
  });

  it("renews a device that is paired, however old the key", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "sidekick-device-1");
    await pair(baseDir, "sidekick-device-1");

    for (const age of [MINUTE, 10 * MINUTE, DAY - 1, DAY, DAY + 1, 90 * DAY, 400 * DAY]) {
      expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + age), `${age}ms old`).toEqual({
        userId: "seed-user",
        deviceId: "sidekick-device-1",
      });
    }
  });

  it("renews a device that has not paired yet, until a day after the key was made", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "not-yet-paired");

    for (const age of [0, MINUTE, 10 * MINUTE, 11 * MINUTE, 6 * 60 * MINUTE, DAY - 1]) {
      expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + age), `${age}ms old`).not.toBeNull();
    }
  });

  it("refuses a device nobody paired from exactly a day on, and does not stamp the refused use", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "an-id-nobody-pairs");
    await pair(baseDir, "some-other-device");

    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + DAY)).toBeNull();
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + DAY + MINUTE)).toBeNull();
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + 16 * DAY)).toBeNull();
    expect(Object.values(await readStore(baseDir))[0]).toMatchObject({
      deviceId: "an-id-nobody-pairs",
      lastUsedAtMs: ISSUED_AT,
    });
  });

  it("renews the moment the device pairs, even after the day", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "slow-to-connect");

    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + 2 * DAY)).toBeNull();
    await pair(baseDir, "slow-to-connect");
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + 2 * DAY + MINUTE)).not.toBeNull();
  });

  it("stops renewing a device whose pairing was removed without taking the key", async () => {
    // Every removal path revokes the key too; this is the second line, for a key
    // a removal missed (a device forgotten by an older build).
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "sidekick-device-1");
    await pair(baseDir, "sidekick-device-1");
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + 2 * DAY)).not.toBeNull();

    await removePairedDevice("sidekick-device-1", baseDir, { revoke: false });
    // Inside the day an unpaired key still renews; past it, it does not.
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + DAY - MINUTE)).not.toBeNull();
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + 2 * DAY + MINUTE)).toBeNull();
  });
});
