import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeSessionsDb,
  dbCountEntries,
  dbGetMeta,
  dbReadEntry,
  migrationMarkerKey,
  setSessionsDbPathForTests,
} from "./sessions-db.js";
import { loadSessionStore, saveSessionStore, updateSessionStoreEntry } from "./store.js";
import type { SessionEntry } from "./types.js";

function agentStorePath(root: string, agentId: string): string {
  const dir = path.join(root, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "sessions.json");
}

function entry(sessionId: string, updatedAt: number, extra: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId, updatedAt, ...extra } as SessionEntry;
}

describe("sessions sqlite store", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sess-db-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("round-trips an entry through the DB", async () => {
    const storePath = agentStorePath(root, "main");
    await saveSessionStore(storePath, { "agent:main:abc": entry("s1", 100) });
    expect(loadSessionStore(storePath)["agent:main:abc"]?.sessionId).toBe("s1");
    expect(dbReadEntry(storePath, "agent:main:abc")?.sessionId).toBe("s1");
  });

  it("updates a single entry as a point write", async () => {
    const storePath = agentStorePath(root, "main");
    await saveSessionStore(storePath, { "agent:main:abc": entry("s1", 100, { inputTokens: 1 }) });
    const updated = await updateSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:abc",
      update: async () => ({ inputTokens: 42 }),
    });
    expect(updated?.inputTokens).toBe(42);
    expect(loadSessionStore(storePath)["agent:main:abc"]?.inputTokens).toBe(42);
  });

  it("returns null when updating a missing entry", async () => {
    const storePath = agentStorePath(root, "main");
    const result = await updateSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:nope",
      update: async () => ({ inputTokens: 1 }),
    });
    expect(result).toBeNull();
  });

  it("isolates entries by agent namespace", async () => {
    const mainStore = agentStorePath(root, "main");
    const otherStore = agentStorePath(root, "other");
    await saveSessionStore(mainStore, { "agent:main:x": entry("m", 1) });
    await saveSessionStore(otherStore, { "agent:other:y": entry("o", 1) });
    expect(Object.keys(loadSessionStore(mainStore))).toEqual(["agent:main:x"]);
    expect(Object.keys(loadSessionStore(otherStore))).toEqual(["agent:other:y"]);
  });

  it("imports a legacy sessions.json once, sets a marker, and backs up the file", async () => {
    const storePath = agentStorePath(root, "main");
    // Pre-seed a legacy file directly, bypassing the store.
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        "agent:main:legacy": { sessionId: "L", updatedAt: 5 },
        "agent:main:two": { sessionId: "T", updatedAt: 6 },
      }),
    );

    // First access triggers the one-time migration.
    const store = loadSessionStore(storePath);
    expect(store["agent:main:legacy"]?.sessionId).toBe("L");
    expect(store["agent:main:two"]?.sessionId).toBe("T");
    expect(dbCountEntries(storePath)).toBe(2);

    // The marker is set and the JSON is renamed to a backup (never deleted).
    expect(dbGetMeta(migrationMarkerKey(storePath))).toBeTruthy();
    expect(fs.existsSync(storePath)).toBe(false);
    expect(fs.existsSync(`${storePath}.premigration.bak`)).toBe(true);

    // A stray sessions.json written after migration is ignored (DB is authority).
    fs.writeFileSync(storePath, JSON.stringify({ "agent:main:stray": { sessionId: "X", updatedAt: 9 } }));
    const after = loadSessionStore(storePath);
    expect(after["agent:main:stray"]).toBeUndefined();
    expect(dbCountEntries(storePath)).toBe(2);
  });

  it("treats a fresh install (no legacy file) as migrated, not an import", async () => {
    const storePath = agentStorePath(root, "main");
    // No file on disk -- first access just stamps the marker.
    expect(loadSessionStore(storePath)).toEqual({});
    expect(dbGetMeta(migrationMarkerKey(storePath))).toBeTruthy();
    await saveSessionStore(storePath, { "agent:main:new": entry("n", 1) });
    expect(loadSessionStore(storePath)["agent:main:new"]?.sessionId).toBe("n");
  });

  it("self-heals a stale 0-byte sessions.db (the k8s root-placeholder case)", async () => {
    const storePath = agentStorePath(root, "main");
    const dbFile = path.join(root, "sessions.db");
    closeSessionsDb();
    // Simulate the placeholder seen on a fresh k8s deploy: a 0-byte, unwritable
    // sessions.db created by a root process before the gateway's user could.
    fs.writeFileSync(dbFile, "");
    try {
      fs.chmodSync(dbFile, 0o444);
    } catch {
      // chmod is a no-op on some platforms; the 0-byte case is still exercised
    }
    // The store must recreate it and work, not fail-open permanently.
    await saveSessionStore(storePath, { "agent:main:x": entry("s", 1) });
    expect(loadSessionStore(storePath)["agent:main:x"]?.sessionId).toBe("s");
    expect(fs.statSync(dbFile).size).toBeGreaterThan(0);
  });
});
