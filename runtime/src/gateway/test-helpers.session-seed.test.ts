import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { clearSessionStoreCacheForTest, getSessionEntry, resolveSessionEntryByKey } from "../config/sessions.js";
import { writeSessionStore } from "./test-helpers.js";

/**
 * `writeSessionStore` seeds a session store for a gateway suite. It used to write
 * `sessions.json` and leave the one-time legacy import to publish it, which made
 * the seed consumable: `ensureSessionStoreMigrated` renames the file away on the
 * first read of the path, and the cache reset that followed the write closed the
 * `:memory:` SQLite authority holding the imported rows. A run still settling from
 * the previous test reaches `loadSessionEntry`, which resolves the store from LIVE
 * config, so it landed on the store the current test had just published and ate the
 * seed; the handler then answered `session not found`. That is the v0.3.193 tag
 * battery red (run 33989770615, `sessions.steer accepts dashboard follow-up
 * messages for existing sessions`), and it reproduced here byte for byte with a
 * 50 ms delay injected into that window.
 *
 * These pins hold the seed to the property the suites rely on: once
 * `writeSessionStore` has returned, the entries are in the authoritative store and
 * nothing a concurrent reader does can take them out again.
 */
describe("writeSessionStore seeds the authoritative store", () => {
  let dir: string;
  const sessionKey = "agent:main:dashboard:seed-pin";

  const storePath = () => path.join(dir, "sessions.json");

  const seed = async () => {
    await writeSessionStore({
      storePath: storePath(),
      entries: {
        [sessionKey]: { sessionId: "sess-seed-pin", updatedAt: Date.now() },
      },
    });
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-seed-pin-"));
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the seed is resolvable the moment the call returns", async () => {
    await seed();
    expect(resolveSessionEntryByKey(storePath(), sessionKey)?.entry?.sessionId).toBe("sess-seed-pin");
  });

  test("a concurrent read does not consume the legacy file", async () => {
    await seed();
    // The stray reader: exactly what `loadSessionEntry` reaches on the hot path.
    getSessionEntry(storePath(), sessionKey);
    expect(fs.existsSync(storePath()), "sessions.json was renamed away by a reader").toBe(true);
    expect(fs.existsSync(`${storePath()}.premigration.bak`)).toBe(false);
  });

  test("the seed survives a read followed by a database reset", async () => {
    await seed();
    getSessionEntry(storePath(), sessionKey);
    // Vitest's sessions DB is `:memory:`, so this drops every row. The legacy file
    // must still be there to restore them; when a reader has consumed it, this is
    // the point at which the seed is gone for good.
    clearSessionStoreCacheForTest();
    expect(resolveSessionEntryByKey(storePath(), sessionKey)?.entry?.sessionId).toBe("sess-seed-pin");
  });
});
