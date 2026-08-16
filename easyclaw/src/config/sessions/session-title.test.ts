import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  importChats,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { setSessionTitleCacheWriteOverrideForTest } from "../../chat-catalog/title-cache.js";
import { SessionStore } from "./session-store.js";
import {
  dbImportTitleIfUntouched,
  dbUpsertEntry,
  setSessionsDbPathForTests,
} from "./sessions-db.js";
import { clearSessionStoreCacheForTest, reconcileSessionTitleCacheBatch } from "./store.js";
import type { SessionEntry } from "./types.js";

function sessionEntry(sessionId: string, updatedAt: number): SessionEntry {
  return { sessionId, updatedAt } as SessionEntry;
}

describe("sessions.db title authority", () => {
  let root: string;
  let storePath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "session-title-authority-"));
    storePath = path.join(root, "agents", "main", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
  });

  afterEach(() => {
    setSessionTitleCacheWriteOverrideForTest(null);
    delete (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("easy.session-index.updated.publisher")
    ];
    clearSessionStoreCacheForTest();
    setSessionsDbPathForTests(null);
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("survives a stale run-end blob persist without changing recency on rename", async () => {
    const key = "agent:main:chat-a";
    const newerKey = "agent:main:chat-b";
    await SessionStore.upsert(storePath, key, sessionEntry("sid-a", 100));
    await SessionStore.upsert(storePath, newerKey, sessionEntry("sid-b", 200));

    const staleRunSnapshot = { ...SessionStore.get(storePath, key)! };
    const changed = await SessionStore.setTitle(storePath, key, "Saved name", "user");

    expect(changed.state).toBe("changed");
    expect(SessionStore.getUpdatedAt(storePath, key)).toBe(100);
    expect(SessionStore.list(storePath).map((row) => row.sessionKey)).toEqual([newerKey, key]);

    await SessionStore.upsert(storePath, key, { ...staleRunSnapshot, updatedAt: 300 });

    expect(SessionStore.get(storePath, key)).toMatchObject({
      title: "Saved name",
      titleSource: "user",
      updatedAt: 300,
    });
  });

  it("enforces positive provenance, auto at-most-once and blank user clears", async () => {
    const key = "agent:main:provenance";
    await SessionStore.upsert(storePath, key, sessionEntry("sid", 10));

    expect((await SessionStore.setTitle(storePath, key, "Derived", "derived")).state).toBe(
      "changed",
    );
    expect((await SessionStore.setTitle(storePath, key, "System", "system")).state).toBe("changed");
    expect((await SessionStore.setTitle(storePath, key, "Automatic", "auto")).state).toBe(
      "changed",
    );
    expect((await SessionStore.setTitle(storePath, key, "Second auto", "auto")).state).toBe(
      "unchanged",
    );
    expect((await SessionStore.setTitle(storePath, key, "Derived again", "derived")).state).toBe(
      "unchanged",
    );
    expect((await SessionStore.setTitle(storePath, key, "Human", "user")).state).toBe("changed");
    expect((await SessionStore.setTitle(storePath, key, "Machine", "system")).state).toBe(
      "unchanged",
    );

    expect((await SessionStore.setTitle(storePath, key, "  ", "user")).state).toBe("changed");
    expect(SessionStore.get(storePath, key)).toMatchObject({
      title: null,
      titleSource: null,
      titleUpdatedAt: expect.any(String),
    });
    expect((await SessionStore.setTitle(storePath, key, "Fresh", "derived")).state).toBe("changed");
  });

  it("protects an imported title with unknown provenance", async () => {
    const key = "agent:main:legacy";
    await SessionStore.upsert(storePath, key, sessionEntry("sid", 10));
    dbImportTitleIfUntouched({
      storePath,
      sessionKey: key,
      title: "Legacy human title",
      titleSource: null,
    });

    expect((await SessionStore.setTitle(storePath, key, "Machine", "system")).state).toBe(
      "unchanged",
    );
    expect(SessionStore.get(storePath, key)).toMatchObject({
      title: "Legacy human title",
      titleSource: null,
    });
    expect((await SessionStore.setTitle(storePath, key, "Confirmed", "user")).state).toBe(
      "changed",
    );
  });

  it("rolls authority back exactly when the cache mirror fails", async () => {
    const key = "agent:main:rollback";
    await SessionStore.upsert(storePath, key, sessionEntry("sid", 10));
    await SessionStore.setTitle(storePath, key, "Before", "derived");
    const before = SessionStore.get(storePath, key);
    setSessionTitleCacheWriteOverrideForTest(() => {
      throw new Error("injected mirror failure");
    });

    await expect(SessionStore.setTitle(storePath, key, "After", "user")).rejects.toThrow(
      "injected mirror failure",
    );
    expect(SessionStore.get(storePath, key)).toMatchObject({
      title: before?.title,
      titleSource: before?.titleSource,
      titleUpdatedAt: before?.titleUpdatedAt,
    });
  });

  it("mirrors pinned labels, preserves catalog recency and publishes only real changes", async () => {
    const key = "agent:main:pinned";
    await SessionStore.upsert(storePath, key, sessionEntry("sid", 10));
    importChats([
      {
        sessionKey: key,
        sessionId: "sid",
        agentId: "main",
        title: "Old",
        titleSource: "derived",
        isPinned: true,
        pinLabel: "Old",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    ]);
    const publish = vi.fn();
    (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("easy.session-index.updated.publisher")
    ] = publish;

    await SessionStore.setTitle(storePath, key, "Pinned human", "user");
    await SessionStore.setTitle(storePath, key, "Refused machine", "system");

    const row = getChatCatalogDb()
      .prepare(
        `SELECT title, titleSource, pinLabel, updatedAt FROM session_index WHERE sessionKey = ?`,
      )
      .get(key);
    expect(row).toMatchObject({
      title: "Pinned human",
      titleSource: "user",
      pinLabel: "Pinned human",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(publish).toHaveBeenCalledTimes(1);
    // The sidebar patches folder rows in place from this payload; without the
    // title the event can only trigger a refetch that skips cached folder pages.
    expect(publish).toHaveBeenCalledWith(key, {
      action: "title",
      title: "Pinned human",
      titleSource: "user",
    });
  });

  it("copies legacy cache titles once and reconciles existing cache rows in bounded slices", () => {
    const key = "agent:main:migrated";
    dbUpsertEntry(storePath, key, sessionEntry("sid", 10));
    importChats([
      {
        sessionKey: key,
        sessionId: "sid",
        agentId: "main",
        title: "Imported unknown",
        titleSource: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    ]);

    expect(SessionStore.get(storePath, key)).toMatchObject({
      title: "Imported unknown",
      titleSource: null,
    });
    getChatCatalogDb()
      .prepare(
        `UPDATE session_index SET title = 'Stale', titleSource = 'system' WHERE sessionKey = ?`,
      )
      .run(key);

    const result = reconcileSessionTitleCacheBatch(storePath, 1);
    const row = getChatCatalogDb()
      .prepare(`SELECT title, titleSource, updatedAt FROM session_index WHERE sessionKey = ?`)
      .get(key);
    expect(result).toMatchObject({ processed: 1, cursor: expect.any(Number) });
    expect(row).toMatchObject({
      title: "Imported unknown",
      titleSource: null,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
  });
});
