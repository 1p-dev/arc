import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import {
  closeSessionsDb,
  dbListNonEndedSessionsWithPool,
  dbListSessionsOfAgent,
  dbListSessionsWithOperatorPickedPool,
  dbListStoredChatsOfAgent,
  dbSetTitle,
  dbUpsertEntry,
  setSessionsDbPathForTests,
} from "./sessions-db.js";

describe("dbListNonEndedSessionsWithPool", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "sessions-db-pool-users-"));
    setSessionsDbPathForTests(join(stateDir, "sessions.db"));
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("returns only non-ended sessions carrying matching poolId (case and whitespace normalized), including running/waiting and excluding endedAt-only rows", () => {
    const mainStore = join(stateDir, "agents", "main", "sessions", "sessions.json");
    const coderStore = join(stateDir, "agents", "coder", "sessions", "sessions.json");

    // 1. Live chat with mixed case and whitespace poolId -> included.
    dbUpsertEntry(mainStore, "agent:main:webchat:live", {
      sessionId: "s-live",
      updatedAt: 1_000,
      poolId: " Client-X ",
      poolAssignedBy: "operator",
    });
    dbSetTitle({ storePath: mainStore, sessionKey: "agent:main:webchat:live", title: "Live Chat", source: "user" });

    // 2. Waiting cooldown session (endedAt set, status: "waiting") -> included.
    dbUpsertEntry(coderStore, "agent:coder:subagent:wait", {
      sessionId: "s-wait",
      updatedAt: 2_000,
      endedAt: 2_000,
      status: "waiting",
      poolId: "client-x",
    });

    // 3. Running session -> included.
    dbUpsertEntry(coderStore, "agent:coder:subagent:run", {
      sessionId: "s-run",
      updatedAt: 3_000,
      status: "running",
      poolId: "CLIENT-X",
    });

    // 4. Ended session with endedAt set and NO status field -> excluded.
    dbUpsertEntry(mainStore, "agent:main:subagent:ended-no-status", {
      sessionId: "s-ended-no-status",
      updatedAt: 4_000,
      endedAt: 4_000,
      poolId: "client-x",
    });

    // 5. Ended session with terminal status and no endedAt -> excluded.
    dbUpsertEntry(mainStore, "agent:main:subagent:killed", {
      sessionId: "s-killed",
      updatedAt: 5_000,
      status: "killed",
      poolId: "client-x",
    });

    // 6. Session with no own poolId -> excluded.
    dbUpsertEntry(mainStore, "agent:main:webchat:no-pool", {
      sessionId: "s-no-pool",
      updatedAt: 6_000,
    });

    // 7. Session carrying a different poolId -> excluded.
    dbUpsertEntry(mainStore, "agent:main:webchat:other-pool", {
      sessionId: "s-other",
      updatedAt: 7_000,
      poolId: "studio",
    });

    const rows = dbListNonEndedSessionsWithPool("client-x");
    expect(rows).not.toBeNull();
    expect(rows?.map((r) => ({ namespace: r.namespace, key: r.sessionKey, title: r.entry.title }))).toEqual([
      { namespace: "coder", key: "agent:coder:subagent:run", title: null },
      { namespace: "coder", key: "agent:coder:subagent:wait", title: null },
      { namespace: "main", key: "agent:main:webchat:live", title: "Live Chat" },
    ]);
  });

  it("returns null when sessions.db cannot be opened so callers fail closed", () => {
    const badPath = join(stateDir, "corrupt-sessions.db");
    writeFileSync(badPath, "not a sqlite database");
    setSessionsDbPathForTests(badPath);

    expect(dbListNonEndedSessionsWithPool("client-x")).toBeNull();
    expect(dbListSessionsWithOperatorPickedPool("client-x")).toBeNull();
    expect(dbListSessionsOfAgent("coder")).toBeNull();
    expect(dbListStoredChatsOfAgent("coder")).toBeNull();
  });

  it("lists every chat the operator picked the pool for, whatever its last turn's status, and no other", () => {
    const add = (key: string, extra: Record<string, unknown>) =>
      dbUpsertEntry(join(stateDir, "agents", "main", "sessions", "sessions.json"), `agent:main:webchat:${key}`, {
        sessionId: `s-${key}`,
        updatedAt: 1_000,
        endedAt: 1_000,
        poolId: " Client-X ",
        ...extra,
      });
    add("done", { status: "done", poolAssignedBy: "operator" });
    add("failed", { status: "failed", poolAssignedBy: "operator" });
    add("running", { status: "running", poolAssignedBy: "operator" });
    add("inherited", { status: "done", poolAssignedBy: "inherited" });
    add("agent", { status: "done", poolAssignedBy: "agent" });
    add("other-pool", { status: "done", poolAssignedBy: "operator", poolId: "studio" });

    expect(dbListSessionsWithOperatorPickedPool("client-x")?.map((row) => row.sessionKey)).toEqual([
      "agent:main:webchat:done",
      "agent:main:webchat:failed",
      "agent:main:webchat:running",
    ]);
  });

  it("lists one agent's working sessions and idle chats by namespace or key, without idle helpers or other agents", () => {
    const add = (agent: string, key: string, extra: Record<string, unknown> = {}) =>
      dbUpsertEntry(join(stateDir, "agents", agent, "sessions", "sessions.json"), key, {
        sessionId: `s-${key}`,
        updatedAt: 1_000,
        ...extra,
      });
    const idle = { endedAt: 1_000, status: "done" };
    const lead = "agent:main:webchat:lead";
    add("coder", "agent:coder:webchat:live");
    add("coder", "agent:coder:webchat:idle", idle);
    add("coder", "agent:coder:webchat:idle-no-status", { endedAt: 1_000 });
    add("coder", "agent:coder:subagent:wait", { endedAt: 1_000, status: "waiting", spawnedBy: lead });
    add("coder", "agent:coder:subagent:helper", { ...idle, spawnedBy: lead });
    add("coder", "agent:coder:subagent:detached", { ...idle, spawnedBy: lead, reportsTo: "!top" });
    add("coder", "agent:coder:acp:talk", { ...idle, spawnedBy: lead, acp: { mode: "persistent" } });
    add("coder", "agent:coder:acp:task", { ...idle, spawnedBy: lead, acp: { mode: "oneshot" } });
    add("main", "agent:coder:webchat:elsewhere");
    add("coder-2", "agent:coder-2:webchat:live");

    expect(dbListSessionsOfAgent("coder")?.map((row) => [row.sessionKey, row.idle])).toEqual([
      ["agent:coder:acp:talk", true],
      ["agent:coder:subagent:detached", true],
      ["agent:coder:subagent:wait", false],
      ["agent:coder:webchat:elsewhere", false],
      ["agent:coder:webchat:idle", true],
      ["agent:coder:webchat:idle-no-status", true],
      ["agent:coder:webchat:live", false],
    ]);
    expect(dbListSessionsOfAgent("coder")?.at(-1)?.sessionId).toBe("s-agent:coder:webchat:live");
    // Every stored chat has the idle helpers too, and still no other agent's.
    expect(dbListStoredChatsOfAgent("coder")?.map((row) => row.sessionKey)).toEqual([
      "agent:coder:acp:talk",
      "agent:coder:acp:task",
      "agent:coder:subagent:detached",
      "agent:coder:subagent:helper",
      "agent:coder:subagent:wait",
      "agent:coder:webchat:elsewhere",
      "agent:coder:webchat:idle",
      "agent:coder:webchat:idle-no-status",
      "agent:coder:webchat:live",
    ]);
  });

  it("lists a stored chat whose data is damaged, beside the agent's others", () => {
    for (const name of ["bad", "good"]) {
      dbUpsertEntry(join(stateDir, "agents", "coder", "sessions", "sessions.json"), `agent:coder:webchat:${name}`, {
        sessionId: `s-${name}`,
        updatedAt: 1_000,
      });
    }
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(join(stateDir, "sessions.db"));
    // The indexes read the data, so they would refuse the damage this puts in.
    const indexes = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND sql IS NOT NULL")
      .all() as Array<{ name: string }>;
    for (const { name } of indexes) {
      database.exec(`DROP INDEX ${name}`);
    }
    database.prepare("UPDATE sessions SET data_json = ? WHERE session_key = ?").run("{bad", "agent:coder:webchat:bad");
    database.close();
    expect(dbListStoredChatsOfAgent("coder")).toEqual([
      { sessionKey: "agent:coder:webchat:bad" },
      { sessionKey: "agent:coder:webchat:good", sessionId: "s-good" },
    ]);
  });
});
