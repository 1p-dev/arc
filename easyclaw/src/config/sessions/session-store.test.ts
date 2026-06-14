import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "./session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "./sessions-db.js";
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

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sess-provider-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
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

    const oldestFirst = SessionStore.list(storePath, { order: "oldest", limit: 1 });
    expect(oldestFirst[0]?.entry.sessionId).toBe("s0");

    const seen: string[] = [];
    SessionStore.forEach(
      storePath,
      (row) => {
        seen.push(row.entry.sessionId!);
      },
      { batchSize: 2 },
    );
    expect(seen.sort()).toEqual(["s0", "s1", "s2", "s3", "s4"]);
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
});
