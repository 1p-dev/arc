import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { validateSessionsPatchParams, type SessionsPatchParams } from "../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import {
  createProject,
  getSessionProjectId,
  hasSessionProjectAssignment,
  reconcileRequiredAgentProjectLinks,
  setSessionProjectId,
  setSystemAgentIds,
} from "../projects/store.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { setRoutingDbPathForTests } from "./routing/store.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

const callGatewayMock = vi.fn();
const store: Record<string, SessionEntry> = {};

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/session-utils.js")>();
  return {
    ...actual,
    loadSessionEntry: (key: string) => ({
      canonicalKey: key,
      entry: store[key],
    }),
  };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: { defaults: { workspace: os.tmpdir() } },
    }),
  };
});

vi.mock("./subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry.js")>();
  return { ...actual, countActiveRunsForSession: () => 0, registerSubagentRun: () => {} };
});

vi.mock("./subagent-announce.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-announce.js")>();
  return { ...actual, buildSubagentSystemPrompt: () => "system-prompt" };
});

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

vi.mock("./model-pin-approval.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-pin-approval.js")>();
  return {
    ...actual,
    resolveAgentNotRoutablePinRefusal: () => undefined,
    spendAgentNotRoutablePinGrant: () => true,
  };
});

vi.mock("./session-model-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-model-authority.js")>();
  return {
    ...actual,
    resolveAgentModelCatalogueRefusal: () => undefined,
  };
});

const REQUESTER = "agent:main:main";

describe("spawnSubagentDirect inherits parent pool and project in safe order", () => {
  let tmpDir = "";
  let testingProjectId = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-spawn-pool-order-"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setSystemAgentIds([]);

    resetSubagentRegistryForTests();
    resetRunTurnOriginsForTest();
    holdRunTurnOrigin("run-spawn", { origin: "operator", passedOn: false }, REQUESTER);

    for (const key of Object.keys(store)) {
      delete store[key];
    }

    writeAccountPool({
      id: "kimi-code-pool",
      name: "Kimi Code Pool",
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
    setSessionProjectId(REQUESTER, testingProjectId);

    callGatewayMock.mockReset();
    callGatewayMock.mockImplementation(async (request: { method: string; params: Record<string, unknown> }) => {
      if (request.method === "sessions.patch") {
        if (!validateSessionsPatchParams(request.params)) {
          throw new Error("invalid sessions.patch params");
        }
        const patch = request.params as SessionsPatchParams;
        const applied = await applySessionsPatchToStore({
          cfg: {} as PlayerOneConfig,
          store,
          storeKey: patch.key,
          patch,
          loadGatewayModelCatalog: async () => [
            { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" } as never,
          ],
        });
        if (!applied.ok) {
          throw Object.assign(new Error(applied.error.message), {
            gatewayCode: applied.error.code,
            details: applied.error.details,
          });
        }
        return {
          ok: true,
          entry: applied.entry,
          ...(applied.modelRefused ? { modelRefused: applied.modelRefused } : {}),
        };
      }
      if (request.method === "sessions.delete") {
        const key = String(request.params?.key ?? "");
        delete store[key];
        return { ok: true };
      }
      if (request.method === "agent") {
        return { runId: "run-1" };
      }
      return {};
    });
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setSystemAgentIds([]);
    clearProjectEntityPresenceChecks();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inherits an operator-approved cross-payer pool even when an explicit model sets initiatedBy=agent on initial patch", async () => {
    store[REQUESTER] = {
      sessionId: "s-main",
      updatedAt: 1,
      poolId: "client-b",
      poolAssignedBy: "operator",
      poolCoversChildren: true,
    } as SessionEntry;

    const result = await spawnSubagentDirect(
      { task: "Inspect build", model: "anthropic/claude-sonnet-4-5" },
      { agentSessionKey: REQUESTER },
    );

    expect(result.status).toBe("accepted");
    const childKey = result.childSessionKey!;
    expect(getSessionProjectId(childKey)).toBe(testingProjectId);
    expect(store[childKey]?.poolId).toBe("client-b");
    expect(store[childKey]?.poolAssignedBy).toBe("inherited");
  });

  it("cleans up inherited session_projects row when the lineage patch fails", async () => {
    store[REQUESTER] = {
      sessionId: "s-main",
      updatedAt: 1,
      poolId: "kimi-code-pool",
      poolAssignedBy: "agent",
    } as SessionEntry;

    const baseImpl = callGatewayMock.getMockImplementation()!;
    callGatewayMock.mockImplementation(async (request: { method: string; params: Record<string, unknown> }) => {
      if (request.method === "sessions.patch" && typeof request.params?.spawnedBy === "string") {
        throw new Error("simulated lineage patch failure");
      }
      return baseImpl(request);
    });

    const result = await spawnSubagentDirect({ task: "Should roll back" }, { agentSessionKey: REQUESTER });

    expect(result.status).toBe("error");
    expect(result.error).toContain("simulated lineage patch failure");
    const childKey = result.childSessionKey!;
    expect(store[childKey]).toBeUndefined();
    expect(hasSessionProjectAssignment(childKey)).toBe(false);
  });
});
