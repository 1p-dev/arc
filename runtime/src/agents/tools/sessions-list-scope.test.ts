import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { POST_RESTART_RUNNING_GRACE_MS } from "../../sessions/session-subtree.js";
import {
  __testing as cliRunsTesting,
  markCliRunStarted,
  registerPendingCliRun,
  unregisterCliRun,
} from "../cli-active-runs.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { createSessionsListTool } from "./sessions-list-tool.js";
import { __testing as resolutionTesting } from "./sessions-resolution.js";

/**
 * `sessions_list` lists the caller's own tree unless asked for the instance
 * (Arc protocol test 2: a management chat checking its own work got 15 of the
 * host's 23 sessions, other agents' among them, for about 17,000 tokens).
 *
 * The tree is read the production way: the catalogue lists the branch (a
 * temporary 1p.db, as session-subtree.test.ts seeds it) and the stored links
 * prove each row below the caller, through the one reader of who is above a
 * session. Only the two stores are stood in for: the session entries behind
 * the catalogue's rows and the lineage read, both from one map, and the
 * gateway's `sessions.list`, a fake that honours `keys`, `spawnedBy` and
 * `agentId` as the real one does.
 */

const entries = new Map<string, SessionEntry>();

vi.mock("../../config/sessions/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/store.js")>();
  return {
    ...actual,
    getManySessionEntries: (_storePath: string, keys: readonly string[]) =>
      new Map(keys.flatMap((key) => (entries.has(key) ? [[key, entries.get(key)!] as const] : []))),
  };
});

vi.mock("../../sessions/session-lineage-stamp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-lineage-stamp.js")>()),
  readLeadEntryFromStore: (key: string) => {
    const entry = entries.get(key);
    return entry
      ? { reportsTo: entry.reportsTo, spawnedBy: entry.spawnedBy, parentSessionKey: entry.parentSessionKey }
      : undefined;
  },
}));

vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (key: string) => ({ entry: entries.get(key) }),
}));

// Test 2's shape: a management chat with two divisions, each with workers,
// one worker with a helper of another agent's, and the rest of the instance.
const MGMT = "agent:main:dashboard:mgmt";
const DIV_A = "agent:main:subagent:div-a-manager";
const A_W1 = "agent:main:subagent:div-a-worker-1";
const A_W2 = "agent:main:subagent:div-a-worker-2";
const A_W1_HELPER = "agent:coder:subagent:div-a-worker-1-helper";
const DIV_B = "agent:main:subagent:div-b-manager";
const B_W1 = "agent:main:subagent:div-b-worker-1";
const ELSEWHERE = [
  "agent:main:main",
  "agent:main:dashboard:groceries",
  "agent:main:dashboard:trip",
  "agent:main:subagent:trip-helper",
  "agent:writer:dashboard:newsletter",
  "agent:writer:subagent:newsletter-helper",
  "agent:coder:acp:4b0e5f",
  "agent:research:dashboard:market",
];
const TREE = [DIV_A, A_W1, A_W2, A_W1_HELPER, DIV_B, B_W1];

let directory = "";

function seedCatalogue(key: string, leadKey: string | null, rootKey: string, depth: number): void {
  const stamp = new Date("2026-11-16T12:00:00.000Z").toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
    )
    .run(key, `sid-${key}`, key.split(":")[1] ?? "main", `title ${key}`, leadKey, rootKey, depth, stamp, stamp, stamp);
}

function seedSession(key: string, lead: string | null, extra: Partial<SessionEntry> = {}): void {
  entries.set(key, {
    sessionId: `sid-${key}`,
    updatedAt: 1_763_294_400_000 + entries.size * 60_000,
    ...(lead ? { spawnedBy: lead } : {}),
    ...extra,
  } as SessionEntry);
}

function activeHandle() {
  return {
    queueMessage: async () => {},
    steerCustom: (message: unknown) => message as object,
    steerMessage: (message: unknown) => message as object,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  };
}

