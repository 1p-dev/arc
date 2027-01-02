import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { resolveCanonicalGatewayDeviceIdentity } from "./canonical-gateway-device.js";
import {
  COMPANION_KEY_PREFIX,
  COMPANION_KEY_UNPAIRED_GRACE_MS,
  companionKeyUserIdForDevice,
  issueCompanionKey,
  lookupCompanionKey,
  revokeCompanionKey,
  revokeCompanionKeysForDevice,
} from "./companion-keys.js";
import {
  approveDevicePairing,
  markDevicePairingConnected,
  removePairedDevice,
  requestDevicePairing,
  revokeDeviceToken,
} from "./device-pairing.js";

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

  it("refuses reserved gateway, revoked, non-companion, and other-user paired devices", async () => {
    const baseDir = await createTempDir();
    const canonical = resolveCanonicalGatewayDeviceIdentity(baseDir);
    await expect(issueCompanionKey({ userId: "seed-user", deviceId: canonical.deviceId, baseDir })).rejects.toThrow();

    // A browser Control UI (operator-only, non-companion) cannot hold a renewal key.
    const browserPending = await requestDevicePairing(
      {
        deviceId: "browser-tab-1",
        publicKey: "browser-tab-1-key",
        clientId: "player-one-control-ui",
        role: "operator",
        scopes: ["operator.admin"],
      },
      baseDir,
    );
    await approveDevicePairing(browserPending.request.requestId, baseDir);
    await markDevicePairingConnected("browser-tab-1", undefined, baseDir, { signedInUserId: "seed-user" });
    await expect(issueCompanionKey({ userId: "seed-user", deviceId: "browser-tab-1", baseDir })).rejects.toThrow();

    // A revoked device cannot receive a renewal key.
    const revokedPending = await requestDevicePairing(
      { deviceId: "revoked-node", publicKey: "revoked-node-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(revokedPending.request.requestId, baseDir);
    await removePairedDevice("revoked-node", baseDir, { revoke: true });
    await expect(issueCompanionKey({ userId: "seed-user", deviceId: "revoked-node", baseDir })).rejects.toThrow();

    // Another user's paired companion cannot be taken over, and its existing key stays intact.
    const annPending = await requestDevicePairing(
      { deviceId: "ann-pc", publicKey: "ann-pc-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(annPending.request.requestId, baseDir);
    await markDevicePairingConnected("ann-pc", undefined, baseDir, { signedInUserId: "ann" });
    const annKey = await issueCompanionKey({ userId: "ann", deviceId: "ann-pc", baseDir });
    await expect(issueCompanionKey({ userId: "bob", deviceId: "ann-pc", baseDir })).rejects.toThrow();
    expect(await lookupCompanionKey(annKey, baseDir)).toEqual({ userId: "ann", deviceId: "ann-pc" });

    // A legacy paired companion (no signedInUserId on the pairing row) that already holds a user's key
    // cannot be overwritten by a different user either, while its own user can re-sign in.
    const legacyPending = await requestDevicePairing(
      { deviceId: "legacy-ann-pc", publicKey: "legacy-ann-pc-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(legacyPending.request.requestId, baseDir);
    const legacyAnnKey = await issueCompanionKey({ userId: "ann", deviceId: "legacy-ann-pc", baseDir });
    await expect(issueCompanionKey({ userId: "bob", deviceId: "legacy-ann-pc", baseDir })).rejects.toThrow();
    expect(await lookupCompanionKey(legacyAnnKey, baseDir)).toEqual({ userId: "ann", deviceId: "legacy-ann-pc" });
    const legacyRenewed = await issueCompanionKey({ userId: "ann", deviceId: "legacy-ann-pc", baseDir });
    expect(await lookupCompanionKey(legacyRenewed, baseDir)).toEqual({ userId: "ann", deviceId: "legacy-ann-pc" });

    // A paired Sidekick mobile app belonging to the same user remains eligible.
    const phonePending = await requestDevicePairing(
      {
        deviceId: "ann-phone",
        publicKey: "ann-phone-key",
        clientId: "player-one-ios",
        role: "operator",
        scopes: ["operator.admin"],
      },
      baseDir,
    );
    await approveDevicePairing(phonePending.request.requestId, baseDir);
    await markDevicePairingConnected("ann-phone", undefined, baseDir, { signedInUserId: "ann" });
    const phoneKey = await issueCompanionKey({ userId: "ann", deviceId: "ann-phone", baseDir });
    expect(await lookupCompanionKey(phoneKey, baseDir)).toEqual({ userId: "ann", deviceId: "ann-phone" });
    await expect(issueCompanionKey({ userId: "bob", deviceId: "ann-phone", baseDir })).rejects.toThrow();

    // A previously issued key is also refused on lookup once its device is denylisted or belongs to another user.
    await revokeDeviceToken({ deviceId: "ann-phone", role: "operator", baseDir });
    expect(await lookupCompanionKey(phoneKey, baseDir)).toBeNull();
    await markDevicePairingConnected("ann-pc", undefined, baseDir, { signedInUserId: "bob" });
    expect(await lookupCompanionKey(annKey, baseDir)).toBeNull();
  });
});

/**
 * The exchange mints a key for the companion's device id before that device has
 * connected. An unpaired device may renew only while within the initial
 * ten-minute pairing window (`COMPANION_KEY_UNPAIRED_GRACE_MS`); after that the
 * pairing must exist.
 */
describe("a renewal key and the pairing behind it", () => {
  const MINUTE = 60 * 1000;
  const GRACE = 10 * MINUTE;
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

  it("gives an unpaired device ten minutes to finish pairing", () => {
    expect(COMPANION_KEY_UNPAIRED_GRACE_MS).toBe(GRACE);
  });

  it("renews a device that is paired, however old the key", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "sidekick-device-1");
    await pair(baseDir, "sidekick-device-1");

    for (const age of [MINUTE, GRACE - 1, GRACE, GRACE + 1, DAY, 90 * DAY, 400 * DAY]) {
      const at = () => ISSUED_AT + age;
      expect(await lookupCompanionKey(key, baseDir, at), `${age}ms old`).toEqual({
        userId: "seed-user",
        deviceId: "sidekick-device-1",
      });
    }
  });

  it("renews an unpaired device within ten minutes while pairing settles", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "not-yet-paired");

    for (const age of [0, MINUTE, 5 * MINUTE, GRACE - 1]) {
      const at = () => ISSUED_AT + age;
      expect(await lookupCompanionKey(key, baseDir, at), `${age}ms old`).not.toBeNull();
    }
  });

  it("refuses an unpaired device from exactly ten minutes on, without stamping the refused use", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "an-id-nobody-pairs");
    await pair(baseDir, "some-other-device");

    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + GRACE)).toBeNull();
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + GRACE + MINUTE)).toBeNull();
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + DAY)).toBeNull();
    expect(Object.values(await readStore(baseDir))[0]).toMatchObject({
      deviceId: "an-id-nobody-pairs",
      lastUsedAtMs: ISSUED_AT,
    });
  });

  it("renews the moment the device pairs, even after ten minutes", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "slow-to-connect");

    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + GRACE + MINUTE)).toBeNull();
    await pair(baseDir, "slow-to-connect");
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + GRACE + 2 * MINUTE)).not.toBeNull();
  });

  it("stops renewing after ten minutes when a pairing is removed without taking the key", async () => {
    // Every removal path revokes the key too; this is the second line, for a key
    // a removal missed (a device forgotten by an older build).
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "sidekick-device-1");
    await pair(baseDir, "sidekick-device-1");
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + DAY)).not.toBeNull();

    await removePairedDevice("sidekick-device-1", baseDir, { revoke: false });
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + GRACE - MINUTE)).not.toBeNull();
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + GRACE + MINUTE)).toBeNull();
  });

  it("persists signInMethod on renewal keys and omits it on legacy records without one", async () => {
    const baseDir = await createTempDir();
    const key = await issueCompanionKey({
      userId: "seed-user",
      deviceId: "sidekick-browser-1",
      signInMethod: "extension-page",
      baseDir,
      now: () => ISSUED_AT,
    });
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + MINUTE)).toEqual({
      userId: "seed-user",
      deviceId: "sidekick-browser-1",
      signInMethod: "extension-page",
    });

    const legacy = await issueCompanionKey({
      userId: "seed-user",
      deviceId: "sidekick-legacy-1",
      baseDir,
      now: () => ISSUED_AT,
    });
    expect(await lookupCompanionKey(legacy, baseDir, () => ISSUED_AT + MINUTE)).toEqual({
      userId: "seed-user",
      deviceId: "sidekick-legacy-1",
    });
  });

  it("refuses a leftover renewal key once its device is revoked even within the grace window", async () => {
    const baseDir = await createTempDir();
    await pair(baseDir, "sidekick-revoked-leftover");
    const key = await issue(baseDir, "sidekick-revoked-leftover");
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + MINUTE)).not.toBeNull();

    await removePairedDevice("sidekick-revoked-leftover", baseDir, { revoke: true });
    expect(Object.keys(await readStore(baseDir))).toHaveLength(1);
    expect(await lookupCompanionKey(key, baseDir, () => ISSUED_AT + MINUTE)).toBeNull();
  });

  it("propagates a lasting read error on companion-keys.json without overwriting disk", async () => {
    const baseDir = await createTempDir();
    const key = await issue(baseDir, "sidekick-unreadable");
    const storePath = resolveStorePath(baseDir);
    const before = await fs.readFile(storePath, "utf8");

    const originalReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === storePath) {
        const err = new Error(`EACCES: ${storePath}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        err.path = storePath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fs.readFile);

    try {
      await expect(lookupCompanionKey(key, baseDir, () => ISSUED_AT + MINUTE)).rejects.toMatchObject({
        code: "EACCES",
      });
      await expect(issueCompanionKey({ userId: "seed-user", deviceId: "other-device", baseDir })).rejects.toMatchObject(
        { code: "EACCES" },
      );
    } finally {
      readSpy.mockRestore();
    }
    expect(await fs.readFile(storePath, "utf8")).toBe(before);
  });
});
