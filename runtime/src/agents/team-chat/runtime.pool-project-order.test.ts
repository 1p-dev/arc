import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createInheritedOperatorPoolProver } from "../../gateway/inherited-operator-pool-proof.js";
import type { SessionsPatchParams } from "../../gateway/protocol/index.js";
import { resolveSessionStoreKey } from "../../gateway/session-utils.lookup.js";
import { applySessionsPatchToStore } from "../../gateway/sessions-patch.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../../projects/entity-presence.js";
import {
  createProject,
  getSessionProjectId,
  hasSessionProjectAssignment,
  linkEntity,
  reconcileRequiredAgentProjectLinks,
  setSessionProjectId,
  setSystemAgentIds,
  updateProject,
} from "../../projects/store.js";
import { holdPhoneLineCall } from "../../voice/phone-line-calls.js";
import { applyPoolAssignRequest } from "../routing/pool-assign-request.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { sessionRowPoolInput, setInheritedOperatorPoolProver } from "../routing/session-pool-rule.js";
import { grantPoolSpawn, setRoutingDbPathForTests } from "../routing/store.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "./thread-store.js";

const permissionMocks = vi.hoisted(() => ({
  askForAccess: vi.fn(),
}));

vi.mock("../tools/permission-request-tool.js", () => ({
  askForAccess: permissionMocks.askForAccess,
}));

const { createAgentChatRuntime } = await import("./runtime.js");

const STARTER = "agent:main:main";

