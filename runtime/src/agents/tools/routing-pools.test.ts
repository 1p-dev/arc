import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { clearConfigCache } from "../../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { applyPoolAssignRequest } from "../routing/pool-assign-request.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  isRoutingStorePoolsLost,
  resetRoutingDbDegradedWarnForTests,
} from "../routing/pool-fence-seen.js";
import { readPoolMembershipMarker, reconcilePoolMembership } from "../routing/pool-membership.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  readAccountPool,
  writeAccountPool,
} from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { checkOutsideTurnToolCall } from "./policy/outside-turn-gate.js";
import { createProjectGetTool } from "./project-get.js";
import { runRoutingPoolAction } from "./routing-pools.js";

const STUDIO: AccountPool = {
  id: "studio",
  name: "Studio Pool",
  isDefault: false,
  accountOrder: ["anthropic:studio"],
  strategy: { kind: "inherit" },
};

const CLIENT_X: AccountPool = {
  id: "client-x",
  name: "Client X",
  isDefault: false,
  accountOrder: ["openai:client-x"],
  strategy: { kind: "auto" },
};

describe("routing tool pool actions & cross-payer confirm guard", () => {
  it("assigns a pool inside project.allowedPools immediately without raising a card", async () => {
    const rpcMock = vi.fn(async () => ({ ok: true }));
    const rpc = rpcMock as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>;
    const askAccess = vi.fn();

    const res = await runRoutingPoolAction(
      "assign_pool",
      { poolId: "studio" },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        askAccess,
        readPool: (id) => (id === "studio" ? STUDIO : undefined),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["default", "studio"],
          defaultPoolId: "studio",
        }),
      },
    );

    expect(res).toMatchObject({ status: "ok", scope: "session", poolId: "studio", poolName: "Studio Pool" });
    expect(rpcMock).toHaveBeenCalledWith("sessions.patch", {
      key: "agent:main:aa:chat-1",
      poolId: "studio",
      poolAssignedBy: "agent",
      initiatedBy: "agent",
    });
    expect(askAccess).not.toHaveBeenCalled();
  });

  it("raises a pool-assign confirmation card when requesting a pool outside project.allowedPools", async () => {
    const rpc = vi.fn();
    const askAccess = vi.fn(async () => ({
      ok: true as const,
      message: "Waiting for operator confirmation.",
      requestId: "req-123",
      question: "main asks to use account pool Client X (paid by Client X (client-x))...",
      alreadyAsked: false,
    }));

    const res = await runRoutingPoolAction(
      "assign_pool",
      { poolId: "client-x", coversChildren: true, reason: "Need Client X OpenAI quota for this sprint." },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        askAccess,
        readPool: (id) => (id === "client-x" ? CLIENT_X : undefined),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["studio"],
          defaultPoolId: "studio",
        }),
      },
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(askAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: {
          kind: "pool-assign",
          poolId: "client-x",
          poolName: "Client X",
          payerSummary: "Client X (client-x)",
          targetKind: "session",
          targetId: "agent:main:aa:chat-1",
          coversChildren: true,
          projectId: "proj-1",
          projectName: "Studio Project",
        },
      }),
    );
    expect(res).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      requestId: "req-123",
      poolId: "client-x",
      payerSummary: "Client X (client-x)",
      coversChildren: true,
    });
  });

  it("always raises a pool-assign confirmation card for scope='agent' even inside caller project's allowedPools (P1-2)", async () => {
    const rpc = vi.fn();
    const askAccess = vi.fn(async () => ({
      ok: true as const,
      message: "Waiting for operator confirmation.",
      requestId: "req-agent-1",
      question: "main asks to bind agent worker to Studio Pool...",
      alreadyAsked: false,
    }));

    const res = await runRoutingPoolAction(
      "assign_pool",
      { poolId: "studio", scope: "agent", agentId: "worker" },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        askAccess,
        readPool: (id) => (id === "studio" ? STUDIO : undefined),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["default", "studio"],
          defaultPoolId: "studio",
        }),
      },
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(askAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: expect.objectContaining({
          kind: "pool-assign",
          poolId: "studio",
          targetKind: "agent",
          targetId: "worker",
        }),
      }),
    );
    expect(res).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      requestId: "req-agent-1",
      poolId: "studio",
    });
  });

  it("reports the calling session's Tier 1 poolId in action='pools' (P2-3)", async () => {
    const rpcMock = vi.fn(async () => ({ pools: [STUDIO], defaultPoolId: "default" }));
    const rpc = rpcMock as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>;

    const res = await runRoutingPoolAction(
      "pools",
      {},
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        readSessionEntry: () => ({ poolId: "studio", poolAssignedBy: "operator" }),
        readSessionProject: () => ({
          id: "proj-1",
          name: "Studio Project",
          allowedPools: ["studio"],
        }),
      },
    );

    expect(res).toMatchObject({
      status: "ok",
      activePoolId: "studio",
      activePoolSource: "session_explicit",
      projectId: "proj-1",
      projectName: "Studio Project",
      projectDefaultPoolId: null,
      projectAllowedPools: ["studio"],
      project: {
        id: "proj-1",
        name: "Studio Project",
        defaultPoolId: null,
        allowedPools: ["studio"],
      },
    });
  });

  it("exposes worked-out allowedHarnessesPolicy through action='pools' and never returns an empty allowedHarnesses list", async () => {
    const rpcMock = vi.fn(async () => ({
      pools: [
        {
          ...STUDIO,
          id: "unreadable-pool",
          name: "Unreadable Pool",
          allowedHarnesses: [],
          allowedHarnessesError: "Stored allowedHarnesses is unreadable JSON; failing closed.",
        },
        {
          ...STUDIO,
          id: "restricted-pool",
          name: "Restricted Pool",
          allowedHarnesses: ["arc", "claude"],
        },
        {
          ...STUDIO,
          id: "open-pool",
          name: "Open Pool",
        },
      ],
      defaultPoolId: "default",
    }));
    const rpc = rpcMock as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>;

    const res = await runRoutingPoolAction(
      "pools",
      {},
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
      },
    );

    expect(res.status).toBe("ok");
    const pools = res.pools as Array<Record<string, unknown>>;
    const unreadable = pools.find((p) => p.id === "unreadable-pool");
    expect(unreadable).toMatchObject({
      allowedHarnessesPolicy: {
        mode: "invalid",
        reason: expect.stringContaining("unreadable"),
      },
    });
    expect(unreadable).not.toHaveProperty("allowedHarnesses");

    const restricted = pools.find((p) => p.id === "restricted-pool");
    expect(restricted).toMatchObject({
      allowedHarnesses: ["arc", "claude"],
      allowedHarnessesPolicy: {
        mode: "restricted",
        harnesses: ["arc", "claude"],
      },
    });

    const open = pools.find((p) => p.id === "open-pool");
    expect(open).toMatchObject({
      allowedHarnessesPolicy: { mode: "all-compatible" },
    });
    expect(open).not.toHaveProperty("allowedHarnesses");
  });

  it("raises a pool-assign confirmation card for scope='project' with defaultPoolId and allowedPools", async () => {
    const rpc = vi.fn();
    const askAccess = vi.fn(async () => ({
      ok: true as const,
      message: "Waiting for operator confirmation.",
      requestId: "req-proj-1",
      question: "main asks to set project Example Org's default account pool to Client X...",
      alreadyAsked: false,
    }));

    const res = await runRoutingPoolAction(
      "assign_pool",
      {
        scope: "project",
        projectId: "proj-local-one",
        poolId: "client-x",
        allowedPools: ["client-x"],
        reason: "Keep Example Org strictly on Client X pool.",
      },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        askAccess,
        readPool: (id) => (id === "client-x" ? CLIENT_X : undefined),
        readProjectByIdOrName: (ref) =>
          ref === "proj-local-one" ? { id: "proj-local-one", name: "Example Org" } : null,
      },
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(askAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: expect.objectContaining({
          kind: "pool-assign",
          targetKind: "project",
          targetId: "proj-local-one",
          poolId: "client-x",
          poolName: "Client X",
          payerSummary: "Client X (client-x)",
          projectId: "proj-local-one",
          projectName: "Example Org",
          defaultPoolId: "client-x",
          allowedPools: ["client-x"],
          allowedPoolNames: { "client-x": "Client X" },
          allowedPoolPayers: { "client-x": "Client X (client-x)" },
          previousAllowedPools: ["default"],
        }),
      }),
    );
    expect(res).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      requestId: "req-proj-1",
      scope: "project",
      projectId: "proj-local-one",
      poolId: "client-x",
      defaultPoolId: "client-x",
      allowedPools: ["client-x"],
    });
  });

  it("refuses scope='project' on outside turns (both #1081 dispatch gate and operatorDeviceTurn)", async () => {
    // #1081 outside-turn dispatch gate blocks the routing tool on outside turns.
    const gateVerdict = checkOutsideTurnToolCall({
      toolName: "routing",
      agentId: "main",
      sessionKey: "agent:main:whatsapp:group:1",
      turnOrigin: { origin: "contact", passedOn: false },
    });
    expect(gateVerdict).toMatchObject({ allowed: false, code: "outside_turn" });

    // Even if invoked directly, askForAccess refuses non-operator turns and raises no card.
    const rpc = vi.fn();
    const res = await runRoutingPoolAction(
      "assign_pool",
      {
        scope: "project",
        projectId: "proj-local-one",
        poolId: "client-x",
        allowedPools: ["client-x"],
      },
      {
        sessionKey: "agent:main:whatsapp:group:1",
        operatorDeviceTurn: {
          sessionKey: "agent:main:whatsapp:group:1",
          origin: { origin: "contact", passedOn: false },
        },
        rpc,
        readPool: (id) => (id === "client-x" ? CLIENT_X : undefined),
        readProjectByIdOrName: (ref) =>
          ref === "proj-local-one" ? { id: "proj-local-one", name: "Example Org" } : null,
      },
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      status: "error",
      error: "confirmation_refused",
      requiresConfirmation: true,
      scope: "project",
      projectId: "proj-local-one",
      defaultPoolId: "client-x",
      allowedPools: ["client-x"],
    });
  });

  it("reports ambiguous project names clearly instead of claiming the project does not exist (P3)", async () => {
    const rpc = vi.fn();
    const res = await runRoutingPoolAction(
      "assign_pool",
      {
        scope: "project",
        projectId: "Duplicate Name",
        poolId: "studio",
      },
      {
        sessionKey: "agent:main:aa:chat-1",
        rpc,
        readPool: (id) => (id === "studio" ? STUDIO : undefined),
        readProjectByIdOrName: () => ({ status: "ambiguous" }),
      },
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      status: "error",
      error: "ambiguous_project",
    });
    expect(String(res.message)).toMatch(/ambiguous.*id/i);
  });
});