function seedInstance(): void {
  const manager = (arcTeam: string, status: SessionEntry["status"]) => ({ role: "manager", arcTeam, status });
  const worker = (arcTeam: string, status: SessionEntry["status"]) => ({ role: "worker", arcTeam, status });
  seedSession(MGMT, null, { label: "mgmt", role: "manager", arcTeamsLed: ["div-example"] });
  seedSession(DIV_A, MGMT, { label: "div-a", ...manager("div-a", "running") });
  seedSession(A_W1, DIV_A, { label: "a-w1", ...worker("div-a", "running") });
  setActiveEmbeddedRun(`sid-${DIV_A}`, activeHandle(), DIV_A, "main");
  setActiveEmbeddedRun(`sid-${A_W1}`, activeHandle(), A_W1, "main");
  seedSession(A_W2, DIV_A, { label: "a-w2", ...worker("div-a", "done") });
  seedSession(A_W1_HELPER, A_W1, { label: "a-w1-helper", status: "done" });
  seedSession(DIV_B, MGMT, { label: "div-b", ...manager("div-b", "done") });
  seedSession(B_W1, DIV_B, { label: "b-w1", ...worker("div-b", "done") });
  for (const key of ELSEWHERE) {
    seedSession(key, key.includes("trip-helper") ? "agent:main:dashboard:trip" : null);
  }
  seedCatalogue(MGMT, null, MGMT, 0);
  seedCatalogue(DIV_A, MGMT, MGMT, 1);
  seedCatalogue(DIV_B, MGMT, MGMT, 1);
  seedCatalogue(A_W1, DIV_A, MGMT, 2);
  seedCatalogue(A_W2, DIV_A, MGMT, 2);
  seedCatalogue(B_W1, DIV_B, MGMT, 2);
  seedCatalogue(A_W1_HELPER, A_W1, MGMT, 3);
  seedCatalogue("agent:main:dashboard:groceries", null, "agent:main:dashboard:groceries", 0);
  seedCatalogue("agent:main:dashboard:trip", null, "agent:main:dashboard:trip", 0);
  seedCatalogue("agent:main:subagent:trip-helper", "agent:main:dashboard:trip", "agent:main:dashboard:trip", 1);
}

/** A gateway row as `sessions.list` builds one, with the fields that make a full row heavy. */
function gatewayRow(key: string): Record<string, unknown> {
  const entry = entries.get(key)!;
  return {
    key,
    kind: "direct",
    label: entry.label,
    displayName: entry.label ? `Chat ${entry.label}` : undefined,
    updatedAt: entry.updatedAt,
    sessionId: entry.sessionId,
    spawnedBy: entry.spawnedBy,
    status: entry.status,
    model: "claude-opus-4-6",
    modelProvider: "anthropic",
    contextTokens: 200_000,
    totalTokens: 48_211,
    estimatedCostUsd: 1.2345,
    startedAt: 1_763_294_000_000,
    runtimeMs: 123_456,
    thinkingLevel: "medium",
    verboseLevel: "off",
    systemSent: true,
    abortedLastRun: false,
    deliveryContext: { channel: "webchat", to: "operator", accountId: "default" },
    lastChannel: "webchat",
    lastTo: "operator",
    childSessions: [...entries.entries()].filter(([, child]) => child.spawnedBy === key).map(([childKey]) => childKey),
  };
}

type ListParams = { keys?: string[]; spawnedBy?: string; agentId?: string; limit?: number };

function fakeGateway() {
  return vi.fn(async (request: { method: string; params: ListParams }) => {
    if (request.method !== "sessions.list") {
      return {};
    }
    const { keys, spawnedBy, agentId, limit = 100 } = request.params;
    const rows = [...entries.keys()]
      .filter((key) => !keys || keys.includes(key))
      .filter((key) => !spawnedBy || entries.get(key)?.spawnedBy === spawnedBy)
      .filter((key) => !agentId || key.startsWith(`agent:${agentId}:`))
      .toSorted((a, b) => (entries.get(b)?.updatedAt ?? 0) - (entries.get(a)?.updatedAt ?? 0))
      .map(gatewayRow);
    return { path: "(multiple)", total: rows.length, sessions: rows.slice(0, limit) };
  });
}

const ALL_VISIBLE = { tools: { sessions: { visibility: "all" } } } as PlayerOneConfig;