function testConfig(): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main" }, { id: "researcher" }, { id: "local-lead" }] },
    tools: { sessions: { visibility: "all" } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

describe("teammate action=start records child project before sessions.patch pool guard", () => {
  let tmpDir = "";
  let store: Record<string, SessionEntry>;
  let testingProjectId = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-pool-project-order-"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setTeamChatDbPathForTests(path.join(tmpDir, "team-chat.db"));
    setSystemAgentIds([]);

    permissionMocks.askForAccess.mockReset();
    permissionMocks.askForAccess.mockResolvedValue({
      ok: true,
      requestId: "req-pool-1",
      question: "Allow cross-payer pool?",
      message: "Confirmation requested.",
    });

    writeAccountPool({
      id: "kimi-code-pool",
      name: "Kimi Code Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "codex-pool",
      name: "Codex Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "client-b",
      name: "Client B",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });

    const testing = createProject({
      name: "Harness Testing",
      allowedPools: ["default", "kimi-code-pool"],
    });
    testingProjectId = testing.id;
    reconcileRequiredAgentProjectLinks();
    linkEntity("agent", "researcher", testingProjectId);

    store = {
      [STARTER]: { sessionId: "s-main", updatedAt: 1 } as SessionEntry,
    };
  });

  afterEach(() => {
    closeTeamChatThreadStore();
    setTeamChatDbPathForTests(null);
    setRoutingDbPathForTests(null);
    setSystemAgentIds([]);
    clearProjectEntityPresenceChecks();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeRuntime(opts?: {
    agentSessionKey?: string;
    projectOf?: (sessionKey: string) => string | undefined;
    beforePatch?: (params: SessionsPatchParams) => void;
    labelTakeover?: Partial<import("./runtime-thread.js").TeamChatRuntimeDeps["labelTakeover"]>;
    startProject?: import("./start-project.js").StartProjectDeps;
  }) {
    const starterKey = opts?.agentSessionKey ?? STARTER;
    const cfg = testConfig();
    const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-1",
      status: "queued" as const,
    }));
    const callGateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "sessions.create") {
        const key = typeof request.params?.key === "string" ? request.params.key : "";
        const parentSessionKey =
          typeof request.params?.parentSessionKey === "string"
            ? // As the real handler stores it.
              resolveSessionStoreKey({ cfg, sessionKey: request.params.parentSessionKey })
            : undefined;
        const applied = await applySessionsPatchToStore({
          cfg,
          store,
          storeKey: key,
          parentSessionKey,
          patch: {
            key,
            label: typeof request.params?.label === "string" ? request.params.label : undefined,
          },
        });
        if (!applied.ok) {
          throw new Error(applied.error.message);
        }
        return { ok: true, entry: applied.entry };
      }
      if (request.method === "sessions.patch") {
        const patch = request.params as SessionsPatchParams;
        opts?.beforePatch?.(patch);
        const applied = await applySessionsPatchToStore({
          cfg,
          store,
          storeKey: patch.key,
          patch,
        });
        if (!applied.ok) {
          throw new Error(applied.error.message);
        }
        return {
          ok: true,
          entry: applied.entry,
          ...(applied.modelRefused ? { modelRefused: applied.modelRefused } : {}),
        };
      }
      if (request.method === "sessions.delete") {
        const key = typeof request.params?.key === "string" ? request.params.key : "";
        delete store[key];
        return { ok: true };
      }
      throw new Error(`unexpected gateway method ${request.method}`);
    });

    const run = createAgentChatRuntime(
      {
        agentSessionKey: starterKey,
        config: cfg,
        callGateway: callGateway as never,
        loadSessionEntry: ((key: string) => ({
          cfg,
          storePath: "",
          store,
          entry: store[key],
          canonicalKey: key,
        })) as never,
      },
      {
        deliverSessionInput: deliver,
        projectOf: opts?.projectOf ?? (() => undefined),
        resolveAgentProjectScope: () => ({
          projectId: getSessionProjectId(starterKey),
          agentIds: new Set(["main", "researcher", "local-lead"]),
        }),
        ...(opts?.labelTakeover ? { labelTakeover: opts.labelTakeover as never } : {}),
        ...(opts?.startProject ? { startProject: opts.startProject } : {}),
      },
    );
    return { run, deliver, callGateway };
  }

  it("allows an allowed project pool when starting by project name, by project UUID, and by inherited project", async () => {
    const { run, deliver } = makeRuntime();

    // 1a: Named project by exact name ("Harness Testing").
    const byName = await run({
      action: "start",
      agentId: "researcher",
      project: "Harness Testing",
      poolId: "kimi-code-pool",
      message: "Run check by name",
    });
    expect(byName.details).toMatchObject({ status: "accepted" });
    const byNameKey = (byName.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(byNameKey)).toBe(testingProjectId);
    expect(store[byNameKey]?.poolId).toBe("kimi-code-pool");
    expect(store[byNameKey]?.poolAssignedBy).toBe("agent");

    // 1b: Named project by UUID.
    const byUuid = await run({
      action: "start",
      agentId: "researcher",
      project: testingProjectId,
      poolId: "kimi-code-pool",
      message: "Run check by uuid",
    });
    expect(byUuid.details).toMatchObject({ status: "accepted" });
    const byUuidKey = (byUuid.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(byUuidKey)).toBe(testingProjectId);
    expect(store[byUuidKey]?.poolId).toBe("kimi-code-pool");
    expect(store[byUuidKey]?.poolAssignedBy).toBe("agent");

    // 1c: Starter is already in Harness Testing (with session_index miss: projectOf returns undefined)
    // and omits `project`, OR names `project: "Harness Testing"` (where readStartProject returns projectId: undefined).
    setSessionProjectId(STARTER, testingProjectId);
    const inherited = await run({
      action: "start",
      agentId: "researcher",
      poolId: "kimi-code-pool",
      message: "Run check inheriting project",
    });
    expect(inherited.details).toMatchObject({ status: "accepted" });
    const inheritedKey = (inherited.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(inheritedKey)).toBe(testingProjectId);
    expect(store[inheritedKey]?.poolId).toBe("kimi-code-pool");

    const sameProjectNamed = await run({
      action: "start",
      agentId: "researcher",
      project: "Harness Testing",
      poolId: "kimi-code-pool",
      message: "Run check naming own project",
    });
    expect(sameProjectNamed.details).toMatchObject({ status: "accepted" });
    const sameProjectKey = (sameProjectNamed.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(sameProjectKey)).toBe(testingProjectId);
    expect(store[sameProjectKey]?.poolId).toBe("kimi-code-pool");
    expect(deliver).toHaveBeenCalledTimes(4);
    expect(permissionMocks.askForAccess).not.toHaveBeenCalled();
  });

  it.each(["voice:15550001111", "voice:call:call-1"])(
    "starts a teammate during a phone call on the call's pool, and on no other (%s)",
    async (caller) => {
      store[caller] = { sessionId: "s-call", updatedAt: 1 } as SessionEntry;
      const { run } = makeRuntime({ agentSessionKey: caller });
      const start = (poolId?: string) =>
        run({ action: "start", agentId: "researcher", message: "Look up the order", ...(poolId ? { poolId } : {}) });
      const release = holdPhoneLineCall(caller, "client-b");
      try {
        const elsewhere = await start("kimi-code-pool");
        // Said of the call, since the line or the project may have named the pool.
        expect(elsewhere.details).toMatchObject({
          status: "error",
          error: expect.stringContaining('This phone call pays from account pool "client-b"'),
        });
        expect(Object.keys(store)).toEqual([STARTER, caller]);
        for (const named of [undefined, "client-b"]) {
          const result = await start(named);
          expect(result.details).toMatchObject({ status: "accepted" });
          expect(store[(result.details as { sessionKey: string }).sessionKey]).toMatchObject({
            poolId: "client-b",
            poolAssignedBy: "inherited",
            poolInheritedFromOperator: true,
          });
        }
      } finally {
        release();
      }
      expect(store[caller]).not.toHaveProperty("poolId");
      expect(permissionMocks.askForAccess).not.toHaveBeenCalled();
    },
  );

  it("takes over no position under another manager during a phone call, since that manager's pool would pay", async () => {
    const caller = "voice:15550001111";
    store[caller] = { sessionId: "s-call", updatedAt: 1 } as SessionEntry;
    const claim = vi.fn();
    const { run } = makeRuntime({
      agentSessionKey: caller,
      labelTakeover: {
        plan: async () => ({
          kind: "planned",
          mode: "take-over",
          label: "orders",
          holderKey: "agent:researcher:subagent:old",
          agentId: "researcher",
          movedTo: "orders~old",
          claimLabel: "orders~new",
          parentKey: "agent:main:subagent:manager",
          position: {},
          endedAs: "ended" as never,
        }),
        claim,
      },
    });
    const release = holdPhoneLineCall(caller, "client-b");
    try {
      const result = await run({
        action: "start",
        agentId: "researcher",
        label: "orders",
        message: "Look up the order",
      });
      expect(JSON.stringify(result.details)).toContain("under another manager");
      expect(JSON.stringify(result.details)).toContain("the call's own account pool");
    } finally {
      release();
    }
    expect(claim).not.toHaveBeenCalled();
    expect(Object.keys(store)).toEqual([STARTER, caller]);
  });

  describe("a teammate of another agent in a project with no pool settings", () => {
    afterEach(() => {
      setInheritedOperatorPoolProver(undefined);
    });

    async function startResearcher() {
      const bare = createProject({ name: "No Pool Settings" });
      linkEntity("agent", "researcher", bare.id);
      setSessionProjectId(STARTER, bare.id);
      const reportUnproven = vi.fn();
      setInheritedOperatorPoolProver({ prove: () => ({ kind: "unproven", cause: "no_parent" }), reportUnproven });
      const { run } = makeRuntime();
      const result = await run({ action: "start", agentId: "researcher", message: "Look something up" });
      expect(result.details).toMatchObject({ status: "accepted" });
      const childKey = (result.details as { sessionKey: string }).sessionKey;
      return { child: store[childKey], childKey, reportUnproven };
    }

    it("stores no pool the teammate wouldn't pay from, so its first paying turn reports nothing", async () => {
      writeAgentPool("main", "client-b");

      const { child, childKey, reportUnproven } = await startResearcher();

      expect(child?.spawnedBy).toBe(STARTER);
      expect(child?.poolId).toBeUndefined();
      expect(child?.poolAssignedBy).toBeUndefined();
      expect(sessionRowPoolInput(child, { sessionKey: childKey })).toEqual({});
      expect(reportUnproven).not.toHaveBeenCalled();
    });

    it("stores the pool the operator picked for the starter, with the mark", async () => {
      store[STARTER] = {
        sessionId: "s-main",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
      } as SessionEntry;

      const { child } = await startResearcher();

      expect(child).toMatchObject({ poolId: "client-b", poolAssignedBy: "inherited", poolInheritedFromOperator: true });
    });
  });

  describe("an older child chat starting a teammate", () => {
    const GRANDPARENT = "agent:main:aa:grandparent";
    const unreadableKeys = new Set<string>();
    afterEach(() => {
      setInheritedOperatorPoolProver(undefined);
      unreadableKeys.clear();
    });

    function oldStarterOnPoolPickedBy(pickedBy: "agent" | "operator") {
      setSessionProjectId(STARTER, testingProjectId);
      store[GRANDPARENT] = {
        sessionId: "s-grand",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: pickedBy,
      } as SessionEntry;
      // As 4.0.74 wrote it: inherited, no mark.
      store[STARTER] = {
        sessionId: "s-main",
        updatedAt: 2,
        spawnedBy: GRANDPARENT,
        poolId: "client-b",
        poolAssignedBy: "inherited",
      } as SessionEntry;
      setInheritedOperatorPoolProver(
        createInheritedOperatorPoolProver(
          {
            readRow: (key) => {
              if (unreadableKeys.has(key)) {
                throw new Error("sessions.db locked");
              }
              return store[key];
            },
          },
          undefined,
          { write: async () => false },
          {
            markSince: () => "2026-12-22T00:30:00.000Z",
            createdAtOf: () => "2026-12-10T09:00:00.000Z",
            keyOfSessionId: () => STARTER,
          },
        ),
      );
    }

    it("starts the teammate on the project's pools, with no mark, though the starter keeps its own", async () => {
      oldStarterOnPoolPickedBy("agent");
      const { run } = makeRuntime();

      const result = await run({ action: "start", agentId: "researcher", message: "Teammate of an old chat" });

      expect(result.details).toMatchObject({ status: "accepted" });
      const childKey = (result.details as { sessionKey: string }).sessionKey;
      expect(store[childKey]?.poolId).not.toBe("client-b");
      expect(store[childKey]?.poolInheritedFromOperator).toBeUndefined();
    });

    it("refuses the start, before sessions.create, when the old starter's chain can't be read", async () => {
      oldStarterOnPoolPickedBy("agent");
      unreadableKeys.add(GRANDPARENT);
      const { run, callGateway, deliver } = makeRuntime();

      const result = await run({ action: "start", agentId: "researcher", message: "Should not start" });

      expect(result.details).toMatchObject({ status: "error" });
      expect(String((result.details as { error?: string }).error)).toContain("can't be confirmed");
      expect(callGateway).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
    });

    it("starts in another project on that project's own pools when the old starter's chain can't be read", async () => {
      oldStarterOnPoolPickedBy("agent");
      unreadableKeys.add(GRANDPARENT);
      const other = createProject({
        name: "Other Project",
        defaultPoolId: "codex-pool",
        allowedPools: ["codex-pool"],
      });
      linkEntity("agent", "researcher", other.id);
      const { run } = makeRuntime();

      const result = await run({
        action: "start",
        agentId: "researcher",
        project: other.id,
        message: "Work in the other project",
      });

      expect(result.details).toMatchObject({ status: "accepted" });
      const childKey = (result.details as { sessionKey: string }).sessionKey;
      expect(getSessionProjectId(childKey)).toBe(other.id);
      expect(store[childKey]?.poolId).toBeUndefined();
      expect(store[childKey]?.poolInheritedFromOperator).toBeUndefined();
    });

    it("refuses a start that names the starter's own project when that chain can't be read", async () => {
      oldStarterOnPoolPickedBy("agent");
      unreadableKeys.add(GRANDPARENT);
      const { run, callGateway } = makeRuntime();

      const result = await run({
        action: "start",
        agentId: "researcher",
        project: "Harness Testing",
        message: "Should not start",
      });

      expect(result.details).toMatchObject({ status: "error" });
      expect(String((result.details as { error?: string }).error)).toContain("can't be confirmed");
      expect(callGateway).not.toHaveBeenCalled();
    });

    it("asks the operator when the start names the pool the starter only keeps because it's old", async () => {
      oldStarterOnPoolPickedBy("agent");
      const { run, callGateway } = makeRuntime();

      const result = await run({
        action: "start",
        agentId: "researcher",
        poolId: "client-b",
        message: "Name the old pool",
      });

      expect(result.details).toMatchObject({ status: "pending", requiresConfirmation: true, poolId: "client-b" });
      expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);
      expect(callGateway).not.toHaveBeenCalled();
    });

    it("passes the operator's pool on, marked and with no question, whether or not the start names it", async () => {
      oldStarterOnPoolPickedBy("operator");
      const { run } = makeRuntime();

      for (const named of [{}, { poolId: "client-b" }]) {
        const result = await run({ action: "start", agentId: "researcher", message: "Carry the pool on", ...named });

        expect(result.details).toMatchObject({ status: "accepted" });
        const childKey = (result.details as { sessionKey: string }).sessionKey;
        expect(store[childKey]).toMatchObject({
          poolId: "client-b",
          poolAssignedBy: "inherited",
          poolInheritedFromOperator: true,
        });
      }
      expect(permissionMocks.askForAccess).not.toHaveBeenCalled();
    });
  });

  it("refuses a pool outside allowedPools and leaves no orphaned session_projects row on rollback", async () => {
    const { run, deliver, callGateway } = makeRuntime();

    // 2a: Pool outside allowedPools triggers operator confirmation before creating any session.
    const blocked = await run({
      action: "start",
      agentId: "researcher",
      project: "Harness Testing",
      poolId: "codex-pool",
      message: "Try unauthorized pool",
    });
    expect(blocked.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "codex-pool",
    });
    expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);
    expect(callGateway).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();

    // 2b: Defense-in-depth rollback — if allowedPools narrows before sessions.patch runs,
    // sessions.patch rejects with cross_payer_confirmation_required and rollback clears session_projects.
    let attemptedChildKey = "";
    const raced = makeRuntime({
      beforePatch: (patch) => {
        if (patch.key !== STARTER && patch.poolId === "kimi-code-pool") {
          attemptedChildKey = patch.key;
          updateProject(testingProjectId, { allowedPools: ["default"] });
        }
      },
    });
    const refused = await raced.run({
      action: "start",
      agentId: "researcher",
      project: "Harness Testing",
      poolId: "kimi-code-pool",
      message: "Race pool revocation",
    });
    expect(refused.details).toMatchObject({ status: "error" });
    expect(String((refused.details as { error?: string }).error)).toContain("cross_payer_confirmation_required");
    expect(attemptedChildKey).toBeTruthy();
    expect(store[attemptedChildKey]).toBeUndefined();
    expect(hasSessionProjectAssignment(attemptedChildKey)).toBe(false);
    expect(raced.deliver).not.toHaveBeenCalled();
  });

  it("inherits an operator-approved poolCoversChildren=true cross-payer pool via sessions.create + sessions.patch and respects poolCoversChildren=false", async () => {
    setSessionProjectId(STARTER, testingProjectId);
    store[STARTER] = {
      sessionId: "s-main",
      updatedAt: 2,
      poolId: "client-b",
      poolAssignedBy: "operator",
      poolCoversChildren: true,
    } as SessionEntry;

    const { run } = makeRuntime();

    // Implicit inheritance (no poolId arg).
    const implicitChild = await run({
      action: "start",
      agentId: "researcher",
      message: "Inherit parent pool implicitly",
    });
    expect(implicitChild.details).toMatchObject({ status: "accepted" });
    const implicitKey = (implicitChild.details as { sessionKey: string }).sessionKey;
    expect(store[implicitKey]?.poolId).toBe("client-b");
    expect(store[implicitKey]?.poolAssignedBy).toBe("inherited");

    // Explicit poolId matching already-approved parent pool.
    const explicitChild = await run({
      action: "start",
      agentId: "researcher",
      poolId: "client-b",
      message: "Inherit parent pool explicitly",
    });
    expect(explicitChild.details).toMatchObject({ status: "accepted" });
    const explicitKey = (explicitChild.details as { sessionKey: string }).sessionKey;
    expect(store[explicitKey]?.poolId).toBe("client-b");
    expect(store[explicitKey]?.poolAssignedBy).toBe("inherited");
    expect(permissionMocks.askForAccess).not.toHaveBeenCalled();

    // When parent has poolCoversChildren: false, requesting "client-b" must ask for confirmation.
    store[STARTER] = {
      sessionId: "s-main",
      updatedAt: 3,
      poolId: "client-b",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    } as SessionEntry;
    const deniedChild = await run({
      action: "start",
      agentId: "researcher",
      poolId: "client-b",
      message: "Should not inherit when coversChildren is false",
    });
    expect(deniedChild.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "client-b",
    });
    expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);
  });

  it("approving a teammate start cross-pool card applies only to the new child and its children, leaving the parent pool and model unchanged (T-1212)", async () => {
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a8"],
      strategy: { kind: "inherit" },
    });
    const localOne = createProject({
      name: "Example Org",
      defaultPoolId: "g1",
      allowedPools: ["g1"],
    });
    linkEntity("agent", "local-lead", localOne.id);
    linkEntity("agent", "researcher", localOne.id);

    const parentKey = "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7";
    setSessionProjectId(parentKey, localOne.id);
    store[parentKey] = {
      sessionId: "16ff7ec2-76d0-41c8-88c3-9009e61c8389",
      updatedAt: 10,
      poolId: "g1",
      poolAssignedBy: "operator",
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
    } as SessionEntry;

    const { run } = makeRuntime({ agentSessionKey: parentKey });

    // 1. Cross-pool start raises a targetKind="spawn" card targeting the parent for a child-only grant.
    const pending = await run({
      action: "start",
      agentId: "local-lead",
      poolId: "codex-pool",
      message: "Start Local Co-op planner on Codex Pool",
    });
    expect(pending.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "codex-pool",
      coversChildren: true,
    });
    expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);
    const askedCall = permissionMocks.askForAccess.mock.calls[0]?.[0] as {
      change: PoolAssignRequestChange;
    };
    expect(askedCall.change).toMatchObject({
      kind: "pool-assign",
      poolId: "codex-pool",
      targetKind: "spawn",
      targetId: parentKey,
      coversChildren: true,
      projectName: "Example Org",
    });

    // 2. Operator approves the card: parent session pool and model pin must NOT move.
    const writeSessionPoolSpy = vi.fn(async () => {});
    await applyPoolAssignRequest(askedCall.change, {
      writeSessionPool: writeSessionPoolSpy,
    });
    expect(writeSessionPoolSpy).not.toHaveBeenCalled();
    expect(store[parentKey]?.poolId).toBe("g1");
    expect(store[parentKey]?.poolAssignedBy).toBe("operator");
    expect(store[parentKey]?.providerOverride).toBe("anthropic");
    expect(store[parentKey]?.modelOverride).toBe("claude-opus-5-5");

    // 3. Parent retries the start: child receives codex-pool as operator-approved, parent stays on g1/Opus.
    const started = await run({
      action: "start",
      agentId: "local-lead",
      poolId: "codex-pool",
      message: "Start Local Co-op planner on Codex Pool",
    });
    expect(started.details).toMatchObject({ status: "accepted" });
    const childKey = (started.details as { sessionKey: string }).sessionKey;
    expect(store[childKey]?.poolId).toBe("codex-pool");
    expect(store[childKey]?.poolAssignedBy).toBe("operator");
    expect(store[childKey]?.poolCoversChildren).toBe(true);
    expect(store[parentKey]?.poolId).toBe("g1");
    expect(store[parentKey]?.poolAssignedBy).toBe("operator");
    expect(store[parentKey]?.providerOverride).toBe("anthropic");
    expect(store[parentKey]?.modelOverride).toBe("claude-opus-5-5");

    // 4. Child spawns a grandchild without re-asking: grandchild inherits codex-pool.
    const { run: runFromChild } = makeRuntime({ agentSessionKey: childKey });
    const grandchild = await runFromChild({
      action: "start",
      agentId: "researcher",
      message: "Investigate Co-op schema",
    });
    expect(grandchild.details).toMatchObject({ status: "accepted" });
    const grandchildKey = (grandchild.details as { sessionKey: string }).sessionKey;
    expect(store[grandchildKey]?.poolId).toBe("codex-pool");
    expect(store[grandchildKey]?.poolAssignedBy).toBe("inherited");

    // 5. A second start by the parent cannot reuse the spent one-shot grant and asks again.
    permissionMocks.askForAccess.mockClear();
    const secondStart = await run({
      action: "start",
      agentId: "local-lead",
      poolId: "codex-pool",
      message: "Start a second planner without a fresh approval",
    });
    expect(secondStart.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "codex-pool",
    });
    expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);

    // 6. An expired spawn grant is ignored and requires a fresh card.
    permissionMocks.askForAccess.mockClear();
    grantPoolSpawn({
      parentSessionKey: parentKey,
      poolId: "codex-pool",
      projectId: localOne.id,
      coversChildren: true,
      expiresAt: Date.now() - 1,
    });
    const expiredStart = await run({
      action: "start",
      agentId: "local-lead",
      poolId: "codex-pool",
      message: "Start planner after grant expired",
    });
    expect(expiredStart.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "codex-pool",
    });
    expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);

    // 7. A live spawn grant for Example Org does NOT skip confirmation for a start filed in another project (P2).
    const otherProject = createProject({
      name: "Other Project",
      defaultPoolId: "g1",
      allowedPools: ["g1"],
    });
    linkEntity("agent", "local-lead", otherProject.id);
    grantPoolSpawn({
      parentSessionKey: parentKey,
      poolId: "codex-pool",
      projectId: localOne.id,
      coversChildren: true,
      expiresAt: Date.now() + 30 * 60 * 1000,
    });
    permissionMocks.askForAccess.mockClear();
    const otherProjectStart = await run({
      action: "start",
      agentId: "local-lead",
      project: otherProject.id,
      poolId: "codex-pool",
      message: "Try using Example Org grant in Other Project",
    });
    expect(otherProjectStart.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "codex-pool",
    });
    expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);
    const otherProjCall = permissionMocks.askForAccess.mock.calls[0]?.[0] as
      | { change: PoolAssignRequestChange }
      | undefined;
    expect(otherProjCall?.change).toMatchObject({
      targetKind: "spawn",
      projectId: otherProject.id,
      projectName: "Other Project",
    });

    // 8. A takeover start whose position sits under a sub-lead keys the spawn grant on the holder's manager, not the requester (P3).
    const subLeadKey = "agent:local-lead:subagent:a2a-sublead";
    setSessionProjectId(subLeadKey, localOne.id);
    store[subLeadKey] = {
      sessionId: "s-sublead",
      updatedAt: 11,
      poolId: "g1",
      poolAssignedBy: "operator",
    } as SessionEntry;
    const holderKey = "agent:researcher:subagent:a2a-ended-holder";
    const plannedTakeover = {
      kind: "planned" as const,
      mode: "take-over" as const,
      label: "co-op-worker",
      holderKey,
      agentId: "researcher",
      movedTo: "co-op-worker~old",
      claimLabel: "co-op-worker~claim",
      parentKey: subLeadKey,
      position: {},
      endedAs: "stopped" as const,
    };
    const { run: runTakeover } = makeRuntime({
      agentSessionKey: parentKey,
      labelTakeover: {
        plan: vi.fn(async () => plannedTakeover),
        claim: vi.fn(async () => ({ ok: true as const, todos: 0, wakes: [], inputs: [] })),
        positionAgent: vi.fn(() => undefined),
        inheritPins: vi.fn(async () => ({ carried: 0, notCarried: [] })),
        takeInputs: vi.fn(async () => ({ carry: [], notDelivered: [] })),
        settle: vi.fn(async () => ({}) as never),
        carryInputs: vi.fn(async () => ({ delivered: 0, notDelivered: [] })),
      },
    });
    permissionMocks.askForAccess.mockClear();
    const takeoverPending = await runTakeover({
      action: "start",
      agentId: "researcher",
      label: "co-op-worker",
      poolId: "codex-pool",
      message: "Take over co-op-worker on Codex Pool",
    });
    expect(takeoverPending.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "codex-pool",
    });
    const takeoverCall = permissionMocks.askForAccess.mock.calls[0]?.[0] as
      | { change: PoolAssignRequestChange }
      | undefined;
    expect(takeoverCall?.change).toMatchObject({
      targetKind: "spawn",
      targetId: subLeadKey,
      projectId: localOne.id,
    });
    await applyPoolAssignRequest(takeoverCall!.change);
    const takeoverStarted = await runTakeover({
      action: "start",
      agentId: "researcher",
      label: "co-op-worker",
      poolId: "codex-pool",
      message: "Take over co-op-worker on Codex Pool",
    });
    expect(takeoverStarted.details).toMatchObject({ status: "accepted" });
    const takeoverChildKey = (takeoverStarted.details as { sessionKey: string }).sessionKey;
    expect(store[takeoverChildKey]?.poolId).toBe("codex-pool");
    expect(store[takeoverChildKey]?.poolAssignedBy).toBe("operator");
    expect(store[subLeadKey]?.poolId).toBe("g1");
    expect(store[parentKey]?.poolId).toBe("g1");
  });

  it("does not carry starter pool or operator cover across projects on ordinary teammate start, including unpooled target projects and explicit poolId", async () => {
    writeAccountPool({
      id: "pool-a",
      name: "Pool A",
      isDefault: false,
      accountOrder: ["anthropic:a-1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-b",
      name: "Pool B",
      isDefault: false,
      accountOrder: ["anthropic:b-1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-coder",
      name: "Pool Coder",
      isDefault: false,
      accountOrder: ["anthropic:coder-1"],
      strategy: { kind: "inherit" },
    });

    const projectA = createProject({
      name: "Project Alpha",
      defaultPoolId: "pool-a",
      allowedPools: ["pool-a", "pool-coder"],
    });
    const projectB = createProject({
      name: "Project Beta",
      defaultPoolId: "pool-b",
      allowedPools: ["pool-b"],
    });
    const projectUnpooled = createProject({
      name: "Project Unpooled",
    });

    for (const proj of [projectA, projectB, projectUnpooled]) {
      linkEntity("agent", "researcher", proj.id);
    }

    // 1. Starter in Project B with operator-covering pool starts an ordinary child in Project A
    //    and in unpooled Project U: neither inherits pool-b or poolInheritedFromOperator.
    const opStarter = "agent:main:aa:xp-ord-op";
    setSessionProjectId(opStarter, projectB.id);
    store[opStarter] = {
      sessionId: "sid-xp-ord-op",
      updatedAt: 20,
      poolId: "pool-b",
      poolAssignedBy: "operator",
      poolCoversChildren: true,
    } as SessionEntry;

    const { run: runOp } = makeRuntime({ agentSessionKey: opStarter });
    const opIntoA = await runOp({
      action: "start",
      agentId: "researcher",
      project: projectA.id,
      message: "Run in Project Alpha",
    });
    expect(opIntoA.details).toMatchObject({ status: "accepted" });
    const opIntoAKey = (opIntoA.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(opIntoAKey)).toBe(projectA.id);
    expect(store[opIntoAKey]?.poolId).toBeUndefined();
    expect(store[opIntoAKey]?.poolInheritedFromOperator).toBeUndefined();

    const opIntoU = await runOp({
      action: "start",
      agentId: "researcher",
      project: projectUnpooled.id,
      message: "Run in Unpooled Project",
    });
    expect(opIntoU.details).toMatchObject({ status: "accepted" });
    const opIntoUKey = (opIntoU.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(opIntoUKey)).toBe(projectUnpooled.id);
    expect(store[opIntoUKey]?.poolId).toBeUndefined();
    expect(store[opIntoUKey]?.poolInheritedFromOperator).toBeUndefined();

    // 2. Explicit poolId + cross-project start from an operator-covering starter MUST ask
    //    operator confirmation instead of borrowing parent cover across projects.
    permissionMocks.askForAccess.mockClear();
    const explicitCross = await runOp({
      action: "start",
      agentId: "researcher",
      project: projectA.id,
      poolId: "pool-b",
      message: "Explicitly request starter pool in another project",
    });
    expect(explicitCross.details).toMatchObject({
      status: "pending",
      requiresConfirmation: true,
      poolId: "pool-b",
    });
    expect(permissionMocks.askForAccess).toHaveBeenCalledTimes(1);

    // 3. Starter in Project B with inherited/agent pool-b starts an ordinary child in unpooled Project U:
    //    must NOT carry pool-b even though ordinary chats in unpooled projects accept Rule 2 session pools.
    const inhStarter = "agent:main:aa:xp-ord-inh";
    setSessionProjectId(inhStarter, projectB.id);
    store[inhStarter] = {
      sessionId: "sid-xp-ord-inh",
      updatedAt: 21,
      poolId: "pool-b",
      poolAssignedBy: "inherited",
    } as SessionEntry;
    const { run: runInh } = makeRuntime({ agentSessionKey: inhStarter });
    const inhIntoU = await runInh({
      action: "start",
      agentId: "researcher",
      project: projectUnpooled.id,
      message: "Inherited starter into unpooled project",
    });
    expect(inhIntoU.details).toMatchObject({ status: "accepted" });
    const inhIntoUKey = (inhIntoU.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(inhIntoUKey)).toBe(projectUnpooled.id);
    expect(store[inhIntoUKey]?.poolId).toBeUndefined();

    // 4. Plain starter (no session pool) in Project B starts ordinary child in Project A:
    //    must NOT stamp pool-a onto the child row (leaving Rule 3 free for child agent's own pool).
    const plainStarter = "agent:main:aa:xp-ord-plain";
    setSessionProjectId(plainStarter, projectB.id);
    store[plainStarter] = {
      sessionId: "sid-xp-ord-plain",
      updatedAt: 22,
    } as SessionEntry;
    const { run: runPlain } = makeRuntime({ agentSessionKey: plainStarter });
    const plainIntoA = await runPlain({
      action: "start",
      agentId: "researcher",
      project: projectA.id,
      message: "Plain starter into Project Alpha",
    });
    expect(plainIntoA.details).toMatchObject({ status: "accepted" });
    const plainIntoAKey = (plainIntoA.details as { sessionKey: string }).sessionKey;
    expect(getSessionProjectId(plainIntoAKey)).toBe(projectA.id);
    expect(store[plainIntoAKey]?.poolId).toBeUndefined();

    // 5. Unreadable starter project fails closed on explicit poolId (asks confirmation, never borrows cover).
    permissionMocks.askForAccess.mockClear();
    const { run: runUnread } = makeRuntime({
      agentSessionKey: opStarter,
      projectOf: () => undefined,
      startProject: {
        resolveProject: (value) => value,
        projectName: () => "Project Alpha",
        memberAgents: () => new Set(["main", "researcher"]),
        sessionProject: () => {
          throw new Error("starter project unreadable");
        },
      },
    });
    const unreadExplicit = await runUnread({
      action: "start",
      agentId: "researcher",
      poolId: "pool-b",
      message: "Explicit poolId when starter project cannot be read",
    });
    expect(unreadExplicit.details).toMatchObject({
      status: "error",
    });
  });
});
