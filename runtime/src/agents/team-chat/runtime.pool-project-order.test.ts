import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { SessionsPatchParams } from "../../gateway/protocol/index.js";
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
import { writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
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
    agents: { list: [{ id: "main" }, { id: "researcher" }] },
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
    projectOf?: (sessionKey: string) => string | undefined;
    beforePatch?: (params: SessionsPatchParams) => void;
  }) {
    const cfg = testConfig();
    const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-1",
      status: "queued" as const,
    }));
    const callGateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "sessions.create") {
        const key = typeof request.params?.key === "string" ? request.params.key : "";
        const parentSessionKey =
          typeof request.params?.parentSessionKey === "string" ? request.params.parentSessionKey : undefined;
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
        agentSessionKey: STARTER,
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
          projectId: getSessionProjectId(STARTER),
          agentIds: new Set(["main", "researcher"]),
        }),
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
});