describe("project account pool end-to-end (assign_pool -> approve -> project_get + fresh chat routing pools)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "routing-pools-project-e2e-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("sets project X to pool g1 after operator approval and resolves activePoolId='g1', activePoolSource='project' in a fresh chat", async () => {
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    const project = createProject({ name: "Example Org" });

    // Before assignment, project_get still exposes explicit null defaultPoolId/allowedPools.
    const beforeGet = JSON.parse(
      (await createProjectGetTool().execute("call-1", { project: project.id })).content[0].text,
    ) as { project: { defaultPoolId: string | null; allowedPools: string[] | null } };
    expect(beforeGet.project.defaultPoolId).toBeNull();
    expect(beforeGet.project.allowedPools).toBeNull();

    // Agent calls routing assign_pool with scope='project' -> raises operator card.
    let capturedChange: unknown;
    const assignRes = await runRoutingPoolAction(
      "assign_pool",
      {
        scope: "project",
        projectId: project.id,
        poolId: "g1",
        allowedPools: ["g1"],
        reason: "Run Example Org strictly on G1 pool.",
      },
      {
        sessionKey: "agent:main:aa:setup-chat",
        askAccess: async (params) => {
          capturedChange = params.change;
          return {
            ok: true as const,
            message: "Waiting for operator confirmation.",
            requestId: "req-local-one-g1",
            question: "Main asks to set project Example Org's account pool...",
            alreadyAsked: false,
          };
        },
      },
    );
    expect(assignRes).toMatchObject({ status: "pending", requiresConfirmation: true, scope: "project" });
    expect(capturedChange).toMatchObject({
      kind: "pool-assign",
      targetKind: "project",
      targetId: project.id,
      defaultPoolId: "g1",
      allowedPools: ["g1"],
    });

    // Operator approves card -> applied through the shared pools.assignProject writer.
    await applyPoolAssignRequest(capturedChange as Parameters<typeof applyPoolAssignRequest>[0]);

    // project_get shows defaultPoolId='g1' and allowedPools=['g1'].
    const afterGet = JSON.parse(
      (await createProjectGetTool().execute("call-2", { project: project.id })).content[0].text,
    ) as { project: { defaultPoolId: string | null; allowedPools: string[] | null } };
    expect(afterGet.project.defaultPoolId).toBe("g1");
    expect(afterGet.project.allowedPools).toEqual(["g1"]);

    // Fresh chat in project X sees activePoolId='g1', activePoolSource='project' in routing pools.
    const freshChatKey = "agent:main:aa:fresh-local-one";
    setSessionProjectId(freshChatKey, project.id);
    const rpcMock = vi.fn(async () => ({
      pools: [
        {
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [],
          strategy: { kind: "inherit" },
          accountCount: 0,
        },
        {
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["anthropic:g1"],
          strategy: { kind: "inherit" },
          accountCount: 1,
        },
      ],
      defaultPoolId: "default",
    }));
    const poolsRes = await runRoutingPoolAction(
      "pools",
      {},
      {
        sessionKey: freshChatKey,
        rpc: rpcMock as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>,
      },
    );
    expect(poolsRes).toMatchObject({
      status: "ok",
      activePoolId: "g1",
      activePoolSource: "project",
      allowedPools: ["g1"],
      projectId: project.id,
      projectName: "Example Org",
      projectDefaultPoolId: "g1",
      projectAllowedPools: ["g1"],
      project: {
        id: project.id,
        name: "Example Org",
        defaultPoolId: "g1",
        allowedPools: ["g1"],
      },
    });
  });
});

