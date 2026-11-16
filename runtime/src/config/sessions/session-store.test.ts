import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { SessionStore } from "./session-store.js";
import { closeSessionsDb, dbSetTitle, setSessionsDbPathForTests } from "./sessions-db.js";
import { getActiveSessionMaintenanceWarning } from "./store-maintenance.js";
import { countSessionEntriesNewerThan } from "./store.js";
import type { SessionEntry } from "./types.js";

function agentStorePath(root: string, agentId: string): string {
  const dir = path.join(root, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "sessions.json");
}

function entry(sessionId: string, updatedAt: number, extra: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId, updatedAt, ...extra } as SessionEntry;
}

describe("SessionStore provider", () => {
  let root: string;
  let storePath: string;
  let databasePath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sess-provider-"));
    databasePath = path.join(root, "sessions.db");
    setSessionsDbPathForTests(databasePath);
    storePath = agentStorePath(root, "main");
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

  it("upserts and point-reads a single entry", async () => {
    await SessionStore.upsert(storePath, "agent:main:abc", entry("s1", 100));
    expect(SessionStore.get(storePath, "agent:main:abc")?.sessionId).toBe("s1");
    expect(SessionStore.getUpdatedAt(storePath, "agent:main:abc")).toBe(100);
    expect(SessionStore.get(storePath, "agent:main:missing")).toBeUndefined();
  });

  it("read-modify-writes via update and reports count", async () => {
    await SessionStore.upsert(storePath, "agent:main:abc", entry("s1", 100, { inputTokens: 1 }));
    const updated = await SessionStore.update(storePath, "agent:main:abc", async () => ({
      inputTokens: 42,
    }));
    expect(updated?.inputTokens).toBe(42);
    expect(SessionStore.count(storePath)).toBe(1);
  });

  it("lists newest-first, paginates, and streams every entry", async () => {
    for (let i = 0; i < 5; i++) {
      await SessionStore.upsert(storePath, `agent:main:s${i}`, entry(`s${i}`, i * 10));
    }
    const recent = SessionStore.list(storePath, { limit: 2 });
    expect(recent.map((r) => r.entry.sessionId)).toEqual(["s4", "s3"]);

    const page2 = SessionStore.list(storePath, { limit: 2, offset: 2 });
    expect(page2.map((r) => r.entry.sessionId)).toEqual(["s2", "s1"]);

    const oldestFirst = SessionStore.list(storePath, {
      order: "oldest",
      limit: 1,
    });
    expect(oldestFirst[0]?.entry.sessionId).toBe("s0");

    const seen: string[] = [];
    SessionStore.forEach(
      storePath,
      (row) => {
        seen.push(row.entry.sessionId);
      },
      { batchSize: 2 },
    );
    expect(seen.toSorted()).toEqual(["s0", "s1", "s2", "s3", "s4"]);
  });

  it("reports corrupt rows strictly, advances raw pages past them, and deletes by exact CAS", async () => {
    await SessionStore.upsert(storePath, "agent:main:valid-a", entry("valid-a", 1));
    await SessionStore.upsert(storePath, "agent:main:corrupt", entry("corrupt", 2));
    await SessionStore.upsert(storePath, "agent:main:valid-b", entry("valid-b", 3));
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database
      .prepare(
        `UPDATE sessions SET data_json = ?
          WHERE agent_id = ? AND session_key = ?`,
      )
      .run("[]", "main", "agent:main:corrupt");
    database.close();

    const strict = SessionStore.getStrict(storePath, "agent:main:corrupt");
    expect(strict).toMatchObject({ state: "corrupt", updatedAt: 2 });
    if (strict.state !== "corrupt") {
      throw new Error("expected corrupt row");
    }
    const page = SessionStore.listPage(storePath, {
      order: "oldest",
      limit: 2,
    });
    expect(page.scanned).toBe(2);
    expect(page.rows.map((row) => row.sessionKey)).toEqual(["agent:main:valid-a"]);
    expect(page.corruptRows.map((row) => row.sessionKey)).toEqual(["agent:main:corrupt"]);
    const streamed: string[] = [];
    SessionStore.forEach(
      storePath,
      (row) => {
        streamed.push(row.sessionKey);
      },
      { batchSize: 2, order: "oldest" },
    );
    expect(streamed).toEqual(["agent:main:valid-a", "agent:main:valid-b"]);
    expect(
      await SessionStore.deleteCorrupt(storePath, "agent:main:corrupt", {
        updatedAt: strict.updatedAt,
        identity: "stale-identity",
      }),
    ).toBe("conflict");
    expect(
      await SessionStore.deleteCorrupt(storePath, "agent:main:corrupt", {
        updatedAt: strict.updatedAt,
        identity: strict.identity,
      }),
    ).toBe("deleted");
    expect(SessionStore.getStrict(storePath, "agent:main:corrupt")).toEqual({
      state: "missing",
    });
  });

  it("keeps an entry whose title a person gave it when the delete asks, and reads a corrupt row's title (#10)", async () => {
    await SessionStore.upsert(storePath, "agent:main:titled", entry("titled", 1));
    await SessionStore.upsert(storePath, "agent:main:auto", entry("auto", 1));
    await SessionStore.upsert(storePath, "agent:main:corrupt-titled", entry("corrupt-titled", 2));
    dbSetTitle({ storePath, sessionKey: "agent:main:titled", title: "Mine", source: "user" });
    dbSetTitle({ storePath, sessionKey: "agent:main:auto", title: "Generated", source: "auto" });
    dbSetTitle({ storePath, sessionKey: "agent:main:corrupt-titled", title: "Mine", source: "user" });
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database
      .prepare(`UPDATE sessions SET data_json = ? WHERE agent_id = ? AND session_key = ?`)
      .run("[]", "main", "agent:main:corrupt-titled");
    database.close();

    // The title columns sit outside data_json, so a corrupt row's still read.
    const strict = SessionStore.getStrict(storePath, "agent:main:corrupt-titled");
    expect(strict).toMatchObject({ state: "corrupt", titleSource: "user" });
    if (strict.state !== "corrupt") {
      throw new Error("expected corrupt row");
    }
    expect(SessionStore.listPage(storePath, { order: "oldest", limit: 10 }).corruptRows).toEqual([
      expect.objectContaining({ sessionKey: "agent:main:corrupt-titled", titleSource: "user" }),
    ]);
    const corrupt = { updatedAt: strict.updatedAt, identity: strict.identity };
    expect(
      await SessionStore.deleteIfSessionId(storePath, "agent:main:titled", "titled", { keepUserTitle: true }),
    ).toBe("conflict");
    expect(await SessionStore.deleteIfSessionId(storePath, "agent:main:auto", "auto", { keepUserTitle: true })).toBe(
      "deleted",
    );
    expect(
      await SessionStore.deleteCorrupt(storePath, "agent:main:corrupt-titled", { ...corrupt, keepUserTitle: true }),
    ).toBe("conflict");
    expect(SessionStore.getStrict(storePath, "agent:main:titled")).toMatchObject({
      state: "found",
      entry: { titleSource: "user" },
    });
    // Not asked, a person's title is no conflict.
    expect(await SessionStore.deleteIfSessionId(storePath, "agent:main:titled", "titled")).toBe("deleted");
    expect(await SessionStore.deleteCorrupt(storePath, "agent:main:corrupt-titled", corrupt)).toBe("deleted");
  });

  it("puts a deleted entry back with its title columns, and leaves a key that has an entry again alone (#10)", async () => {
    await SessionStore.upsert(storePath, "agent:main:titled", entry("titled", 1));
    await SessionStore.upsert(storePath, "agent:main:taken", entry("taken", 1));
    const titledAt = "2026-10-18T00:00:00.000Z";
    for (const sessionKey of ["agent:main:titled", "agent:main:taken"]) {
      dbSetTitle({ storePath, sessionKey, title: "Generated", source: "auto", timestamp: titledAt });
    }
    const titled = SessionStore.get(storePath, "agent:main:titled")!;
    const taken = SessionStore.get(storePath, "agent:main:taken")!;
    expect(await SessionStore.deleteIfSessionId(storePath, "agent:main:titled", "titled")).toBe("deleted");
    expect(await SessionStore.deleteIfSessionId(storePath, "agent:main:taken", "taken")).toBe("deleted");
    // The second key is written again before the restore comes.
    await SessionStore.upsert(storePath, "agent:main:taken", entry("newer", 2));

    await SessionStore.restoreIfAbsent(storePath, "agent:main:titled", titled);
    await SessionStore.restoreIfAbsent(storePath, "agent:main:taken", taken);

    expect(SessionStore.getStrict(storePath, "agent:main:titled")).toMatchObject({
      state: "found",
      entry: { sessionId: "titled", title: "Generated", titleSource: "auto", titleUpdatedAt: titledAt },
    });
    expect(SessionStore.getStrict(storePath, "agent:main:taken")).toMatchObject({
      state: "found",
      entry: { sessionId: "newer", title: null, titleSource: null, titleUpdatedAt: null },
    });
  });

  it("stops a stream early when the callback returns false", async () => {
    for (let i = 0; i < 5; i++) {
      await SessionStore.upsert(storePath, `agent:main:s${i}`, entry(`s${i}`, i));
    }
    let count = 0;
    SessionStore.forEach(
      storePath,
      () => {
        count += 1;
        return count < 2; // stop after the second row
      },
      { batchSize: 10 },
    );
    expect(count).toBe(2);
  });

  it("deletes entries by key", async () => {
    await SessionStore.upsert(storePath, "agent:main:a", entry("a", 1));
    await SessionStore.upsert(storePath, "agent:main:b", entry("b", 2));
    const removed = await SessionStore.delete(storePath, ["agent:main:a"]);
    expect(removed).toBe(1);
    expect(SessionStore.get(storePath, "agent:main:a")).toBeUndefined();
    expect(SessionStore.get(storePath, "agent:main:b")?.sessionId).toBe("b");
  });

  it("deletes only the expected session generation", async () => {
    const key = "agent:main:guarded-delete";
    await SessionStore.upsert(storePath, key, entry("generation-two", 2));

    expect(await SessionStore.deleteIfSessionId(storePath, key, "generation-one")).toBe("conflict");
    expect(SessionStore.get(storePath, key)?.sessionId).toBe("generation-two");
    expect(await SessionStore.deleteIfSessionId(storePath, key, "generation-two")).toBe("deleted");
    expect(await SessionStore.deleteIfSessionId(storePath, key, "generation-two")).toBe("missing");
  });

  it("preserves an expected generation when its retention identity changed", async () => {
    const key = "agent:main:guarded-retention-delete";
    await SessionStore.upsert(storePath, key, {
      sessionId: "generation-one",
      updatedAt: 2,
      sessionFile: "/sessions/generation-one.jsonl",
    });

    expect(
      await SessionStore.deleteIfSessionId(storePath, key, "generation-one", {
        expectedUpdatedAt: 1,
        expectedSessionFile: "/sessions/generation-one.jsonl",
      }),
    ).toBe("conflict");
    expect(
      await SessionStore.deleteIfSessionId(storePath, key, "generation-one", {
        expectedUpdatedAt: 2,
        expectedSessionFile: "/sessions/other.jsonl",
      }),
    ).toBe("conflict");
    expect(SessionStore.get(storePath, key)?.sessionId).toBe("generation-one");
    expect(
      await SessionStore.deleteIfSessionId(storePath, key, "generation-one", {
        expectedUpdatedAt: 2,
        expectedSessionFile: "/sessions/generation-one.jsonl",
      }),
    ).toBe("deleted");
  });

  it("holds competing writers until a failed commit check restores the previous store", async () => {
    const key = "agent:main:commit-rollback-race";
    await SessionStore.upsert(storePath, key, entry("generation-one", 1));
    let competingWrite: Promise<SessionEntry | null> | undefined;
    let competingWriterSessionId: string | undefined;

    await expect(
      SessionStore.updateWithCommit({
        storePath,
        caller: "test",
        mutate: (store) => {
          store[key] = entry("generation-two", 2);
          return store[key];
        },
        commit: () => {
          competingWrite = SessionStore.update(storePath, key, async (current) => {
            competingWriterSessionId = current.sessionId;
            return { label: "competing writer ran after rollback" };
          });
          throw new Error("commit check failed");
        },
      }),
    ).rejects.toThrow("commit check failed");

    await competingWrite;
    expect(competingWriterSessionId).toBe("generation-one");
    expect(SessionStore.get(storePath, key)).toMatchObject({
      sessionId: "generation-one",
      label: "competing writer ran after rollback",
    });
  });

  it("point-commits one generation and restores its previous row on refusal", async () => {
    const key = "agent:main:point-commit-rollback";
    await SessionStore.upsert(storePath, key, entry("generation-one", 1, { label: "before" }));
    let observedDuringCommit: string | undefined;

    await expect(
      SessionStore.mutateWithCommit({
        storePath,
        sessionKey: key,
        mutate: (existing) => ({
          ...existing,
          sessionId: "generation-two",
          updatedAt: 2,
          label: "during",
        }),
        commit: (current, previous) => {
          observedDuringCommit = current?.sessionId;
          expect(previous).toMatchObject({
            sessionId: "generation-one",
            label: "before",
          });
          throw new Error("catalogue conflict");
        },
      }),
    ).rejects.toThrow("catalogue conflict");

    expect(observedDuringCommit).toBe("generation-two");
    expect(SessionStore.get(storePath, key)).toMatchObject({
      sessionId: "generation-one",
      updatedAt: 1,
      label: "before",
    });
  });

  it("removes a newly-created point claim when its commit is refused", async () => {
    const key = "agent:main:new-point-commit-rollback";

    await expect(
      SessionStore.mutateWithCommit({
        storePath,
        sessionKey: key,
        mutate: () => entry("new-generation", 1),
        commit: () => {
          throw new Error("catalogue conflict");
        },
      }),
    ).rejects.toThrow("catalogue conflict");

    expect(SessionStore.get(storePath, key)).toBeUndefined();
  });

  // SAFETY GATE for the passthrough reaper: deletes are namespaced by the
  // agent derived from `storePath` (DELETE ... WHERE agent_id = ? AND
  // session_key = ?), so deleting on one agent's store can NEVER remove
  // another agent's row -- even when both agents hold the identical key. The
  // reaper relies on this to reap ONLY `passthrough` and never a real chat.
  it("delete is agent-scoped: never crosses into another agent's rows", async () => {
    const passthroughPath = agentStorePath(root, "passthrough");
    const mainPath = agentStorePath(root, "main");
    const otherPath = agentStorePath(root, "support");

    // Identical key spelling in all three agent namespaces, all old enough to
    // be "expired" by any retention window.
    const sharedKey = "agent:x:shared";
    await SessionStore.upsert(passthroughPath, sharedKey, entry("pt", 1));
    await SessionStore.upsert(mainPath, sharedKey, entry("mn", 1));
    await SessionStore.upsert(otherPath, sharedKey, entry("ot", 1));
    // A second, also-old main row to stand in for a real conversation.
    await SessionStore.upsert(mainPath, "agent:main:realchat", entry("real", 1));

    // Reap on the PASSTHROUGH store only.
    const removed = await SessionStore.delete(passthroughPath, [sharedKey]);

    expect(removed).toBe(1);
    // Passthrough row is gone...
    expect(SessionStore.get(passthroughPath, sharedKey)).toBeUndefined();
    // ...but the same-keyed main and support rows survive untouched.
    expect(SessionStore.get(mainPath, sharedKey)?.sessionId).toBe("mn");
    expect(SessionStore.get(otherPath, sharedKey)?.sessionId).toBe("ot");
    expect(SessionStore.get(mainPath, "agent:main:realchat")?.sessionId).toBe("real");
    expect(SessionStore.count(mainPath)).toBe(2);
    expect(SessionStore.count(otherPath)).toBe(1);
  });

  // B1: a point read must return the same migrated shape the whole-map read did.
  it("migrates legacy field names on a point read", async () => {
    const legacy = {
      ...entry("s1", 1),
      provider: "telegram",
      lastProvider: "slack",
      room: "group:1",
    } as unknown as SessionEntry;
    await SessionStore.upsert(storePath, "agent:main:legacy", legacy);

    const got = SessionStore.get(storePath, "agent:main:legacy") as
      | (SessionEntry & Record<string, unknown>)
      | undefined;
    expect(got?.channel).toBe("telegram");
    expect(got?.lastChannel).toBe("slack");
    expect(got?.groupChannel).toBe("group:1");
    expect(got?.provider).toBeUndefined();
    expect(got?.lastProvider).toBeUndefined();
    expect(got?.room).toBeUndefined();
  });

  it("getMany point-reads a bounded set, normalises case, and omits misses", async () => {
    await SessionStore.upsert(storePath, "agent:main:abc", entry("a", 1));
    await SessionStore.upsert(storePath, "agent:main:def", entry("d", 2));

    const found = SessionStore.getMany(storePath, [
      "agent:main:ABC", // mixed case -> normalises to the stored row
      "agent:main:def",
      "agent:main:missing",
    ]);
    expect(found.size).toBe(2);
    // Keyed by the ORIGINAL requested key.
    expect(found.get("agent:main:ABC")?.sessionId).toBe("a");
    expect(found.get("agent:main:def")?.sessionId).toBe("d");
    expect(found.has("agent:main:missing")).toBe(false);

    expect(SessionStore.getMany(storePath, []).size).toBe(0);
  });

  it("isLabelTaken detects a label on another entry and excludes self", async () => {
    await SessionStore.upsert(storePath, "agent:main:w1", entry("w1", 1, { label: "Work" }));

    expect(SessionStore.isLabelTaken(storePath, "Work")).toBe(true);
    expect(SessionStore.isLabelTaken(storePath, "Other")).toBe(false);
    // The only holder is excluded -> not taken by anyone else.
    expect(SessionStore.isLabelTaken(storePath, "Work", "agent:main:w1")).toBe(false);

    await SessionStore.upsert(storePath, "agent:main:w2", entry("w2", 2, { label: "Work" }));
    // Now a second entry holds it -> taken even excluding the first.
    expect(SessionStore.isLabelTaken(storePath, "Work", "agent:main:w1")).toBe(true);
  });

  // Phase 1: the per-turn maintenance warning is evaluated from bounded indexed
  // queries instead of scanning the whole map.
  it("countSessionEntriesNewerThan counts strictly-newer entries", async () => {
    await SessionStore.upsert(storePath, "agent:main:a", entry("a", 100));
    await SessionStore.upsert(storePath, "agent:main:b", entry("b", 200));
    await SessionStore.upsert(storePath, "agent:main:c", entry("c", 300));
    expect(countSessionEntriesNewerThan(storePath, 150)).toBe(2); // b, c
    expect(countSessionEntriesNewerThan(storePath, 300)).toBe(0); // strictly newer
    expect(countSessionEntriesNewerThan(storePath, 0)).toBe(3);
  });

  it("getActiveSessionMaintenanceWarning evaluates from bounded inputs (no map)", () => {
    // wouldPrune: the active entry is older than the prune cutoff.
    const prune = getActiveSessionMaintenanceWarning({
      activeSessionKey: "k",
      activeUpdatedAt: 1000,
      totalEntries: 5,
      newerThanActiveCount: 0,
      pruneAfterMs: 100,
      maxEntries: 500,
      nowMs: 2000, // cutoff 1900 > 1000 => would prune
    });
    expect(prune?.wouldPrune).toBe(true);

    // wouldCap: over the cap AND the active entry is beyond the newest maxEntries
    // (its recency rank == newerThanActiveCount >= maxEntries).
    const cap = getActiveSessionMaintenanceWarning({
      activeSessionKey: "k",
      activeUpdatedAt: 5000,
      totalEntries: 10,
      newerThanActiveCount: 3,
      pruneAfterMs: 1_000_000,
      maxEntries: 3,
      nowMs: 5000, // cutoff far in the past => no prune
    });
    expect(cap?.wouldPrune).toBe(false);
    expect(cap?.wouldCap).toBe(true);

    // Absent active entry (no updatedAt) => no warning.
    expect(
      getActiveSessionMaintenanceWarning({
        activeSessionKey: "k",
        activeUpdatedAt: undefined,
        totalEntries: 10,
        newerThanActiveCount: 5,
        pruneAfterMs: 100,
        maxEntries: 1,
        nowMs: 2000,
      }),
    ).toBeNull();
  });
});
