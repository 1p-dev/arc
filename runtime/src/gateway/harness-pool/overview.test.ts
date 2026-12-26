import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { MACHINE_SIGN_IN_METADATA } from "../../canon/machine-sign-in.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { NODE_SHELL_RUN_COMMAND } from "../../infra/node-commands.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { addMachine } from "../../machines/service.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { UNREADABLE_PROJECT_ID } from "../../projects/pool-read.js";
import { createProject, linkEntity, listProjectIdsByAgentIds } from "../../projects/store.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { projectScopeOf } from "../method-project-scope.js";
import { authorizeOperatorScopesForMethod, isAdminOnlyMethod, isReadMethod } from "../method-scopes.js";
import { harnessesHandlers } from "../server-methods/harnesses.js";
import { checkPoolAllowsHarness } from "./allowed-harnesses.js";
import { readEffectiveHarnessListedAccounts, resolveEffectiveHarnessPool } from "./effective-pool.js";
import { buildHarnessMachinesSummary } from "./machine-sessions.js";
import {
  MAX_RUNNING_SESSIONS_PER_CODER,
  readEffectiveHarnessPoolForSession,
  readHarnessOverview,
  type HarnessOverviewSessionRow,
} from "./overview.js";

let scratch = "";
const NOW = 1_765_000_000_000;

const POOLS: Record<string, AccountPool> = {
  "pool-1p": {
    id: "pool-1p",
    name: "Player One Pool",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  },
  "pool-local": {
    id: "pool-local",
    name: "Beta Team Pool",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  },
  "pool-agent": {
    id: "pool-agent",
    name: "Dedicated Coder Pool",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  },
  "pool-harness": {
    id: "pool-harness",
    name: "Harness Fallback Pool",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  },
};

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harnesses-overview-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setLockServiceDepsForTests({
    now: () => NOW,
    deliver: async () => ({ deliveryId: "d", status: "queued" }),
  });
});

