import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeSessionsDb,
  dbListNonEndedSessionsWithPool,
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
  });
});
