import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "./types.js";

vi.mock("../config.js", () => ({
  loadConfig: vi.fn(),
}));

let loadConfig: typeof import("../config.js").loadConfig;
let clearSessionStoreCacheForTest: typeof import("./store.js").clearSessionStoreCacheForTest;
let loadSessionStore: typeof import("./store.js").loadSessionStore;
let saveSessionStore: typeof import("./store.js").saveSessionStore;
let updateSessionStore: typeof import("./store.js").updateSessionStore;

describe("session-store maintenance safety", () => {
  let testDir = "";
  let storePath = "";

  beforeEach(async () => {
    vi.resetModules();
    ({ loadConfig } = await import("../config.js"));
    ({
      clearSessionStoreCacheForTest,
      loadSessionStore,
      saveSessionStore,
      updateSessionStore,
    } = await import("./store.js"));
    vi.mocked(loadConfig).mockReturnValue({
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "1d",
          maxEntries: 1,
          resetArchiveRetention: "1d",
          maxDiskBytes: 200,
          highWaterBytes: 100,
        },
      },
    });
    testDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "easy-maintenance-safety-"),
    );
    storePath = path.join(testDir, "sessions.json");
    clearSessionStoreCacheForTest();
  });

  afterEach(async () => {
    clearSessionStoreCacheForTest();
    vi.restoreAllMocks();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it("treats configured enforce mode as diagnostic and retains every chat generation", async () => {
    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      stale: {
        sessionId: "stale-session",
        updatedAt: now - 30 * 24 * 60 * 60 * 1000,
      },
      fresh: { sessionId: "fresh-session", updatedAt: now },
    };
    const staleTranscript = path.join(testDir, "stale-session.jsonl");
    const freshTranscript = path.join(testDir, "fresh-session.jsonl");
    const oldArchive = path.join(
      testDir,
      "older.jsonl.deleted.2020-01-01T00-00-00.000Z",
    );
    await fs.writeFile(staleTranscript, "s".repeat(300), "utf8");
    await fs.writeFile(freshTranscript, "f".repeat(300), "utf8");
    await fs.writeFile(oldArchive, "a".repeat(300), "utf8");
    const reports: Array<{ mode: string; pruned: number; capped: number }> = [];

    await saveSessionStore(storePath, store, {
      onMaintenanceApplied: (report) => {
        reports.push(report);
      },
    });

    const loaded = loadSessionStore(storePath, "test");
    expect(Object.keys(loaded).toSorted()).toEqual(["fresh", "stale"]);
    await expect(fs.stat(staleTranscript)).resolves.toBeDefined();
    await expect(fs.stat(freshTranscript)).resolves.toBeDefined();
    await expect(fs.stat(oldArchive)).resolves.toBeDefined();
    expect(reports).toEqual([
      expect.objectContaining({ mode: "warn", pruned: 0, capped: 0 }),
    ]);
  });

  it("cannot prune existing chats during an unrelated updateSessionStore write", async () => {
    const now = Date.now();
    await saveSessionStore(
      storePath,
      {
        old: {
          sessionId: "old-session",
          updatedAt: now - 30 * 24 * 60 * 60 * 1000,
        },
        recent: { sessionId: "recent-session", updatedAt: now },
      },
      { skipMaintenance: true },
    );

    await updateSessionStore(storePath, "test", (store) => {
      store.added = { sessionId: "added-session", updatedAt: now + 1 };
    });

    expect(Object.keys(loadSessionStore(storePath, "test")).toSorted()).toEqual(
      ["added", "old", "recent"],
    );
  });
});