function listFor(callerKey: string, options: { config?: PlayerOneConfig; sandboxed?: boolean } = {}) {
  const gateway = fakeGateway();
  const tool = createSessionsListTool({
    agentSessionKey: callerKey,
    sandboxed: options.sandboxed,
    config: options.config ?? ALL_VISIBLE,
    callGateway: gateway as never,
  });
  return { gateway, tool };
}

type CompactDetails = {
  scope: string;
  sessions: Array<{ key: string; depth: number; parentKey: string | null; state: string }>;
  tree?: { sessions: number; running: number; truncated: boolean };
};

function text(result: unknown): string {
  return (result as { content: Array<{ text?: string }> }).content[0]?.text ?? "";
}

function listedKeys(result: unknown): string[] {
  return ((result as { details: CompactDetails }).details.sessions ?? []).map((row) => row.key).toSorted();
}

/** The tool's own listing: the last one, after any the visibility guard made to check a tree. */
function listRequest(gateway: ReturnType<typeof fakeGateway>): ListParams | undefined {
  return gateway.mock.calls.filter(([request]) => request.method === "sessions.list").at(-1)?.[0].params;
}

beforeEach(() => {
  entries.clear();
  runsTesting.resetActiveEmbeddedRuns();
  cliRunsTesting.reset();
  directory = mkdtempSync(join(tmpdir(), "player-one-sessions-list-scope-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  seedInstance();
});

afterEach(() => {
  vi.useRealTimers();
  runsTesting.resetActiveEmbeddedRuns();
  cliRunsTesting.reset();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("sessions_list lists the caller's own tree by default", () => {
  it("a worker sees its own helpers only", async () => {
    const { tool } = listFor(A_W1);
    const result = await tool.execute("w1", {});
    expect(listedKeys(result)).toEqual([A_W1_HELPER]);
  });

  it("a manager sees its tree, at every depth", async () => {
    const { tool, gateway } = listFor(DIV_A);
    const result = await tool.execute("m1", {});
    expect(listedKeys(result)).toEqual([A_W1, A_W2, A_W1_HELPER].toSorted());
    expect(listRequest(gateway)?.keys?.toSorted()).toEqual([A_W1, A_W2, A_W1_HELPER].toSorted());
    const helper = (result.details as CompactDetails).sessions.find((row) => row.key === A_W1_HELPER);
    expect(helper).toMatchObject({ depth: 2, parentKey: A_W1 });
  });

  it("a sibling's tree is hidden", async () => {
    const { tool } = listFor(DIV_B);
    const result = await tool.execute("s1", {});
    expect(listedKeys(result)).toEqual([B_W1]);
    expect(text(result)).not.toContain("div-a");
  });

  it("the management chat sees both divisions and nothing else of the instance", async () => {
    const { tool } = listFor(MGMT);
    const result = await tool.execute("t1", {});
    expect(listedKeys(result)).toEqual(TREE.toSorted());
    expect((result.details as CompactDetails).tree).toEqual({ sessions: 6, running: 2, truncated: false });
    const out = text(result);
    expect(out).toMatch(/^Your tree: 6 sessions below you, 2 running\./);
    for (const key of ELSEWHERE) {
      expect(out).not.toContain(key);
    }
  });

  // Test 2's measure: the check costs a small fraction of the old listing,
  // far under its 2,000-token aim (4 characters a token, roughly). Measured
  // 2026-11-17: 835 characters against the instance's full 12,287.
  it("is compact: the management chat's check is a fraction of the full listing", async () => {
    const tree = text(await listFor(MGMT).tool.execute("t2", {}));
    const instance = text(await listFor(MGMT).tool.execute("t3", { scope: "instance", full: true }));
    expect(tree.length).toBeLessThan(1_500);
    expect(tree.length * 10).toBeLessThan(instance.length);
  });

  it("says the running count covers only what one read reached when the tree is larger", async () => {
    for (let index = 0; index < 500; index += 1) {
      const key = `agent:main:subagent:more-${String(index).padStart(3, "0")}`;
      seedSession(key, DIV_B, { status: "done" });
      seedCatalogue(key, DIV_B, MGMT, 2);
    }
    const out = text(await listFor(MGMT).tool.execute("big", {}));
    expect(out).toMatch(/^Your tree is larger than one read\. Of its nearest 500 sessions, \d+ running; /);
    expect(out).toContain("sessions further down are not counted, and some may be running.");
    expect(out).not.toContain("sessions below you,");
  });

  it("a session the catalogue files below the caller but the stored links place elsewhere is not listed", async () => {
    // A stale catalogue row: it says B_W1 hangs under DIV_A, its own row says DIV_B.
    getChatCatalogDb().prepare(`UPDATE session_index SET leadKey = ? WHERE sessionKey = ?`).run(DIV_A, B_W1);
    const result = await listFor(DIV_A).tool.execute("p1", {});
    expect(listedKeys(result)).toEqual([A_W1, A_W2, A_W1_HELPER].toSorted());
  });

  it("follows a move: a session moved to another manager is listed under the new one, not the old", async () => {
    // B_W1 was started by DIV_B and now reports to DIV_A, as a move stores it.
    entries.set(B_W1, { ...entries.get(B_W1)!, reportsTo: DIV_A });
    getChatCatalogDb().prepare(`UPDATE session_index SET leadKey = ? WHERE sessionKey = ?`).run(DIV_A, B_W1);
    const underNew = await listFor(DIV_A).tool.execute("mv1", {});
    expect(listedKeys(underNew)).toEqual([A_W1, A_W2, A_W1_HELPER, B_W1].toSorted());
    expect(listedKeys(await listFor(DIV_B).tool.execute("mv2", {}))).toEqual([]);
  });

  it("asks the gateway nothing when nothing hangs below an indexed chat, and points to the instance", async () => {
    const { tool, gateway } = listFor("agent:main:dashboard:groceries");
    const result = await tool.execute("e1", {});
    expect(listRequest(gateway)).toBeUndefined();
    expect(listedKeys(result)).toEqual([]);
    expect(text(result)).toContain('scope: "instance"');
  });

  it("returns every field with full, still only the tree", async () => {
    const result = await listFor(DIV_B).tool.execute("f1", { full: true });
    const details = result.details as { scope: string; sessions: Array<{ key: string; totalTokens?: number }> };
    expect(details.scope).toBe("tree");
    expect(details.sessions.map((row) => row.key)).toEqual([B_W1]);
    expect(details.sessions[0]?.totalTokens).toBe(48_211);
  });

  it("believes stored running right after start in all three views, then drops it after ten minutes", async () => {
    runsTesting.resetActiveEmbeddedRuns();

    // Immediately after process start (within the 10-minute post-restart grace window):
    const graceTree = await listFor(MGMT).tool.execute("grace-tree", {});
    expect((graceTree.details as CompactDetails).tree).toEqual({ sessions: 6, running: 2, truncated: false });
    expect((graceTree.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("running");
    const graceInstance = await listFor(MGMT).tool.execute("grace-instance", { scope: "instance" });
    expect((graceInstance.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("running");
    const graceFull = await listFor(MGMT).tool.execute("grace-full", { scope: "instance", full: true });
    expect(
      (graceFull.details as { sessions: Array<{ key: string; status?: string }> }).sessions.find(
        (row) => row.key === A_W1,
      )?.status,
    ).toBe("running");

    // After the 10-minute grace window expires:
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + POST_RESTART_RUNNING_GRACE_MS);
    const afterTree = await listFor(MGMT).tool.execute("after-tree", {});
    expect((afterTree.details as CompactDetails).tree).toEqual({ sessions: 6, running: 0, truncated: false });
    expect((afterTree.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("idle");
    const afterInstance = await listFor(MGMT).tool.execute("after-instance", { scope: "instance" });
    expect((afterInstance.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("idle");
    const afterFull = await listFor(MGMT).tool.execute("after-full", { scope: "instance", full: true });
    expect(
      (afterFull.details as { sessions: Array<{ key: string; status?: string }> }).sessions.find(
        (row) => row.key === A_W1,
      )?.status,
    ).toBe("idle");
  });

  it("does not list a session with stale persisted running status as running after turn end or restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + POST_RESTART_RUNNING_GRACE_MS);
    // Simulate a gateway restart clearing all live embedded runs while rows still hold status: "running".
    runsTesting.resetActiveEmbeddedRuns();
    const treeResult = await listFor(MGMT).tool.execute("stale-tree", {});
    expect((treeResult.details as CompactDetails).tree).toEqual({ sessions: 6, running: 0, truncated: false });
    expect((treeResult.details as CompactDetails).sessions.find((row) => row.key === DIV_A)?.state).toBe("idle");
    expect((treeResult.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("idle");

    const instanceResult = await listFor(MGMT).tool.execute("stale-instance", { scope: "instance" });
    expect((instanceResult.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("idle");

    const fullResult = await listFor(MGMT).tool.execute("stale-full", { scope: "instance", full: true });
    const fullSessions = (fullResult.details as { sessions: Array<{ key: string; status?: string }> }).sessions;
    expect(fullSessions.find((row) => row.key === A_W1)?.status).toBe("idle");

    // Coding-harness rows keep their stored running status unchanged in both compact and full listings.
    const acpKey = "agent:coder:acp:4b0e5f";
    const acpDashboardKey = "agent:main:dashboard:groceries";
    entries.set(acpKey, {
      ...entries.get(acpKey)!,
      status: "running",
      acp: { agent: "codex", mode: "persistent", state: "running" },
    } as unknown as SessionEntry);
    entries.set(acpDashboardKey, {
      ...entries.get(acpDashboardKey)!,
      status: "running",
      acp: { agent: "codex", mode: "persistent", state: "running" },
    } as unknown as SessionEntry);
    const acpCompact = await listFor(MGMT).tool.execute("acp-compact", { scope: "instance" });
    expect((acpCompact.details as CompactDetails).sessions.find((row) => row.key === acpKey)?.state).toBe("running");
    expect((acpCompact.details as CompactDetails).sessions.find((row) => row.key === acpDashboardKey)?.state).toBe(
      "running",
    );
    const acpFull = await listFor(MGMT).tool.execute("acp-full", { scope: "instance", full: true });
    const acpFullSessions = (acpFull.details as { sessions: Array<{ key: string; status?: string }> }).sessions;
    expect(acpFullSessions.find((row) => row.key === acpKey)?.status).toBe("running");
    expect(acpFullSessions.find((row) => row.key === acpDashboardKey)?.status).toBe("running");
  });

  it("lists an ordinary session with a registered command-line run as running until unregistered", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + POST_RESTART_RUNNING_GRACE_MS);
    runsTesting.resetActiveEmbeddedRuns();
    registerPendingCliRun({
      runId: "cli-run-1",
      sessionKey: A_W1,
      provider: "claude-cli",
      backendId: "claude-cli",
      queueKey: "claude-cli:default",
      started: false,
      supportsResume: true,
      stopForOperator: () => true,
    });
    markCliRunStarted("cli-run-1");

    const treeRunning = await listFor(MGMT).tool.execute("cli-tree-on", {});
    expect((treeRunning.details as CompactDetails).tree).toEqual({ sessions: 6, running: 1, truncated: false });
    expect((treeRunning.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("running");
    const compactRunning = await listFor(MGMT).tool.execute("cli-compact-on", { scope: "instance" });
    expect((compactRunning.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("running");
    const fullRunning = await listFor(MGMT).tool.execute("cli-full-on", { scope: "instance", full: true });
    expect(
      (fullRunning.details as { sessions: Array<{ key: string; status?: string }> }).sessions.find(
        (row) => row.key === A_W1,
      )?.status,
    ).toBe("running");

    unregisterCliRun("cli-run-1");

    const treeIdle = await listFor(MGMT).tool.execute("cli-tree-off", {});
    expect((treeIdle.details as CompactDetails).tree).toEqual({ sessions: 6, running: 0, truncated: false });
    expect((treeIdle.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("idle");
    const compactIdle = await listFor(MGMT).tool.execute("cli-compact-off", { scope: "instance" });
    expect((compactIdle.details as CompactDetails).sessions.find((row) => row.key === A_W1)?.state).toBe("idle");
    const fullIdle = await listFor(MGMT).tool.execute("cli-full-off", { scope: "instance", full: true });
    expect(
      (fullIdle.details as { sessions: Array<{ key: string; status?: string }> }).sessions.find(
        (row) => row.key === A_W1,
      )?.status,
    ).toBe("idle");
  });
});

describe("sessions_list scope instance", () => {
  it("lists every session the caller may see, as today", async () => {
    const result = await listFor(DIV_A).tool.execute("i1", { scope: "instance" });
    // The main chat is listed by its alias, as it always was.
    const expected = [...entries.keys()].map((key) => (key === "agent:main:main" ? "main" : key));
    expect(listedKeys(result)).toEqual(expected.toSorted());
  });

  it("is refused for a caller without instance reach, and asks the gateway nothing", async () => {
    const sandboxed = listFor(DIV_A, { sandboxed: true });
    const refused = await sandboxed.tool.execute("r1", { scope: "instance" });
    expect(refused.details).toMatchObject({ status: "forbidden" });
    expect(sandboxed.gateway).not.toHaveBeenCalled();

    const treeOnly = listFor(DIV_A, { config: { tools: { sessions: { visibility: "tree" } } } as PlayerOneConfig });
    expect((await treeOnly.tool.execute("r2", { scope: "instance" })).details).toMatchObject({ status: "forbidden" });
    const selfOnly = listFor(DIV_A, { config: { tools: { sessions: { visibility: "self" } } } as PlayerOneConfig });
    expect((await selfOnly.tool.execute("r3", { scope: "instance" })).details).toMatchObject({ status: "forbidden" });
  });
});

describe("the tree scope widens nothing", () => {
  it("keeps another agent's helper out when agent-to-agent visibility is off", async () => {
    const config = {
      tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: false } },
    } as PlayerOneConfig;
    const result = await listFor(A_W1, { config }).tool.execute("n1", {});
    expect(listedKeys(result)).toEqual([]);
    expect((result.details as CompactDetails).tree).toMatchObject({ sessions: 0 });
    expect(text(result)).not.toContain(A_W1_HELPER);
  });

  it("names no parent the caller may not see", async () => {
    // Another agent's helper, hidden with agent-to-agent off, with a child of the caller's own agent.
    const below = "agent:main:subagent:div-a-worker-1-helper-child";
    seedSession(below, A_W1_HELPER, { label: "deep" });
    seedCatalogue(below, A_W1_HELPER, MGMT, 4);
    const config = {
      tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: false } },
    } as PlayerOneConfig;
    const result = await listFor(A_W1, { config }).tool.execute("n3", {});
    expect(listedKeys(result)).toEqual([below]);
    expect((result.details as CompactDetails).sessions[0]?.parentKey).toBeNull();
    expect(text(result)).not.toContain(A_W1_HELPER);
  });

  it("keeps a caller whose visibility is its tree to what that visibility shows, counted alike", async () => {
    const { tool, gateway } = listFor(MGMT, {
      config: { tools: { sessions: { visibility: "tree" } } } as PlayerOneConfig,
    });
    resolutionTesting.setDepsForTest({ callGateway: gateway as never });
    try {
      const result = await tool.execute("n4", {});
      // tools.sessions.visibility "tree" shows the sessions it started itself.
      expect(listedKeys(result)).toEqual([DIV_A, DIV_B].toSorted());
      expect(listRequest(gateway)?.keys?.toSorted()).toEqual([DIV_A, DIV_B].toSorted());
      expect(text(result)).toMatch(/^Your tree: 2 sessions below you, 1 running\.\n- /);
    } finally {
      resolutionTesting.setDepsForTest();
    }
  });

  it("keeps a sandboxed caller to the sessions it started itself", async () => {
    // The tree visibility a sandbox clamps to checks each row against the
    // caller's own spawned sessions, read through the same fake gateway.
    const { tool, gateway } = listFor(MGMT, { sandboxed: true });
    resolutionTesting.setDepsForTest({ callGateway: gateway as never });
    try {
      const result = await tool.execute("n2", {});
      expect(listRequest(gateway)).toMatchObject({ spawnedBy: MGMT, includeGlobal: false, includeUnknown: false });
      expect(listedKeys(result)).toEqual([DIV_A, DIV_B].toSorted());
      expect(text(result)).not.toContain('scope: "instance"');
    } finally {
      resolutionTesting.setDepsForTest();
    }
  });
});