describe("routing tool set_pool_placement", () => {
  const operatorTurn = {
    sessionKey: "agent:main:aa:operator-chat",
    origin: { origin: "operator" as const, passedOn: false },
  };
  const teammateTurn = {
    sessionKey: "agent:main:aa:teammate-chat",
    origin: { origin: "operator" as const, passedOn: true },
  };

  it("refuses contact, outside cron, missing-origin, and harness turns with operator_only (no rpc, no card)", async () => {
    const rpc = vi.fn(async () => ({ pool: { id: "g1" } }));
    const askAccess = vi.fn(async () => ({
      ok: true as const,
      message: "Waiting",
      requestId: "req-never",
      question: "Never",
      alreadyAsked: false,
    }));
    const rpcTyped = rpc as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>;

    const noTurn = await runRoutingPoolAction(
      "set_pool_placement",
      { poolId: "g1", placement: "fill" },
      { rpc: rpcTyped, askAccess },
    );
    expect(noTurn).toMatchObject({ status: "error", error: "operator_only" });

    const contactTurn = await runRoutingPoolAction(
      "set_pool_placement",
      { poolId: "default", placement: "fill" },
      {
        sessionKey: "agent:main:aa:operator-chat",
        operatorDeviceTurn: {
          sessionKey: "agent:main:aa:operator-chat",
          origin: { origin: "contact", passedOn: false },
        },
        rpc: rpcTyped,
        askAccess,
      },
    );
    expect(contactTurn).toMatchObject({ status: "error", error: "operator_only" });

    const cronTurn = await runRoutingPoolAction(
      "set_pool_placement",
      { poolId: "default", placement: "fill" },
      {
        sessionKey: "agent:main:aa:operator-chat",
        operatorDeviceTurn: {
          sessionKey: "agent:main:aa:operator-chat",
          origin: { origin: "cron", passedOn: false },
        },
        rpc: rpcTyped,
        askAccess,
      },
    );
    expect(cronTurn).toMatchObject({ status: "error", error: "operator_only" });

    const harnessTurn = await runRoutingPoolAction(
      "set_pool_placement",
      { poolId: "g1", placement: "fill" },
      {
        sessionKey: "agent:main:acp:harness-1",
        operatorDeviceTurn: {
          sessionKey: "agent:main:acp:harness-1",
          origin: { origin: "operator", passedOn: false },
        },
        rpc: rpcTyped,
        askAccess,
      },
    );
    expect(harnessTurn).toMatchObject({ status: "error", error: "operator_only" });

    expect(rpc).not.toHaveBeenCalled();
    expect(askAccess).not.toHaveBeenCalled();
  });

  it("raises a pool-assign confirm card on a teammate/agent turn, changes nothing until approved, then applies on approval", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-placement-card-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    closeRoutingStore();
    try {
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:via:cliproxy:a2", "anthropic:default"],
        strategy: { kind: "inherit" },
      });
      const rpc = vi.fn(async () => ({ pool: { id: "g1" } }));
      let capturedChange: unknown;
      const askAccess = vi.fn(async (params: { change: unknown }) => {
        capturedChange = params.change;
        return {
          ok: true as const,
          message: "Waiting for operator confirmation.",
          requestId: "req-g1-fill",
          question: "Main asks to set account placement for account pool G1 to fill.",
          alreadyAsked: false,
        };
      });

      const res = await runRoutingPoolAction(
        "set_pool_placement",
        { poolId: "g1", placement: "fill", reason: "Fill D2 before D1 in G1." },
        {
          sessionKey: teammateTurn.sessionKey,
          operatorDeviceTurn: teammateTurn,
          rpc: rpc as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>,
          askAccess: askAccess as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
        },
      );
      expect(res).toMatchObject({
        status: "pending",
        requiresConfirmation: true,
        requestId: "req-g1-fill",
        poolId: "g1",
        placement: "fill",
      });
      expect(rpc).not.toHaveBeenCalled();
      expect(askAccess).toHaveBeenCalledTimes(1);
      expect(capturedChange).toMatchObject({
        kind: "pool-assign",
        targetKind: "placement",
        poolId: "g1",
        poolName: "G1",
        targetId: "g1",
        coversChildren: true,
        placement: "fill",
      });
      // Pool is untouched until the operator approves the card.
      const { readAccountPool } = await import("../routing/pools-store.js");
      expect(readAccountPool("g1")?.placement).toBeUndefined();

      // Operator approves -> applies via shared applyPoolAssignRequest writer.
      await applyPoolAssignRequest(capturedChange as Parameters<typeof applyPoolAssignRequest>[0]);
      expect(readAccountPool("g1")?.placement).toBe("fill");
    } finally {
      closeRoutingStore();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("raises the card on the operator's own turn too (no direct write), applies only on Approve, clears on inherit/null, rejects invalid inputs, and blocks sandboxed turns", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-placement-operator-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    const configPath = join(tempDir, "1p.json");
    writeFileSync(
      configPath,
      JSON.stringify({ agents: { list: [{ id: "main" }, { id: "jailbot", sandbox: { mode: "all" } }] } }),
      "utf8",
    );
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    clearConfigCache();
    closeRoutingStore();
    try {
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:via:cliproxy:a2", "anthropic:default"],
        strategy: { kind: "inherit" },
      });
      const rpc = vi.fn(async () => ({ ok: true }));
      const asked: unknown[] = [];
      const askAccess = vi.fn(async (params: { change: unknown }) => {
        asked.push(params.change);
        return {
          ok: true as const,
          message: "Waiting for operator confirmation.",
          requestId: `req-${asked.length}`,
          question: "Main asks to set account placement for account pool G1.",
          alreadyAsked: false,
        };
      });
      const deps = {
        sessionKey: operatorTurn.sessionKey,
        operatorDeviceTurn: operatorTurn,
        rpc: rpc as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>,
        askAccess: askAccess as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
      };
      const approveLast = async () =>
        await applyPoolAssignRequest(asked.at(-1) as Parameters<typeof applyPoolAssignRequest>[0]);

      // An agent steered inside the operator's own chat must not change placement with no yes.
      const setFill = await runRoutingPoolAction("set_pool_placement", { poolId: "g1", placement: "fill" }, deps);
      expect(setFill).toMatchObject({
        status: "pending",
        requiresConfirmation: true,
        requestId: "req-1",
        poolId: "g1",
        placement: "fill",
      });
      expect(asked[0]).toMatchObject({
        kind: "pool-assign",
        targetKind: "placement",
        poolId: "g1",
        poolName: "G1",
        targetId: "g1",
        coversChildren: true,
        placement: "fill",
      });
      expect(readAccountPool("g1")?.placement).toBeUndefined();
      expect(rpc).not.toHaveBeenCalled();
      await approveLast();
      expect(readAccountPool("g1")?.placement).toBe("fill");

      // Sandboxed agent turn cannot reach set_pool_placement even with an operator origin.
      const sandboxedTurn = await runRoutingPoolAction(
        "set_pool_placement",
        { poolId: "g1", placement: "spread" },
        {
          sessionKey: "agent:jailbot:aa:visitor",
          agentId: "jailbot",
          operatorDeviceTurn: {
            sessionKey: "agent:jailbot:aa:visitor",
            agentId: "jailbot",
            origin: { origin: "operator", passedOn: false },
          },
          rpc: rpc as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>,
          askAccess: askAccess as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
        },
      );
      expect(sandboxedTurn).toMatchObject({ status: "error", error: "operator_only" });
      expect(askAccess).toHaveBeenCalledTimes(1);
      expect(readAccountPool("g1")?.placement).toBe("fill");

      const clearInherit = await runRoutingPoolAction(
        "set_pool_placement",
        { poolId: "g1", placement: "inherit" },
        deps,
      );
      expect(clearInherit).toMatchObject({ status: "pending", poolId: "g1", placement: null });
      expect(readAccountPool("g1")?.placement).toBe("fill");
      await approveLast();
      expect(readAccountPool("g1")?.placement).toBeUndefined();

      const clearNull = await runRoutingPoolAction("set_pool_placement", { poolId: "g1", placement: null }, deps);
      expect(clearNull).toMatchObject({ status: "pending", poolId: "g1", placement: null });
      expect(asked.at(-1)).toMatchObject({ targetKind: "placement", placement: null });
      expect(askAccess).toHaveBeenCalledTimes(3);

      const badPlacement = await runRoutingPoolAction(
        "set_pool_placement",
        { poolId: "g1", placement: "invalid" },
        deps,
      );
      expect(badPlacement).toMatchObject({ status: "error", error: "invalid_params" });

      const missingPool = await runRoutingPoolAction("set_pool_placement", { placement: "fill" }, deps);
      expect(missingPool).toMatchObject({ status: "error", error: "invalid_params" });
      expect(askAccess).toHaveBeenCalledTimes(3);
      expect(rpc).not.toHaveBeenCalled();
    } finally {
      closeRoutingStore();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      if (prevConfigPath === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
      }
      clearConfigCache();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("raises a confirm card on a scheduled-job operator turn (M7)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-placement-scheduled-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    closeRoutingStore();
    try {
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:default"],
        strategy: { kind: "inherit" },
      });
      const rpc = vi.fn(async () => ({ ok: true }));
      const askAccess = vi.fn(async () => ({
        ok: true as const,
        message: "Waiting for operator confirmation.",
        requestId: "req-g1-scheduled",
        question: "Main asks to set account placement for account pool G1 to fill.",
        alreadyAsked: false,
      }));
      const res = await runRoutingPoolAction(
        "set_pool_placement",
        { poolId: "g1", placement: "fill" },
        {
          sessionKey: operatorTurn.sessionKey,
          operatorDeviceTurn: {
            sessionKey: operatorTurn.sessionKey,
            origin: { origin: "operator", passedOn: false, scheduledJobs: ["daily-brief"] },
          },
          rpc: rpc as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>,
          askAccess: askAccess as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
        },
      );
      expect(res).toMatchObject({
        status: "pending",
        requiresConfirmation: true,
        requestId: "req-g1-scheduled",
        poolId: "g1",
        placement: "fill",
      });
      expect(rpc).not.toHaveBeenCalled();
      expect(askAccess).toHaveBeenCalledTimes(1);
      expect(readAccountPool("g1")?.placement).toBeUndefined();
    } finally {
      closeRoutingStore();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("holds pre-loss named-pool accounts out of Default when an approved set_pool_placement card applies during routing.db loss (#1119)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-placement-loss-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    process.env.PLAYER_ONE_AGENT_DIR = tempDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    clearRuntimeAuthProfileStoreSnapshots();
    resetRoutingDbDegradedWarnForTests();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(tempDir, "1p.db"));
    const dbPath = join(tempDir, "routing.db");
    setRoutingDbPathForTests(dbPath);
    try {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:acct-a": {
            type: "oauth",
            provider: "anthropic",
            access: "tok-a",
            refresh: "ref-a",
            expires: Date.now() + 3_600_000,
          },
          "anthropic:g1": {
            type: "oauth",
            provider: "anthropic",
            access: "tok-g1",
            refresh: "ref-g1",
            expires: Date.now() + 3_600_000,
          },
        },
      };
      writeFileSync(join(tempDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:acct-a"],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:g1"],
        strategy: { kind: "inherit" },
      });
      expect(isPoolFenceSeen()).toBe(true);

      // Simulate routing.db loss and empty recreation on a fenced install.
      closeRoutingStore();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      setRoutingDbPathForTests(dbPath);
      expect(isRoutingStoreAvailable()).toBe(false);
      expect(isRoutingStorePoolsLost()).toBe(true);

      let askedChange: unknown;
      const res = await runRoutingPoolAction(
        "set_pool_placement",
        { poolId: DEFAULT_ACCOUNT_POOL_ID, placement: "fill" },
        {
          sessionKey: operatorTurn.sessionKey,
          operatorDeviceTurn: operatorTurn,
          askAccess: vi.fn(async (params: { change: unknown }) => {
            askedChange = params.change;
            return {
              ok: true as const,
              message: "Waiting for operator confirmation.",
              requestId: "req-default-fill",
              question: "Main asks to set account placement for Default Pool to fill.",
              alreadyAsked: false,
            };
          }) as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
        },
      );
      expect(res).toMatchObject({ status: "pending", poolId: DEFAULT_ACCOUNT_POOL_ID, placement: "fill" });
      // The operator approves the card while routing.db is still lost.
      expect(isRoutingStorePoolsLost()).toBe(true);
      await applyPoolAssignRequest(askedChange as Parameters<typeof applyPoolAssignRequest>[0]);
      expect(isRoutingStoreAvailable()).toBe(true);
      expect(readPoolMembershipMarker()).toBeDefined();
      expect(
        reconcilePoolMembership({
          candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:g1" }],
        }),
      ).toEqual({ seeded: false, placed: [] });
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder ?? []).toEqual([]);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.placement).toBe("fill");
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      closeRoutingStore();
      closePlayerOneDb();
      setRoutingDbPathForTests(null);
      setPlayerOneDbPathForTests(null);
      resetRoutingDbDegradedWarnForTests();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("raises a pool-assign card for set_pool_harness_sign_ins and set_pool_allowed_harnesses, writing only on Approve and refusing non-operator turns", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-harness-card-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    process.env.PLAYER_ONE_CONFIG_PATH = join(tempDir, "1p.json");
    writeFileSync(
      join(tempDir, "1p.json"),
      JSON.stringify({ agents: { list: [{ id: "main" }, { id: "jailbot", sandbox: { mode: "all" } }] } }),
      "utf8",
    );
    clearConfigCache();
    closeRoutingStore();
    try {
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:default"],
        strategy: { kind: "inherit" },
      });

      const asked: Array<Record<string, unknown>> = [];
      const rpc = vi.fn(async () => ({ ok: true }));
      const askAccess = vi.fn(async (params: { change: Record<string, unknown> }) => {
        asked.push(params.change);
        return {
          ok: true as const,
          message: "Waiting for operator confirmation.",
          requestId: `req-${asked.length}`,
          question: "Approve pool change?",
          alreadyAsked: false,
        };
      });
      const refA = "google-antigravity:node-wsl-01~agy2-home";
      const deps = {
        sessionKey: operatorTurn.sessionKey,
        operatorDeviceTurn: operatorTurn,
        rpc: rpc as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>,
        askAccess: askAccess as unknown as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
        readAuthStore: (): AuthProfileStore => ({
          version: 1,
          profiles: {
            [refA]: {
              type: "machine",
              provider: "google-antigravity",
              nodeId: "node-wsl-01",
              home: "agy2-home",
              status: "signed-in",
              statusAt: Date.now(),
            },
          },
        }),
      };

      // 1. Operator turn raises a card for harnessSignInRefs and writes NOTHING before Approve.
      const askRefs = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "g1", harnessSignInRefs: [refA] },
        deps,
      );
      expect(askRefs).toMatchObject({
        status: "pending",
        requiresConfirmation: true,
        poolId: "g1",
        harnessSignInRefs: [refA],
      });
      expect(readAccountPool("g1")?.harnessSignInRefs).toBeUndefined();
      expect(rpc).not.toHaveBeenCalled();

      // Approve applies the change.
      await applyPoolAssignRequest(asked.at(-1) as Parameters<typeof applyPoolAssignRequest>[0]);
      expect(readAccountPool("g1")?.harnessSignInRefs).toEqual([refA]);

      // 2. Operator turn raises a card for allowedHarnesses and writes NOTHING before Approve.
      const askAllowed = await runRoutingPoolAction(
        "set_pool_allowed_harnesses",
        { poolId: "g1", allowedHarnesses: ["arc", "antigravity"] },
        deps,
      );
      expect(askAllowed).toMatchObject({
        status: "pending",
        requiresConfirmation: true,
        poolId: "g1",
        allowedHarnesses: ["arc", "antigravity"],
      });
      expect(readAccountPool("g1")?.allowedHarnesses).toBeUndefined();

      await applyPoolAssignRequest(asked.at(-1) as Parameters<typeof applyPoolAssignRequest>[0]);
      expect(readAccountPool("g1")?.allowedHarnesses).toEqual(["arc", "antigravity"]);

      // 3. Clearing both to null raises cards and writes only on Approve.
      const clearRefs = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "g1", harnessSignInRefs: null },
        deps,
      );
      expect(clearRefs).toMatchObject({ status: "pending", harnessSignInRefs: null });
      expect(readAccountPool("g1")?.harnessSignInRefs).toEqual([refA]);
      await applyPoolAssignRequest(asked.at(-1) as Parameters<typeof applyPoolAssignRequest>[0]);
      expect(readAccountPool("g1")?.harnessSignInRefs).toBeUndefined();

      const clearAllowed = await runRoutingPoolAction(
        "set_pool_allowed_harnesses",
        { poolId: "g1", allowedHarnesses: null },
        deps,
      );
      expect(clearAllowed).toMatchObject({ status: "pending", allowedHarnesses: null });
      expect(readAccountPool("g1")?.allowedHarnesses).toEqual(["arc", "antigravity"]);
      await applyPoolAssignRequest(asked.at(-1) as Parameters<typeof applyPoolAssignRequest>[0]);
      expect(readAccountPool("g1")?.allowedHarnesses).toBeUndefined();

      const asksAfterValid = askAccess.mock.calls.length;

      // 4. Invalid inputs are refused before raising any card.
      expect(
        await runRoutingPoolAction("set_pool_allowed_harnesses", { poolId: "g1", allowedHarnesses: [] }, deps),
      ).toMatchObject({ status: "error", error: "invalid_params" });
      expect(
        await runRoutingPoolAction("set_pool_allowed_harnesses", { poolId: "g1", allowedHarnesses: ["bogus"] }, deps),
      ).toMatchObject({ status: "error", error: "invalid_params" });
      expect(
        await runRoutingPoolAction(
          "set_pool_harness_sign_ins",
          { poolId: "g1", harnessSignInRefs: ["anthropic:default"] },
          deps,
        ),
      ).toMatchObject({ status: "error", error: "invalid_params" });
      expect(
        await runRoutingPoolAction("set_pool_harness_sign_ins", { poolId: "missing", harnessSignInRefs: [refA] }, deps),
      ).toMatchObject({ status: "error", error: "not_found" });
      expect(askAccess).toHaveBeenCalledTimes(asksAfterValid);

      // 5. Contact / sandboxed / harness / origin-less turns are refused with operator_only and raise NO card.
      for (const blockedCase of [
        { sessionKey: operatorTurn.sessionKey, operatorDeviceTurn: undefined },
        {
          sessionKey: operatorTurn.sessionKey,
          operatorDeviceTurn: {
            sessionKey: operatorTurn.sessionKey,
            origin: { origin: "contact" as const, passedOn: false },
          },
        },
        {
          sessionKey: "agent:jailbot:aa:visitor",
          agentId: "jailbot",
          operatorDeviceTurn: {
            sessionKey: "agent:jailbot:aa:visitor",
            agentId: "jailbot",
            origin: { origin: "operator" as const, passedOn: false },
          },
        },
        {
          sessionKey: "agent:main:acp:harness-1",
          operatorDeviceTurn: {
            sessionKey: "agent:main:acp:harness-1",
            origin: { origin: "operator" as const, passedOn: false },
          },
        },
      ]) {
        const resRefs = await runRoutingPoolAction(
          "set_pool_harness_sign_ins",
          { poolId: "g1", harnessSignInRefs: [refA] },
          { ...deps, ...blockedCase },
        );
        expect(resRefs).toMatchObject({ status: "error", error: "operator_only" });
        const resAllowed = await runRoutingPoolAction(
          "set_pool_allowed_harnesses",
          { poolId: "g1", allowedHarnesses: ["arc"] },
          { ...deps, ...blockedCase },
        );
        expect(resAllowed).toMatchObject({ status: "error", error: "operator_only" });
      }
      expect(askAccess).toHaveBeenCalledTimes(asksAfterValid);
      expect(rpc).not.toHaveBeenCalled();
    } finally {
      closeRoutingStore();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      if (prevConfigPath === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
      }
      clearConfigCache();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("records previous lists at raise time and refuses stale approvals on named and Default pools without writing", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-stale-card-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    closeRoutingStore();
    try {
      const refA = "google-antigravity:node-wsl-01~home-a";
      const refB = "google-antigravity:node-wsl-01~home-b";
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:default"],
        strategy: { kind: "inherit" },
        harnessSignInRefs: [refA],
        allowedHarnesses: ["arc"],
      });
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:default"],
        strategy: { kind: "inherit" },
        harnessSignInRefs: [refA],
        allowedHarnesses: ["arc"],
      });

      const asked: Array<Record<string, unknown>> = [];
      const deps = {
        sessionKey: operatorTurn.sessionKey,
        operatorDeviceTurn: operatorTurn,
        readAuthStore: (): AuthProfileStore => ({
          version: 1,
          profiles: {
            [refA]: {
              type: "machine",
              provider: "google-antigravity",
              nodeId: "node-wsl-01",
              home: "home-a",
              status: "signed-in",
              statusAt: Date.now(),
            },
            [refB]: {
              type: "machine",
              provider: "google-antigravity",
              nodeId: "node-wsl-01",
              home: "home-b",
              status: "signed-in",
              statusAt: Date.now(),
            },
          },
        }),
        askAccess: vi.fn(async (params: { change: Record<string, unknown> }) => {
          asked.push(params.change);
          return {
            ok: true as const,
            message: "Waiting for operator confirmation.",
            requestId: `req-${asked.length}`,
            question: "Approve?",
            alreadyAsked: false,
          };
        }) as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
      };

      // Agent asks to set G1 sign-ins to [A, B] while G1 holds [A].
      await runRoutingPoolAction("set_pool_harness_sign_ins", { poolId: "g1", harnessSignInRefs: [refA, refB] }, deps);
      const g1SignInChange = asked.at(-1)!;
      expect(g1SignInChange).toMatchObject({
        previousHarnessSignInRefs: [refA],
        harnessSignInRefs: [refA, refB],
      });

      // Operator removes A elsewhere before approving the old card.
      writeAccountPool({ ...readAccountPool("g1")!, harnessSignInRefs: null });
      await expect(
        applyPoolAssignRequest(g1SignInChange as Parameters<typeof applyPoolAssignRequest>[0]),
      ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
      // A must NOT come back.
      expect(readAccountPool("g1")?.harnessSignInRefs).toBeUndefined();

      // Same for allowedHarnesses on G1.
      await runRoutingPoolAction(
        "set_pool_allowed_harnesses",
        { poolId: "g1", allowedHarnesses: ["arc", "claude"] },
        deps,
      );
      const g1AllowedChange = asked.at(-1)!;
      expect(g1AllowedChange).toMatchObject({
        previousAllowedHarnesses: ["arc"],
        allowedHarnesses: ["arc", "claude"],
      });
      writeAccountPool({ ...readAccountPool("g1")!, allowedHarnesses: null });
      await expect(
        applyPoolAssignRequest(g1AllowedChange as Parameters<typeof applyPoolAssignRequest>[0]),
      ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
      expect(readAccountPool("g1")?.allowedHarnesses).toBeUndefined();

      // Same for Default Pool (both sign-ins and allowedHarnesses).
      await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: DEFAULT_ACCOUNT_POOL_ID, harnessSignInRefs: [refA, refB] },
        deps,
      );
      const defaultSignInChange = asked.at(-1)!;
      expect(defaultSignInChange).toMatchObject({
        previousHarnessSignInRefs: [refA],
        harnessSignInRefs: [refA, refB],
      });
      writeAccountPool({ ...readAccountPool(DEFAULT_ACCOUNT_POOL_ID)!, harnessSignInRefs: null });
      await expect(
        applyPoolAssignRequest(defaultSignInChange as Parameters<typeof applyPoolAssignRequest>[0]),
      ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.harnessSignInRefs).toBeUndefined();

      await runRoutingPoolAction(
        "set_pool_allowed_harnesses",
        { poolId: DEFAULT_ACCOUNT_POOL_ID, allowedHarnesses: ["arc", "antigravity"] },
        deps,
      );
      const defaultAllowedChange = asked.at(-1)!;
      expect(defaultAllowedChange).toMatchObject({
        previousAllowedHarnesses: ["arc"],
        allowedHarnesses: ["arc", "antigravity"],
      });
      writeAccountPool({ ...readAccountPool(DEFAULT_ACCOUNT_POOL_ID)!, allowedHarnesses: ["claude"] });
      await expect(
        applyPoolAssignRequest(defaultAllowedChange as Parameters<typeof applyPoolAssignRequest>[0]),
      ).rejects.toThrow(/this pool changed since it was asked, ask again/i);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.allowedHarnesses).toEqual(["claude"]);

      // An unchanged pool still applies cleanly.
      await runRoutingPoolAction(
        "set_pool_allowed_harnesses",
        { poolId: DEFAULT_ACCOUNT_POOL_ID, allowedHarnesses: ["claude", "antigravity"] },
        deps,
      );
      await applyPoolAssignRequest(asked.at(-1)! as Parameters<typeof applyPoolAssignRequest>[0]);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.allowedHarnesses).toEqual(["claude", "antigravity"]);
    } finally {
      closeRoutingStore();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("refuses missing/non-machine sign-in refs at raise time and populates display facts and cross-project warnings on added sign-ins", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-signin-facts-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(tempDir, "1p.db"));
    try {
      const refOwn = "google-antigravity:node-wsl-01~home-alpha";
      const refOther = "google-antigravity:node-wsl-01~home-beta";
      const refUnused = "google-antigravity:node-win-01";
      const refMissing = "google-antigravity:node-missing-01";
      const refRouted = "google-antigravity:node-routed-01";

      writeAccountPool({
        id: "alpha-pool",
        name: "Alpha Pool",
        isDefault: false,
        accountOrder: ["anthropic:a"],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "studio-pool",
        name: "Studio Pool",
        isDefault: false,
        accountOrder: ["anthropic:s"],
        strategy: { kind: "inherit" },
        harnessSignInRefs: [refOther],
      });
      writeAccountPool({
        id: "unattached-pool",
        name: "Unattached Pool",
        isDefault: false,
        accountOrder: ["anthropic:u"],
        strategy: { kind: "inherit" },
      });

      const projAlpha = createProject({ name: "Project Alpha" });
      const projBeta = createProject({ name: "Project Beta" });

      const now = Date.now();
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [refOwn]: {
            type: "machine",
            provider: "google-antigravity",
            nodeId: "node-wsl-01",
            home: "home-alpha",
            email: "alpha@example.com",
            status: "signed-in",
            statusAt: now,
            metadata: { displayName: "Alpha\nSignIn\u0007" },
          },
          [refOther]: {
            type: "machine",
            provider: "google-antigravity",
            nodeId: "node-wsl-01",
            home: "home-beta",
            email: "beta@example.com",
            status: "signed-in",
            statusAt: now,
            metadata: { displayName: "Beta Seat" },
          },
          [refUnused]: {
            type: "machine",
            provider: "google-antigravity",
            nodeId: "node-win-01",
            email: "unused@example.com",
            status: "signed-in",
            statusAt: now,
          },
          [refRouted]: {
            type: "api_key",
            provider: "google-antigravity",
            key: "inert-test-key", // secret-scan-ok -- inert test fixture
          },
        },
      };

      const asked: Array<Record<string, unknown>> = [];
      const deps: Parameters<typeof runRoutingPoolAction>[2] = {
        sessionKey: operatorTurn.sessionKey,
        operatorDeviceTurn: operatorTurn,
        readAuthStore: () => authStore,
        listProjects: () => [
          { id: projAlpha.id, name: "Project Alpha", defaultPoolId: "alpha-pool", allowedPools: ["alpha-pool"] },
          { id: projBeta.id, name: "Project Beta", defaultPoolId: "studio-pool", allowedPools: ["studio-pool"] },
        ],
        listMachines: () => [
          {
            name: "workstation-wsl",
            kind: "sidekick",
            nodeId: "node-wsl-01",
            setup: [],
            notes: "",
            provenance: { createdBy: "test", createdAt: now, updatedBy: "test", updatedAt: now },
          },
          {
            name: "workstation-win",
            kind: "sidekick",
            nodeId: "node-win-01",
            setup: [],
            notes: "",
            provenance: { createdBy: "test", createdAt: now, updatedBy: "test", updatedAt: now },
          },
        ],
        listAgentHarnesses: () => [
          { agentId: "coder-alpha", harness: "antigravity", machine: "workstation-wsl", signInHome: "home-alpha" },
          { agentId: "coder-beta", harness: "antigravity", machine: "workstation-wsl", signInHome: "home-beta" },
        ],
        listProjectIdsForAgents: (ids) => {
          const map = new Map<string, string[]>();
          for (const id of ids) {
            if (id === "coder-alpha") {
              map.set(id, [projAlpha.id]);
            } else if (id === "coder-beta") {
              map.set(id, [projBeta.id]);
            }
          }
          return map;
        },
        askAccess: vi.fn(async (params: { change: Record<string, unknown> }) => {
          asked.push(params.change);
          return {
            ok: true as const,
            message: "Waiting for operator confirmation.",
            requestId: `req-${asked.length}`,
            question: "Approve?",
            alreadyAsked: false,
          };
        }) as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
      };

      // Missing sign-in ref and non-machine credential ref are refused at raise time (no card raised).
      const missingRes = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "alpha-pool", harnessSignInRefs: [refMissing] },
        deps,
      );
      expect(missingRes).toMatchObject({ status: "error" });
      const routedRes = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "alpha-pool", harnessSignInRefs: [refRouted] },
        deps,
      );
      expect(routedRes).toMatchObject({ status: "error" });
      expect(asked).toHaveLength(0);

      // 1. Adding sign-in used by agents in another project carries the warning + other pool + sanitized displayName.
      const crossRes = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "alpha-pool", harnessSignInRefs: [refOther] },
        deps,
      );
      expect(crossRes).toMatchObject({ status: "pending" });
      expect(asked.at(-1)).toMatchObject({
        addedHarnessSignIns: [
          {
            profileId: refOther,
            displayName: "Beta Seat",
            harnessName: "Antigravity CLI",
            computerName: "workstation-wsl",
            home: "home-beta",
            account: "beta@example.com",
            otherPools: ["Studio Pool (paid by Studio Pool (studio-pool))"],
            usedByProjects: ["Project Beta"],
            otherProjectsWarning: ["Project Beta"],
          },
        ],
      });

      // 2. Adding sign-in used only in pool's own project names that project with NO warning and sanitizes displayName.
      const ownRes = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "alpha-pool", harnessSignInRefs: [refOwn] },
        deps,
      );
      expect(ownRes).toMatchObject({ status: "pending" });
      const ownAdded = (asked.at(-1) as { addedHarnessSignIns?: Array<Record<string, unknown>> })
        .addedHarnessSignIns?.[0];
      expect(ownAdded).toMatchObject({
        profileId: refOwn,
        displayName: "Alpha SignIn",
        computerName: "workstation-wsl",
        home: "home-alpha",
        account: "alpha@example.com",
        usedByProjects: ["Project Alpha"],
      });
      expect(ownAdded?.otherProjectsWarning).toBeUndefined();

      // 3. Adding sign-in that no agent uses yet has no usedByProjects / warning and still names computer, home, account.
      const unusedRes = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "alpha-pool", harnessSignInRefs: [refUnused] },
        deps,
      );
      expect(unusedRes).toMatchObject({ status: "pending" });
      const unusedAdded = (asked.at(-1) as { addedHarnessSignIns?: Array<Record<string, unknown>> })
        .addedHarnessSignIns?.[0];
      expect(unusedAdded).toMatchObject({
        profileId: refUnused,
        computerName: "workstation-win",
        account: "unused@example.com",
      });
      expect(unusedAdded?.home).toBeUndefined();
      expect(unusedAdded?.usedByProjects).toBeUndefined();
      expect(unusedAdded?.otherProjectsWarning).toBeUndefined();

      // 4. Pool serving no project sets poolServesNoProject: true and never sets otherProjectsWarning.
      const unattachedRes = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "unattached-pool", harnessSignInRefs: [refOther] },
        deps,
      );
      expect(unattachedRes).toMatchObject({ status: "pending" });
      const unattachedChange = asked.at(-1) as {
        poolServesNoProject?: boolean;
        addedHarnessSignIns?: Array<Record<string, unknown>>;
      };
      expect(unattachedChange.poolServesNoProject).toBe(true);
      expect(unattachedChange.addedHarnessSignIns?.[0]?.usedByProjects).toEqual(["Project Beta"]);
      expect(unattachedChange.addedHarnessSignIns?.[0]?.otherProjectsWarning).toBeUndefined();
    } finally {
      closeRoutingStore();
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("uses effectiveAllowedPoolsForProject so a project whose non-empty allowedPools excludes the target pool carries the another-project warning even if defaultPoolId names it", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "routing-pools-served-rule-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    closeRoutingStore();
    try {
      const refGamma = "google-antigravity:node-wsl-01~home-gamma";
      const now = Date.now();
      writeAccountPool({
        id: "alpha-pool",
        name: "Alpha Pool",
        isDefault: false,
        accountOrder: ["anthropic:a"],
        strategy: { kind: "inherit" },
      });

      const asked: Array<Record<string, unknown>> = [];
      const res = await runRoutingPoolAction(
        "set_pool_harness_sign_ins",
        { poolId: "alpha-pool", harnessSignInRefs: [refGamma] },
        {
          sessionKey: operatorTurn.sessionKey,
          operatorDeviceTurn: operatorTurn,
          readAuthStore: (): AuthProfileStore => ({
            version: 1,
            profiles: {
              [refGamma]: {
                type: "machine",
                provider: "google-antigravity",
                nodeId: "node-wsl-01",
                home: "home-gamma",
                email: "gamma@example.com",
                status: "signed-in",
                statusAt: now,
              },
            },
          }),
          listProjects: () => [
            // Alpha Pool serves Project Alpha (so Alpha Pool is attached to a project).
            { id: "proj-alpha", name: "Project Alpha", allowedPools: ["alpha-pool"] },
            // Project Gamma has defaultPoolId='alpha-pool', but its non-empty allowedPools excludes 'alpha-pool'.
            // Per effectiveAllowedPoolsForProject, Project Gamma is NOT served by alpha-pool.
            {
              id: "proj-gamma",
              name: "Project Gamma",
              defaultPoolId: "alpha-pool",
              allowedPools: ["studio-pool"],
            },
          ],
          listMachines: () => [
            {
              name: "workstation-wsl",
              kind: "sidekick",
              nodeId: "node-wsl-01",
              setup: [],
              notes: "",
              provenance: { createdBy: "test", createdAt: now, updatedBy: "test", updatedAt: now },
            },
          ],
          listAgentHarnesses: () => [
            { agentId: "coder-gamma", harness: "antigravity", machine: "workstation-wsl", signInHome: "home-gamma" },
          ],
          listProjectIdsForAgents: () => new Map([["coder-gamma", ["proj-gamma"]]]),
          askAccess: vi.fn(async (params: { change: Record<string, unknown> }) => {
            asked.push(params.change);
            return {
              ok: true as const,
              message: "Waiting for operator confirmation.",
              requestId: "req-gamma",
              question: "Approve?",
              alreadyAsked: false,
            };
          }) as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
        },
      );

      expect(res).toMatchObject({ status: "pending" });
      expect(asked.at(-1)).toMatchObject({
        addedHarnessSignIns: [
          {
            profileId: refGamma,
            usedByProjects: ["Project Gamma"],
            otherProjectsWarning: ["Project Gamma"],
          },
        ],
      });
    } finally {
      closeRoutingStore();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "seeds Default Pool from auth store when approving harness-sign-ins, allowed-harnesses, or placement on a never-stored Default Pool",
    async () => {
      const cases: Array<{
        label: string;
        change: Parameters<typeof applyPoolAssignRequest>[0];
        assertApplied: (pool: ReturnType<typeof readAccountPool>) => void;
      }> = [
        {
          label: "harness-sign-ins",
          change: {
            kind: "pool-assign",
            poolId: DEFAULT_ACCOUNT_POOL_ID,
            poolName: DEFAULT_ACCOUNT_POOL_NAME,
            payerSummary: "Default Pool (instance default accounts)",
            targetKind: "harness-sign-ins",
            targetId: DEFAULT_ACCOUNT_POOL_ID,
            coversChildren: true,
            previousHarnessSignInRefs: null,
            harnessSignInRefs: ["google-antigravity:node-wsl-01"],
          },
          assertApplied: (pool) => {
            expect(pool?.harnessSignInRefs).toEqual(["google-antigravity:node-wsl-01"]);
          },
        },
        {
          label: "allowed-harnesses",
          change: {
            kind: "pool-assign",
            poolId: DEFAULT_ACCOUNT_POOL_ID,
            poolName: DEFAULT_ACCOUNT_POOL_NAME,
            payerSummary: "Default Pool (instance default accounts)",
            targetKind: "allowed-harnesses",
            targetId: DEFAULT_ACCOUNT_POOL_ID,
            coversChildren: true,
            previousAllowedHarnesses: null,
            allowedHarnesses: ["arc", "claude"],
          },
          assertApplied: (pool) => {
            expect(pool?.allowedHarnesses).toEqual(["arc", "claude"]);
          },
        },
        {
          label: "placement",
          change: {
            kind: "pool-assign",
            poolId: DEFAULT_ACCOUNT_POOL_ID,
            poolName: DEFAULT_ACCOUNT_POOL_NAME,
            payerSummary: "Default Pool (instance default accounts)",
            targetKind: "placement",
            targetId: DEFAULT_ACCOUNT_POOL_ID,
            coversChildren: true,
            placement: "fill",
          },
          assertApplied: (pool) => {
            expect(pool?.placement).toBe("fill");
          },
        },
      ];

      for (const testCase of cases) {
        const tempDir = mkdtempSync(join(tmpdir(), `routing-pools-unseeded-default-${testCase.label}-`));
        const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
        const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
        const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
        process.env.PLAYER_ONE_STATE_DIR = tempDir;
        process.env.PLAYER_ONE_AGENT_DIR = tempDir;
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
        clearRuntimeAuthProfileStoreSnapshots();
        resetRoutingDbDegradedWarnForTests();
        closeRoutingStore();
        closePlayerOneDb();
        setPlayerOneDbPathForTests(join(tempDir, "1p.db"));
        setRoutingDbPathForTests(join(tempDir, "routing.db"));

        try {
          const now = Date.now();
          const store: AuthProfileStore = {
            version: 1,
            profiles: {
              "anthropic:acct-a": {
                type: "oauth",
                provider: "anthropic",
                access: "tok-a",
                refresh: "ref-a",
                expires: now + 3_600_000,
              },
              "anthropic:acct-b": {
                type: "api_key",
                provider: "anthropic",
                key: "sk-inert-b", // secret-scan-ok -- inert test fixture
              },
              "openai:acct-c": {
                type: "api_key",
                provider: "openai",
                key: "sk-inert-c", // secret-scan-ok -- inert test fixture
              },
              "google-antigravity:node-wsl-01": {
                type: "machine",
                provider: "google-antigravity",
                nodeId: "node-wsl-01",
                status: "signed-in",
                statusAt: now,
              },
            },
            order: {
              anthropic: ["anthropic:acct-b", "anthropic:acct-a"],
              openai: ["openai:acct-c"],
            },
          };
          writeFileSync(join(tempDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
          writeRoutingTable({
            providerOrder: ["openai", "anthropic"],
          });

          expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID), `${testCase.label}: unseeded before`).toBeUndefined();
          expect(resolveAuthProfileOrder({ store, provider: "anthropic" })).toEqual([
            "anthropic:acct-b",
            "anthropic:acct-a",
          ]);
          expect(resolveAuthProfileOrder({ store, provider: "openai" })).toEqual(["openai:acct-c"]);

          await applyPoolAssignRequest(testCase.change);

          const storedDefault = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
          expect(storedDefault?.accountOrder, `${testCase.label}: seeded accountOrder`).toEqual([
            "openai:acct-c",
            "anthropic:acct-b",
            "anthropic:acct-a",
          ]);
          testCase.assertApplied(storedDefault);
          // Unpinned chats must still resolve accounts through the stored Default Pool.
          expect(
            resolveAuthProfileOrder({ store, provider: "anthropic" }),
            `${testCase.label}: anthropic order`,
          ).toEqual(["anthropic:acct-b", "anthropic:acct-a"]);
          expect(resolveAuthProfileOrder({ store, provider: "openai" }), `${testCase.label}: openai order`).toEqual([
            "openai:acct-c",
          ]);
        } finally {
          clearRuntimeAuthProfileStoreSnapshots();
          closeRoutingStore();
          closePlayerOneDb();
          setRoutingDbPathForTests(null);
          setPlayerOneDbPathForTests(null);
          resetRoutingDbDegradedWarnForTests();
          if (prevStateDir === undefined) {
            delete process.env.PLAYER_ONE_STATE_DIR;
          } else {
            process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
          }
          if (prevAgentDir === undefined) {
            delete process.env.PLAYER_ONE_AGENT_DIR;
          } else {
            process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
          }
          if (prevSingleStore === undefined) {
            delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
          } else {
            process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
          }
          rmSync(tempDir, { recursive: true, force: true });
        }
      }
    },
  );
});