afterEach(() => {
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("harnesses.overview.get & harnesses.pool.effective", () => {
  it("classifies both RPCs as READ-scoped instance-wide handlers", () => {
    for (const method of ["harnesses.overview.get", "harnesses.pool.effective"]) {
      expect(method in harnessesHandlers, method).toBe(true);
      expect(isReadMethod(method), method).toBe(true);
      expect(isAdminOnlyMethod(method), method).toBe(false);
      expect(authorizeOperatorScopesForMethod(method, ["operator.read"]), method).toEqual({ allowed: true });
      expect(projectScopeOf(method), method).toEqual({ scope: "instance" });
    }
  });

  it("refuses missing sessionKey, invalid harness, or non-operator caller on harnesses.pool.effective", async () => {
    const operatorClient = { connect: { client: { id: "player-one-control-ui" } } };
    const call = async (params: Record<string, unknown>, client: unknown = operatorClient) => {
      let res: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
      await harnessesHandlers["harnesses.pool.effective"]({
        params,
        respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
          res = { ok, payload, error };
        },
        client,
        context: {},
      } as unknown as Parameters<(typeof harnessesHandlers)["harnesses.pool.effective"]>[0]);
      return res!;
    };
    expect((await call({ harness: "claude" })).ok).toBe(false);
    expect((await call({ sessionKey: "agent:claude:acp:1", harness: "bad harness!" })).ok).toBe(false);
    expect((await call({ sessionKey: "agent:claude:acp:1", harness: "claude" }, null)).ok).toBe(false);
  });

  it("resolves effective pool precedence and fails closed when unreadable", () => {
    const readPool = (id: string) => POOLS[id];
    const commonDeps = {
      readPool,
      readHarnessRecordStrict: () => ({ status: "present" as const, record: { accounts: [], poolId: "pool-harness" } }),
      readAgentPoolStrict: (agentId: string) =>
        agentId === "coder-a" ? { status: "present" as const, poolId: "pool-agent" } : { status: "absent" as const },
    };

    // Tier 2 (project) beats Tier 3 (agent) and Tier 4 (harness).
    const projectWins = readEffectiveHarnessPoolForSession(
      { sessionKey: "agent:coder-a:acp:s1", harness: "claude" },
      {
        resolveScope: () => ({ agentId: "coder-a", projectId: "proj-local" }),
        effectivePoolDeps: {
          ...commonDeps,
          readProjectPoolPolicyStrict: () => ({ status: "present", defaultPoolId: "pool-local" }),
        },
      },
    );
    expect(projectWins).toEqual({
      sessionKey: "agent:coder-a:acp:s1",
      harness: "claude",
      projectId: "proj-local",
      source: "project",
      poolId: "pool-local",
      poolName: "Beta Team Pool",
      unreadable: false,
    });

    // Unreadable project policy fails closed (never falls through to agent/harness/default).
    const unreadable = readEffectiveHarnessPoolForSession(
      { sessionKey: "agent:coder-a:acp:s2", harness: "claude" },
      {
        resolveScope: () => ({ agentId: "coder-a", projectId: "proj-broken" }),
        effectivePoolDeps: {
          ...commonDeps,
          readProjectPoolPolicyStrict: () => ({ status: "unavailable", error: "sqlite_busy" }),
        },
      },
    );
    expect(unreadable).toEqual({
      sessionKey: "agent:coder-a:acp:s2",
      harness: "claude",
      projectId: "proj-broken",
      source: "project",
      poolId: null,
      poolName: null,
      unreadable: true,
    });
  });

  it("shows Default Pool for an ordinary agent's harness chat with no pool of its own, and the harness's pool otherwise", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    const defaultPool: AccountPool = {
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    };
    const poolOf = (agentId: string, recorded: boolean) => {
      const sessionKey = `agent:${agentId}:acp:11111111-2222-3333-4444-000000000001`;
      const created = createSessionTarget({
        sessionKey,
        agentId,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
      });
      if (!created.ok) {
        throw new Error(created.error);
      }
      const entry: SessionEntry = {
        sessionId: "s-1",
        updatedAt: NOW,
        ...(recorded ? { sessionTarget: created.target } : {}),
      };
      return readEffectiveHarnessPoolForSession(
        { sessionKey, harness: "claude", store: { version: 1, profiles: {} } },
        {
          resolveScope: () => ({ agentId }),
          entryOf: () => entry,
          effectivePoolDeps: {
            readPool: (id) => (id === "default" ? defaultPool : POOLS[id]),
            readAgentPoolStrict: () => ({ status: "absent" }),
            readProjectPoolPolicyStrict: () => ({ status: "absent" }),
            readHarnessRecordStrict: () => ({ status: "present", record: { accounts: [], poolId: "pool-harness" } }),
          },
        },
      );
    };
    expect(poolOf("scout", true)).toMatchObject({ poolId: "default", poolName: "Default Pool", unreadable: false });
    // A harness agent's chat, and a chat with no recorded target, stay on the harness's pool.
    expect(poolOf("coder-a", true)).toMatchObject({ poolId: "pool-harness", source: "harness" });
    expect(poolOf("scout", false)).toMatchObject({ poolId: "pool-harness", source: "harness" });
  });

  it("reads a named pool behind a shut store as unreadable and a deleted one as gone, and starts no chat differently", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    const poolDeps = (available: boolean) => ({
      readPool: () => undefined,
      isRoutingStoreAvailable: () => available,
      readAgentPoolStrict: () => ({ status: "present" as const, poolId: "pool-agent" }),
      readProjectPoolPolicyStrict: () => ({ status: "absent" as const }),
      readHarnessRecordStrict: () => ({ status: "absent" as const }),
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "anthropic:key": { type: "api_key", provider: "anthropic", key: "test-key" } }, // secret-scan-ok: fixture
    };
    for (const available of [false, true]) {
      const effectivePoolDeps = poolDeps(available);
      const chat = readEffectiveHarnessPoolForSession(
        { sessionKey: "agent:coder-a:acp:s3", harness: "claude", store },
        { resolveScope: () => ({ agentId: "coder-a" }), effectivePoolDeps },
      );
      expect(chat).toMatchObject({ source: "agent", poolId: "pool-agent", unreadable: !available });

      const overview = await readHarnessOverview(
        {},
        {
          listAccountPools: () => [],
          listAgentPools: () => ({}),
          listNodes: () => [],
          sessions: () => [],
          store: () => store,
          effectivePoolDeps,
        },
      );
      expect(overview.coders.find((coder) => coder.agentId === "coder-a")?.effectivePool).toMatchObject({
        poolId: "pool-agent",
        unreadable: !available,
      });

      // What a session may start on, and which accounts it has, is the same either way.
      const scope = { agentId: "coder-a" };
      for (const harness of ["antigravity", "claude"] as const) {
        const effective = resolveEffectiveHarnessPool({ harness, scope, store }, effectivePoolDeps);
        expect(checkPoolAllowsHarness(effective, harness)).toEqual({ ok: true });
      }
      expect(readEffectiveHarnessListedAccounts({ harness: "claude", scope, store }, effectivePoolDeps)).toEqual([]);
    }
  });

  it.each([
    ["is reported", () => UNREADABLE_PROJECT_ID],
    [
      "throws",
      () => {
        throw new Error("db");
      },
    ],
  ])("says a running chat's project could not be read when the read %s, and names none", async (_label, read) => {
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    const sessionKey = "agent:coder-a:acp:11111111-2222-3333-4444-000000000002";
    const acp: SessionAcpMeta = {
      backend: "arc",
      agent: "claude",
      runtimeSessionName: sessionKey,
      mode: "persistent",
      state: "running",
      lastActivityAt: NOW,
    };
    const overview = await readHarnessOverview(
      {},
      {
        listNodes: () => [],
        sessions: () => [{ sessionKey, entry: { sessionId: "s-1", updatedAt: NOW, acp }, acp }],
        hasLiveTurn: () => true,
        readSessionProjectId: read,
        store: () => undefined,
      },
    );
    expect(overview.coders.find((coder) => coder.agentId === "coder-a")?.runningSessions).toEqual([
      { sessionKey, projectUnreadable: true, lastActivityAt: NOW },
    ]);
  });

  it.each([
    ["the operator picked", { poolAssignedBy: "operator" }, "pool-local"],
    [
      "inherited from the operator's pick",
      { poolAssignedBy: "inherited", poolInheritedFromOperator: true },
      "pool-local",
    ],
    ["inherited otherwise", { poolAssignedBy: "inherited" }, undefined],
    ["an agent set", { poolAssignedBy: "agent" }, undefined],
  ] as const)(
    "with its project unread, sends a chat's pool %s only where it still pays",
    async (_label, mark, held) => {
      await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
      const sessionKey = "agent:coder-a:acp:11111111-2222-3333-4444-000000000003";
      const acp: SessionAcpMeta = {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: sessionKey,
        mode: "persistent",
        state: "running",
        lastActivityAt: NOW,
      };
      const runningWith = async (projectId: string) => {
        const overview = await readHarnessOverview(
          {},
          {
            listNodes: () => [],
            sessions: () => [
              { sessionKey, entry: { sessionId: "s-1", updatedAt: NOW, acp, poolId: "pool-local", ...mark }, acp },
            ],
            hasLiveTurn: () => true,
            readSessionProjectId: () => projectId,
            store: () => undefined,
          },
        );
        return overview.coders.find((coder) => coder.agentId === "coder-a")?.runningSessions[0];
      };
      expect((await runningWith(UNREADABLE_PROJECT_ID))?.heldPoolId).toBe(held);
      expect(await runningWith("proj-local")).toEqual({ sessionKey, projectId: "proj-local", lastActivityAt: NOW });
    },
  );

  it("returns one bounded overview joining projects, per-project effective pools, machine sign-ins, seats, and capped sessions", async () => {
    const machineDeps = { now: () => NOW, sessionLabel: () => undefined };
    await addMachine({ name: "pc-wsl", kind: "sidekick", nodeId: "node-wsl", notes: "WSL" }, "main", machineDeps);
    await addMachine({ name: "pc-win", kind: "sidekick", nodeId: "node-win", notes: "Win" }, "main", machineDeps);

    await setAgentHarness({
      agentId: "claude-shared",
      harness: "claude",
      machine: "pc-wsl",
      reach: "computer",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
    });
    await setAgentHarness({
      agentId: "agy-wsl",
      harness: "antigravity",
      machine: "pc-wsl",
      reach: "folder",
      readOnly: true,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
    });
    await setAgentHarness({
      agentId: "agy-win",
      harness: "antigravity",
      machine: "pc-win",
      reach: "folder",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
    });

    const p1 = createProject({ name: "Alpha Project", defaultPoolId: "pool-1p" });
    const p2 = createProject({ name: "Beta Project", defaultPoolId: "pool-local" });
    const listOnly = createProject({ name: "Gamma Project", allowedPools: ["pool-local", "pool-1p"] });
    linkEntity("agent", "claude-shared", p1.id);
    linkEntity("agent", "claude-shared", p2.id);
    linkEntity("agent", "agy-wsl", p1.id);
    linkEntity("agent", "agy-win", p2.id);

    // Bounded single-query project_links lookup returns exact memberships.
    const linked = listProjectIdsByAgentIds(["claude-shared", "agy-wsl", "agy-win"]);
    expect(linked.get("claude-shared")).toEqual([p1.id, p2.id]);
    expect(linked.get("agy-wsl")).toEqual([p1.id]);

    // Hold 1 seat on machine:pc-wsl overlapping with a live turn, plus create 30 live sessions on claude-shared to test 25-session cap.
    const claim = readLockClaim({ resource: "machine:pc-wsl", kind: "shared", seats: 10, reason: "run" });
    if ("error" in claim) {
      throw new Error(claim.error);
    }
    await claimLock({ sessionKey: "agent:claude-shared:acp:s0", agentId: "claude-shared" }, claim, { queue: false });

    const sessionRows: HarnessOverviewSessionRow[] = Array.from({ length: 30 }, (_, idx) => ({
      sessionKey: `agent:claude-shared:acp:s${idx}`,
      entry: { sessionId: `sid-${idx}`, label: `Task ${idx}`, updatedAt: NOW - idx * 1000 } as SessionEntry,
      acp: {
        backend: "arc-harness",
        agent: "claude",
        runtimeSessionName: `sid-${idx}`,
        mode: "persistent",
        state: "running",
        lastActivityAt: NOW - idx * 1000,
      } as SessionAcpMeta,
    }));

    const nodes: NodeListNode[] = [
      {
        nodeId: "node-wsl",
        displayName: "WSL Box",
        platform: "linux",
        caps: ["sidekick:full-access"],
        commands: [NODE_SHELL_RUN_COMMAND],
        paired: true,
        connected: true,
      },
      {
        nodeId: "node-win",
        displayName: "Win Box",
        platform: "windows",
        caps: ["sidekick:full-access"],
        commands: [NODE_SHELL_RUN_COMMAND],
        paired: true,
        connected: false,
      },
    ];

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:node-wsl": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-wsl",
          status: "signed-in",
          statusAt: NOW,
          email: "coder-wsl@example.test", // pii-ok
          metadata: { [MACHINE_SIGN_IN_METADATA.plan]: "Google AI Ultra" },
        },
        "google-antigravity:node-win": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-win",
          status: "signed-in",
          statusAt: NOW,
          email: "coder-win@example.test", // pii-ok
        },
      },
    };

    const overview = await readHarnessOverview(
      {},
      {
        now: () => NOW,
        agentDisplayNames: () =>
          new Map([
            ["claude-shared", "Shared Claude"],
            ["agy-wsl", "Agy WSL"],
            ["agy-win", "Agy Win"],
          ]),
        listAccountPools: () => Object.values(POOLS),
        listAgentPools: () => ({ "claude-shared": "pool-agent" }),
        listNodes: () => nodes,
        sessions: () => sessionRows,
        hasLiveTurn: () => true,
        readSessionProjectId: () => p1.id,
        store: () => store,
        effectivePoolDeps: {
          readPool: (id) => POOLS[id],
          readAgentPoolStrict: (agentId) =>
            agentId === "claude-shared" ? { status: "present", poolId: "pool-agent" } : { status: "absent" },
          readHarnessRecordStrict: () => ({ status: "present", record: { accounts: [], poolId: "pool-harness" } }),
        },
      },
    );

    expect(overview.now).toBe(NOW);
    expect(overview.coders).toHaveLength(3);
    // A list and no default: Coders names the list's first pool as the project's own, so the list comes with it.
    expect(overview.projects.find((p) => p.id === listOnly.id)).toMatchObject({
      defaultPoolId: null,
      allowedPools: ["pool-local", "pool-1p"],
    });
    expect(overview.projects.find((p) => p.id === p1.id)).not.toHaveProperty("allowedPools");

    const shared = overview.coders.find((c) => c.agentId === "claude-shared")!;
    expect(shared).toMatchObject({
      name: "Shared Claude",
      harnessId: "claude",
      transportMode: "endpoint-routed",
      machine: "pc-wsl",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "anything",
      agentPoolId: "pool-agent",
      runningCount: 30,
      seat: { running: 30, limit: null, queued: 0, resource: "machine:pc-wsl" },
    });
    expect(shared.runningSessions).toHaveLength(MAX_RUNNING_SESSIONS_PER_CODER);
    expect(shared.effectivePoolByProject?.[p1.id]).toMatchObject({
      poolId: "pool-1p",
      poolName: "Player One Pool",
      source: "project",
      unreadable: false,
    });
    expect(shared.effectivePoolByProject?.[p2.id]).toMatchObject({
      poolId: "pool-local",
      poolName: "Beta Team Pool",
      source: "project",
      unreadable: false,
    });

    const agyWsl = overview.coders.find((c) => c.agentId === "agy-wsl")!;
    expect(agyWsl).toMatchObject({
      mayChange: "nothing",
      transportMode: "machine-signed-in",
      machineOnline: true,
      machineSignIn: {
        storeId: "default",
        email: "coder-wsl@example.test", // pii-ok
        plan: "Google AI Ultra",
        isolated: true,
      },
    });

    const agyWin = overview.coders.find((c) => c.agentId === "agy-win")!;
    expect(agyWin).toMatchObject({
      mayChange: "folder",
      machineOnline: false,
      machineSignIn: {
        storeId: "file",
        email: "coder-win@example.test", // pii-ok
        isolated: true,
      },
    });

    // Filtering by agentId narrows to one coder while keeping machine seat totals accurate.
    const single = await readHarnessOverview(
      { agentId: "agy-wsl" },
      {
        now: () => NOW,
        listAccountPools: () => Object.values(POOLS),
        listAgentPools: () => ({}),
        listNodes: () => nodes,
        sessions: () => sessionRows,
        hasLiveTurn: () => true,
        store: () => store,
      },
    );
    expect(single.coders.map((c) => c.agentId)).toEqual(["agy-wsl"]);
    expect(single.coders[0].seat.running).toBe(30);
  });

  it("says when the projects or their links cannot be read, and still lists every coder", async () => {
    await setAgentHarness({
      agentId: "coder-a",
      harness: "claude",
      machine: null,
      reach: "folder",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
    });
    const project = createProject({ name: "Alpha Project" });
    linkEntity("agent", "coder-a", project.id);
    const fail = (): never => {
      throw new Error("sqlite_busy");
    };

    const readable = await readHarnessOverview({}, { now: () => NOW });
    expect(readable).not.toHaveProperty("projectsUnreadable");
    expect(readable.coders[0].projects.map((p) => p.id)).toEqual([project.id]);

    for (const deps of [{ listProjects: fail }, { listProjectIdsByAgentIds: fail }]) {
      const overview = await readHarnessOverview({}, { now: () => NOW, ...deps });
      expect(overview.projectsUnreadable).toBe(true);
      expect(overview.coders.map((c) => c.agentId)).toEqual(["coder-a"]);
      expect(overview.coders[0].projects).toEqual([]);
    }
  });

  it("fixes buildHarnessMachinesSummary activeSessions: 0 by resolving nodeId from sessionNodeIdResolver", () => {
    const summary = buildHarnessMachinesSummary({
      harness: "antigravity",
      store: {
        version: 1,
        profiles: {
          "google-antigravity:node-wsl": {
            type: "machine",
            provider: "google-antigravity",
            nodeId: "node-wsl",
            status: "signed-in",
            statusAt: NOW,
          },
        },
      },
      nodes: [
        {
          nodeId: "node-wsl",
          displayName: "WSL Box",
          paired: true,
          connected: true,
          commands: [NODE_SHELL_RUN_COMMAND],
          caps: [],
        },
      ],
      sessions: [
        {
          sessionKey: "agent:agy-wsl:acp:s1",
          // No execNode and no acp.nodeId — real ACP sessions only resolve via agent -> machine -> nodeId.
          entry: { sessionId: "s1", updatedAt: NOW - 1000 } as SessionEntry,
          acp: {
            backend: "arc-harness",
            agent: "antigravity",
            runtimeSessionName: "s1",
            mode: "persistent",
            state: "running",
            lastActivityAt: NOW - 1000,
          } as SessionAcpMeta,
        },
      ],
      hasLiveTurn: () => true,
      now: NOW,
      sessionNodeIdResolver: (key) => (key === "agent:agy-wsl:acp:s1" ? "node-wsl" : undefined),
    });

    expect(summary).toEqual([
      expect.objectContaining({
        nodeId: "node-wsl",
        activeSessions: 1,
        staleSessions: 0,
      }),
    ]);
  });
});
