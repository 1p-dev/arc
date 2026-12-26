import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSessionsDb, dbUpsertEntry, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { createApiKey } from "../../gateway/api-keys-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { buildPoolInUseRefusal, formatPoolInUseMessage, listAccountPoolUsers } from "./pool-users.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool, writeAgentPool } from "./pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, writeHarnessPoolValue } from "./store.js";

vi.mock("../auth-profiles/pool-members.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/pool-members.js")>()),
  listPoolMemberCandidates: () => [],
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => ({ version: 1, profiles: {} }),
}));

describe("listAccountPoolUsers and refusal formatting", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "pool-users-unit-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(join(stateDir, "orchestration.db"));
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    setSessionsDbPathForTests(join(stateDir, "sessions.db"));
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "team-a",
      name: "Team A",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
  });

  afterEach(() => {
    closeRoutingStore();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("includes harness bindings ordered between agents and sessions, counts only sessions carrying their own poolId, and ignores expired API keys", () => {
    const project = createProject({ name: "Team A Project", defaultPoolId: "team-a" });
    writeAgentPool("worker", "team-a");
    writeHarnessPoolValue("claude", { poolId: "team-a", accounts: [] });
    const storePath = join(stateDir, "agents", "worker", "sessions", "sessions.json");
    const inheritedKey = "agent:worker:webchat:inherited-1";
    const explicitKey = "agent:worker:webchat:explicit-1";
    dbUpsertEntry(storePath, inheritedKey, {
      sessionId: "sess-1",
      updatedAt: 1_000,
      label: "Inherited Chat",
    });
    dbUpsertEntry(storePath, explicitKey, {
      sessionId: "sess-2",
      updatedAt: 1_000,
      label: "Pinned Chat",
      poolId: " Team-A ",
      poolAssignedBy: "operator",
    });
    setSessionProjectId(inheritedKey, project.id);
    setSessionProjectId(explicitKey, project.id);

    const now = 10_000;
    createApiKey({ name: "Expired Key", poolId: "team-a", expiresAt: now - 1 });
    const liveKey = createApiKey({ name: "Live Key", poolId: "team-a", expiresAt: now + 60_000 });

    expect(listAccountPoolUsers("team-a", { now })).toEqual([
      { kind: "project", id: project.id, name: "Team A Project" },
      { kind: "agent", id: "worker", name: "worker" },
      { kind: "harness", id: "claude", name: "Claude Code" },
      { kind: "session", id: explicitKey, name: "Pinned Chat" },
      { kind: "apiKey", id: liveKey.record.id, name: "Live Key" },
    ]);
  });

  it("names the harness, and nothing stored, when a harness's settings are not valid JSON", () => {
    openRoutingStoreHandle()
      ?.db.prepare("INSERT INTO routing_settings (key, value_json) VALUES (?, ?)")
      .run("harnessPool:claude", "example-account");
    let message = "";
    try {
      listAccountPoolUsers("team-a");
    } catch (error) {
      message = String(error);
    }
    expect(message).toBe("HarnessPoolSettingUnreadableError: stored account pool setting of Claude Code is unreadable");
  });

  it("reads an agent's name from its contact card and falls back to the agent id when the card store cannot be read", () => {
    ensureAgentCard({ agentId: "coder", name: "Ada Coder" });
    writeAgentPool("coder", "team-a");
    writeAgentPool("unnamed", "team-a");

    expect(listAccountPoolUsers("team-a")).toEqual([
      { kind: "agent", id: "coder", name: "Ada Coder" },
      { kind: "agent", id: "unnamed", name: "unnamed" },
    ]);

    const badOrchPath = join(stateDir, "corrupt-orchestration.db");
    writeFileSync(badOrchPath, "not a sqlite database");
    setOrchestrationDbPathForTests(badOrchPath);
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));

    expect(listAccountPoolUsers("team-a")).toEqual([
      { kind: "agent", id: "coder", name: "coder" },
      { kind: "agent", id: "unnamed", name: "unnamed" },
    ]);
  });

  it("formats up to 5 non-account names with 'and N more' and caps account sentences at 3", () => {
    const five = ["A", "B", "C", "D", "E"].map((name) => ({ kind: "project" as const, name }));
    expect(formatPoolInUseMessage("Team A", five)).toBe(
      "Team A is still used by A, B, C, D, E. Move them to another pool first.",
    );

    const six = [...five, { kind: "apiKey" as const, name: "F" }];
    expect(formatPoolInUseMessage("Team A", six)).toBe(
      "Team A is still used by A, B, C, D, E and 1 more. Move them to another pool first.",
    );

    const accountsOnly = ["Acc 1", "Acc 2", "Acc 3", "Acc 4", "Acc 5"].map((name) => ({
      kind: "account" as const,
      name,
    }));
    expect(formatPoolInUseMessage("Team A", accountsOnly)).toBe(
      "Acc 1 is only in this pool: add it to another pool or disconnect it first. " +
        "Acc 2 is only in this pool: add it to another pool or disconnect it first. " +
        "Acc 3 is only in this pool: add it to another pool or disconnect it first. " +
        "and 2 more accounts are only in this pool.",
    );
  });

  it("counts hidden sessions accurately when software-caller redaction also hits the 5-item cap", () => {
    const refusal = buildPoolInUseRefusal({
      poolId: "team-a",
      poolName: "Team A",
      users: [
        { kind: "project", id: "p1", name: "P1" },
        { kind: "project", id: "p2", name: "P2" },
        { kind: "agent", id: "a1", name: "A1" },
        { kind: "agent", id: "a2", name: "A2" },
        { kind: "apiKey", id: "k1", name: "K1" },
        { kind: "session", id: "s1", name: "Secret 1" },
        { kind: "session", id: "s2", name: "Secret 2" },
        { kind: "account", id: "anthropic:only", name: "Anthropic (Team A)" },
      ],
      redactForSoftwareCaller: true,
    });
    expect(refusal.users).toHaveLength(6);
    expect(refusal.users.some((u) => u.kind === "session")).toBe(false);
    expect(refusal.message).toBe(
      "Team A is still used by P1, P2, A1, A2, K1 and 2 more. Move them to another pool first. " +
        "Anthropic (Team A) is only in this pool: add it to another pool or disconnect it first.",
    );
  });
});
