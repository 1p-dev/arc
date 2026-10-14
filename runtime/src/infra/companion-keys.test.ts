import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import {
  COMPANION_KEY_PREFIX,
  issueCompanionKey,
  lookupCompanionKey,
  revokeCompanionKey,
  revokeCompanionKeysForDevice,
} from "./companion-keys.js";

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
