/** Unassigning an agent's own pool, asked through the `routing` tool and approved, on real stores. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describePoolAssignChangeAsked,
  type PoolAssignRequestChange,
} from "../../canon/permission-requests-pool-assign.js";
import { closeSessionsDb, dbUpsertEntry, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  PermissionRequestStaleError,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
  restorePendingPermissionRequests,
} from "../../permission-requests/registry.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, linkEntity, setSessionProjectId, updateProject } from "../../projects/store.js";
import { putTrashItem } from "../../trash/store.js";
import { CHAT_TRASH_TYPE } from "../../trash/types.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import { runRoutingPoolAction } from "../tools/routing-pools.js";
import { setRouteEventSink } from "./events.js";
import { applyPoolAssignRequest } from "./pool-assign-request.js";
import { resetRoutingDbDegradedWarnForTests } from "./pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  deleteAccountPool,
  readAgentPool,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeHarnessPoolValue } from "./store.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const SESSION = "agent:main:aa:chat-1";
const DEFAULT_NEXT = {
  poolId: "default",
  poolName: "Default Pool",
  payerSummary: "Default Pool (instance default accounts)",
};
const STUDIO_NEXT = { poolId: "studio", poolName: "Studio Pool", payerSummary: "Studio Pool (studio)" };
const G1_NEXT = { poolId: "g1", poolName: "G1", payerSummary: "G1 (g1)" };

const askAccess = vi.fn(async (_params: { change: unknown }) => ({
  ok: true as const,
  requestId: "req-1",
  question: "Confirm",
  message: "Waiting for operator confirmation.",
  alreadyAsked: false,
}));

function ask(agentId = "coder"): Promise<Record<string, unknown>> {
  return runRoutingPoolAction(
    "assign_pool",
    { scope: "agent", agentId, poolId: null },
    {
      sessionKey: SESSION,
      operatorDeviceTurn: { sessionKey: SESSION, origin: { origin: "operator", passedOn: false } },
      askAccess: askAccess as never,
    },
  );
}

const raisedCard = () => askAccess.mock.calls.at(-1)?.[0].change as PoolAssignRequestChange;

describe("unassigning an agent's pool", () => {
  let dir = "";
  const saved = { state: process.env.PLAYER_ONE_STATE_DIR, agent: process.env.PLAYER_ONE_AGENT_DIR };

  function project(name: string, pools: { defaultPoolId?: string; allowedPools?: string[] } = {}): string {
    const created = createProject({ name, ...pools });
    linkEntity("agent", "coder", created.id);
    return created.id;
  }

  /** A chat of `coder` in a project it needn't be linked to. */
  function chat(name: string, projectId: string, extra: Record<string, unknown> = {}): void {
    const key = `agent:coder:webchat:${name}`;
    const entry = { sessionId: `s-${name}`, updatedAt: 1_000, ...extra };
    dbUpsertEntry(path.join(dir, "agents", "coder", "sessions", "sessions.json"), key, entry);
    setSessionProjectId(key, projectId);
  }

  beforeEach(() => {
    askAccess.mockClear();
    dir = mkdtempSync(path.join(tmpdir(), "agent-unassign-"));
    process.env.PLAYER_ONE_STATE_DIR = dir;
    process.env.PLAYER_ONE_AGENT_DIR = dir;
    clearRuntimeAuthProfileStoreSnapshots();
    resetRoutingDbDegradedWarnForTests();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setSessionsDbPathForTests(path.join(dir, "sessions.db"));
    for (const [id, name] of [
      [DEFAULT_ACCOUNT_POOL_ID, "Default Pool"],
      ["studio", "Studio Pool"],
      ["g1", "G1"],
      ["own", "Own Pool"],
    ] as const) {
      writeAccountPool({
        id,
        name,
        isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
        accountOrder: [],
        strategy: { kind: "inherit" },
      });
    }
    writeAgentPool("coder", "own");
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    closeRoutingStore();
    closePlayerOneDb();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    for (const [key, value] of [
      ["PLAYER_ONE_STATE_DIR", saved.state],
      ["PLAYER_ONE_AGENT_DIR", saved.agent],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    clearRuntimeAuthProfileStoreSnapshots();
    resetRoutingDbDegradedWarnForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("names Default Pool for an agent linked to no project, and clears the binding on approval", async () => {
    expect(await ask()).toMatchObject({ status: "pending", nextPools: [DEFAULT_NEXT], previousPoolId: "own" });
    await applyPoolAssignRequest(raisedCard());
    expect(readAgentPool("coder")).toBeUndefined();
  });

  it("tells open chats once when a card sets an agent's pool, and once when a card clears it", async () => {
    const events: string[] = [];
    setRouteEventSink((event) => events.push(event.type));
    try {
      await applyPoolAssignRequest({
        kind: "pool-assign",
        ...STUDIO_NEXT,
        targetKind: "agent",
        targetId: "coder",
        coversChildren: true,
      });
      expect(readAgentPool("coder")).toBe("studio");
      expect(events).toEqual(["route.table_updated"]);

      await ask();
      await applyPoolAssignRequest(raisedCard());
      expect(readAgentPool("coder")).toBeUndefined();
      expect(events).toEqual(["route.table_updated", "route.table_updated"]);
    } finally {
      setRouteEventSink(null);
    }
  });

  it("tells the open chat once a card has set that chat's own pool, and not when the write fails", async () => {
    const steps: string[] = [];
    setRouteEventSink((event) => steps.push(event.type));
    const card = {
      kind: "pool-assign",
      ...STUDIO_NEXT,
      targetKind: "session",
      targetId: SESSION,
      coversChildren: true,
    } as const;
    try {
      await applyPoolAssignRequest(card, {
        writeSessionPool: async (sessionKey, poolId) => {
          steps.push(`${sessionKey} on ${poolId}`);
        },
      });
      expect(steps).toEqual([`${SESSION} on studio`, "route.table_updated"]);

      steps.length = 0;
      const writeSessionPool = async () => {
        throw new Error("The store is busy.");
      };
      await expect(applyPoolAssignRequest(card, { writeSessionPool })).rejects.toThrow("The store is busy.");
      expect(steps).toEqual([]);
    } finally {
      setRouteEventSink(null);
    }
  });

  it("reads the projects of an agent named in another case", async () => {
    project("Studio", { defaultPoolId: "studio" });
    expect(await ask("Coder")).toMatchObject({
      status: "pending",
      agentId: "coder",
      previousPoolId: "own",
      nextPools: [{ ...STUDIO_NEXT, projects: ["Studio"] }],
    });
    await applyPoolAssignRequest({ ...raisedCard(), targetId: "Coder" });
    expect(readAgentPool("coder")).toBeUndefined();
  });

  it("names every next pool and its projects, and judges each project by itself", async () => {
    project("Plain");
    project("Gen", { defaultPoolId: "g1" });
    project("Lab", { defaultPoolId: "g1" });
    project("Studio", { allowedPools: ["studio", "g1"] });
    const asked = await ask();
    expect(asked).toMatchObject({ status: "pending" });
    expect(asked.nextPools).toEqual(
      expect.arrayContaining([
        { ...DEFAULT_NEXT, projects: ["Plain"] },
        { ...G1_NEXT, projects: expect.arrayContaining(["Gen", "Lab"]) },
        { ...STUDIO_NEXT, projects: ["Studio"] },
      ]),
    );
    // Two projects on one pool are one entry.
    expect(asked.nextPools).toHaveLength(3);
    const words = describePoolAssignChangeAsked(raisedCard());
    expect(words).toMatch(/G1 \(paid by G1 \(g1\)\) in (Gen and Lab|Lab and Gen)/);
    expect(words).toContain("Studio Pool (paid by Studio Pool (studio)) in Studio");
    await applyPoolAssignRequest(raisedCard());
    expect(readAgentPool("coder")).toBeUndefined();
  });

  it("refuses when a project that names its own pools would pay from Default Pool", async () => {
    project("Gen", { defaultPoolId: "g1" });
    project("Mixed", { defaultPoolId: "default", allowedPools: ["default", "studio", "own"] });
    const refused = await ask();
    expect(refused).toMatchObject({
      error: "pool_unassign_fallback_default",
      projectNames: ["Mixed"],
      projectPoolNames: ["Studio Pool", "Own Pool"],
    });
    // Its own pool pays in every project, so assigning one of Mixed's pools is no answer for an agent in two.
    expect(refused.message).toContain("Choose another default pool for Mixed first.");
    expect(askAccess).not.toHaveBeenCalled();
  });

  it("offers an agent in one project that project's other pools, not the one it has", async () => {
    const id = project("Mixed", { defaultPoolId: "default", allowedPools: ["default", "studio", "own"] });
    expect((await ask()).message).toMatch(/Assign \S+ to Studio Pool instead\./);
    updateProject(id, { allowedPools: ["default", "own"] });
    const refused = await ask();
    expect(refused).toMatchObject({ error: "pool_unassign_fallback_default", projectPoolNames: ["Own Pool"] });
    expect(refused.message).toContain("Choose another default pool for Mixed first.");
  });

  const IDLE = { endedAt: 2_000, status: "done" };

  it("names the next pool of a chat, idle or not, in a project the agent isn't linked to", async () => {
    project("Gen", { defaultPoolId: "g1" });
    const visited = createProject({ name: "Visited", defaultPoolId: "studio" }).id;
    chat("live", visited);
    chat("idle", createProject({ name: "Quiet" }).id, IDLE);
    const asked = await ask();
    expect(asked.nextPools).toHaveLength(3);
    expect(asked.nextPools).toEqual(
      expect.arrayContaining([
        { ...G1_NEXT, projects: ["Gen"] },
        { ...STUDIO_NEXT, projects: ["Visited"] },
        { ...DEFAULT_NEXT, projects: ["Quiet"] },
      ]),
    );
    const card = raisedCard();

    // An idle chat in a project the card didn't name: ask again. A named chat's turn ending changes nothing.
    chat("later", createProject({ name: "Later" }).id, IDLE);
    await expect(applyPoolAssignRequest(card)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    chat("later", visited, IDLE);
    chat("live", visited, IDLE);
    await applyPoolAssignRequest(card);
    expect(readAgentPool("coder")).toBeUndefined();
  });

  it("leaves out finished helpers, finished scheduled runs and chats in the Trash", async () => {
    project("Gen", { defaultPoolId: "g1" });
    chat("helper", createProject({ name: "Helped" }).id, { ...IDLE, spawnedBy: SESSION });
    const store = path.join(dir, "agents", "coder", "sessions", "sessions.json");
    const run = "agent:coder:cron:job-1:run:run-1";
    dbUpsertEntry(store, run, { sessionId: "s-run", updatedAt: 1_000, ...IDLE } as never);
    setSessionProjectId(run, createProject({ name: "Nightly" }).id);
    const binned = createProject({ name: "Binned" }).id;
    chat("binned", binned, IDLE);
    const entityKey = "agent:coder:webchat:binned";
    const deletedAt = "2026-07-01T12:00:00.000Z";
    putTrashItem({
      entityType: CHAT_TRASH_TYPE,
      entityKey,
      parentKey: null,
      parentRelation: null,
      projectId: binned,
      title: "Old Notes",
      deletedAt,
      snapshot: {
        version: 1,
        capturedAt: deletedAt,
        sessionKey: entityKey,
        agentId: "coder",
        currentSessionId: "s-binned",
        parent: null,
        generationIds: ["s-binned"],
        generations: [],
        lineageStatus: "complete",
        missing: [],
        probeErrors: [],
        issues: [],
      },
    });
    expect((await ask()).nextPools).toEqual([{ ...G1_NEXT, projects: ["Gen"] }]);
  });

  it.each([
    ["live", {}],
    ["idle", IDLE],
  ])(
    "refuses when a chat (%s) in an unlinked project would pay from Default Pool, not its own pools",
    async (name, extra) => {
      project("Gen", { defaultPoolId: "g1" });
      const mixed = { name: "Mixed", defaultPoolId: "default", allowedPools: ["default", "studio", "own"] };
      chat(name, createProject(mixed).id, extra);
      expect(await ask()).toMatchObject({ error: "pool_unassign_fallback_default", projectNames: ["Mixed"] });
      expect(askAccess).not.toHaveBeenCalled();
    },
  );

  it("refuses when the next pool no longer exists, asked and approved", async () => {
    project("Studio", { defaultPoolId: "studio", allowedPools: ["studio", "own"] });
    await ask();
    const card = raisedCard();
    askAccess.mockClear();
    deleteAccountPool("studio");
    const refused = await ask();
    expect(refused).toMatchObject({ error: "pool_unassign_next_missing", projectNames: ["Studio"] });
    expect(refused.message).toContain("on account pool studio, which no longer exists");
    expect(askAccess).not.toHaveBeenCalled();
    await expect(applyPoolAssignRequest(card)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAgentPool("coder")).toBe("own");
  });

  it("isn't refused for a project that doesn't use the agent's pool now", async () => {
    project("Mixed", { defaultPoolId: "default", allowedPools: ["default", "studio"] });
    project("Orphan", { defaultPoolId: "g1" });
    deleteAccountPool("g1");
    const asked = await ask();
    expect(asked).toMatchObject({ status: "pending" });
    expect(asked.nextPools).toEqual(
      expect.arrayContaining([
        { ...DEFAULT_NEXT, projects: ["Mixed"] },
        expect.objectContaining({ poolId: "g1", payerSummary: "a missing pool (g1)", projects: ["Orphan"] }),
      ]),
    );
    await applyPoolAssignRequest(raisedCard());
    expect(readAgentPool("coder")).toBeUndefined();
  });

  it("names the pool a harness agent's harness is bound to, or the harness's own accounts", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder", "claude"));
    writeHarnessPoolValue("claude", { poolId: "g1", accounts: [] });
    expect((await ask()).nextPools).toMatchObject([
      { ...G1_NEXT, chats: "harness" },
      { ...DEFAULT_NEXT, chats: "arc" },
    ]);

    writeHarnessPoolValue("claude", { accounts: [], out: ["anthropic:left-out"] });
    expect((await ask()).nextPools).toMatchObject([
      {
        poolName: "Claude Code's own accounts",
        payerSummary: "the accounts Claude Code uses without a pool",
        chats: "harness",
      },
      { ...DEFAULT_NEXT, chats: "arc" },
    ]);
  });

  it("names Default Pool once for a harness agent whose harness uses it too", async () => {
    project("Plain");
    await setAgentHarness(defaultAgentHarnessRow("coder", "claude"));
    writeHarnessPoolValue("claude", { poolId: "default", accounts: [] });
    expect((await ask()).nextPools).toEqual([{ ...DEFAULT_NEXT, projects: ["Plain"] }]);
  });

  it("lists Default Pool twice when it pays for chats on Arc in one project and for everything in another", async () => {
    project("Plain");
    project("House", { defaultPoolId: "default" });
    await setAgentHarness(defaultAgentHarnessRow("coder", "claude"));
    writeHarnessPoolValue("claude", { poolId: "g1", accounts: [] });
    const asked = await ask();
    expect(asked.nextPools).toHaveLength(3);
    expect(asked.nextPools).toEqual(
      expect.arrayContaining([
        { ...G1_NEXT, projects: ["Plain"], chats: "harness" },
        { ...DEFAULT_NEXT, projects: ["Plain"], chats: "arc" },
        { ...DEFAULT_NEXT, projects: ["House"] },
      ]),
    );
    const words = describePoolAssignChangeAsked(raisedCard());
    expect(words).toContain("G1 (paid by G1 (g1)) in Plain for chats on a coding harness");
    expect(words).toContain(
      "Default Pool (paid by Default Pool (instance default accounts)) in Plain for chats and tasks on Arc",
    );
    expect(words).toMatch(/Default Pool \(paid by Default Pool \(instance default accounts\)\) in House(?! for)/);
    await applyPoolAssignRequest(raisedCard());
    expect(readAgentPool("coder")).toBeUndefined();
  });

  it("refuses when the harness's own pool no longer exists, and says which chats and what to change", async () => {
    project("Plain");
    await setAgentHarness(defaultAgentHarnessRow("coder", "claude"));
    writeHarnessPoolValue("claude", { poolId: "gone", accounts: [] });
    const refused = await ask();
    expect(refused).toMatchObject({ error: "pool_unassign_next_missing", projectNames: ["Plain"] });
    expect(refused.message).toBe(
      "Refused: unassigning coder would leave its chats on a coding harness in Plain on account pool gone, which no longer exists. Choose another pool for Claude Code first. Nothing was changed.",
    );
    expect(askAccess).not.toHaveBeenCalled();
    expect(readAgentPool("coder")).toBe("own");
  });

  describe("a card from before the update, which names one next pool and no kind of chat", () => {
    /** Stores the card as the older version did, restarts, and answers Allow on what comes back. */
    async function restoreAndAllow(next: typeof G1_NEXT, question: string) {
      const now = Date.now();
      const change = { ...raisedCard(), nextPools: [{ ...next, projects: ["Plain"] }] };
      let stored: unknown[] = [
        {
          id: "req-old",
          requesterId: "main",
          requesterName: "Main",
          targetId: "main",
          targetName: "Main",
          change,
          question: `Main asks to ${question}`,
          asked: question,
          status: "pending",
          createdAtMs: now - 10_000,
          expiresAtMs: now + 60_000,
        },
      ];
      configurePermissionRequests({
        describeAgent: async (id) => ({ id, name: "Main", sandboxed: false }),
        apply: async (record) => {
          await applyPoolAssignRequest(record.change as PoolAssignRequestChange);
          return undefined;
        },
        appendPassive: async () => {},
        deliverTurn: async () => {},
        store: {
          load: () => stored as never,
          save: (records) => {
            stored = [...records];
          },
        },
      });
      expect(await restorePendingPermissionRequests(now)).toEqual({ restored: 1, expired: 0 });
      expect(listPermissionRequests({ status: "pending" })).toMatchObject([{ id: "req-old", asked: question }]);
      return resolvePermissionRequest({ id: "req-old", decision: "approve", resolvedBy: "operator" });
    }

    beforeEach(async () => {
      project("Plain");
      await setAgentHarness(defaultAgentHarnessRow("coder", "claude"));
    });

    it("comes back after the restart, and Allow changes nothing where two pools pay now", async () => {
      writeHarnessPoolValue("claude", { poolId: "g1", accounts: [] });
      await ask();
      const answer = await restoreAndAllow(
        G1_NEXT,
        "unassign agent coder from account pool Own Pool; next pool will be G1 (paid by G1 (g1)); chats in any other project pay by that project's settings (does not delete the pool or disconnect accounts)",
      );
      expect(answer).toMatchObject({
        ok: false,
        stale: "pool-changed",
        reason: "Nothing was changed: what coder would pay from next changed since this was asked. Ask again.",
      });
      expect(readAgentPool("coder")).toBe("own");
    });

    it("is still carried out where the same one pool pays", async () => {
      writeHarnessPoolValue("claude", { poolId: "default", accounts: [] });
      await ask();
      const answer = await restoreAndAllow(
        DEFAULT_NEXT,
        "unassign agent coder from account pool Own Pool; next pool will be Default Pool (paid by Default Pool (instance default accounts)); chats in any other project pay by that project's settings (does not delete the pool or disconnect accounts)",
      );
      expect(answer.ok).toBe(true);
      expect(readAgentPool("coder")).toBeUndefined();
    });
  });

  it("refuses the approval when a next pool, or the agent's own pool, changed since the card", async () => {
    const studio = project("Studio", { defaultPoolId: "studio" });
    project("Gen", { defaultPoolId: "g1" });
    await ask();
    const card = raisedCard();
    updateProject(studio, { defaultPoolId: "g1" });
    await expect(applyPoolAssignRequest(card)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    updateProject(studio, { defaultPoolId: "studio" });
    writeAgentPool("coder", "g1");
    await expect(applyPoolAssignRequest(card)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAgentPool("coder")).toBe("g1");
  });

  it.each([
    ["project links", () => getPlayerOneDb().exec("ALTER TABLE project_links RENAME TO project_links_away")],
    ["projects", () => getPlayerOneDb().exec("ALTER TABLE projects RENAME TO projects_away")],
    [
      "chats",
      () => {
        writeFileSync(path.join(dir, "bad-sessions.db"), "not a sqlite database");
        setSessionsDbPathForTests(path.join(dir, "bad-sessions.db"));
      },
    ],
  ])("refuses while the %s can't be read, asked and approved", async (_label, breakStore) => {
    project("Studio", { defaultPoolId: "studio" });
    await ask();
    const card = raisedCard();
    askAccess.mockClear();
    breakStore();
    const message =
      "Arc couldn't check what coder would pay from next, so its pool wasn't unassigned. Try again in a moment.";
    expect(await ask()).toMatchObject({ status: "error", error: "pool_check_failed", message });
    expect(askAccess).not.toHaveBeenCalled();
    // Not stale: the same card can be answered again once the store reads.
    const refused = await applyPoolAssignRequest(card).catch((error: unknown) => error as Error);
    expect(refused).toMatchObject({ message });
    expect(refused).not.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAgentPool("coder")).toBe("own");
  });
});
