import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProviderExtensionInstalledStateResolver } from "../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { validateSessionsPatchParams } from "../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import {
  createProject,
  getSessionProjectId,
  hasSessionProjectAssignment,
  linkEntity,
  reconcileRequiredAgentProjectLinks,
  setSessionProjectId,
  setSystemAgentIds,
} from "../projects/store.js";
import { holdPhoneLineCall } from "../voice/phone-line-calls.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { writeAccountPool, writeAgentPool } from "./routing/pools-store.js";
import { sessionRowPoolInput, setInheritedOperatorPoolProver } from "./routing/session-pool-rule.js";
import { setRoutingDbPathForTests } from "./routing/store.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

const authStoreMock = vi.hoisted(() => ({ store: null as AuthProfileStore | null }));
const agentListMock = vi.hoisted(() => ({ list: undefined as Array<Record<string, unknown>> | undefined }));
vi.mock("./auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/store.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: (...args: Parameters<typeof actual.ensureAuthProfileStore>) =>
      authStoreMock.store ?? actual.ensureAuthProfileStore(...args),
  };
});

const callGatewayMock = vi.fn();
const store: Record<string, SessionEntry> = {};

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

// A configured default is patched in process, as the operator's: the same store, by the same applier.
vi.mock("../gateway/operator-session-patch.js", () => ({
  applyOperatorSessionPatch: async (params: { key: string; patch: Record<string, unknown> }) =>
    await callGatewayMock({ method: "sessions.patch", params: { key: params.key, ...params.patch } }),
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
      agents: { defaults: { workspace: os.tmpdir() }, ...(agentListMock.list ? { list: agentListMock.list } : {}) },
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
        const patch = request.params;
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
        const key = typeof request.params?.key === "string" ? request.params.key : "";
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
    setProviderExtensionInstalledStateResolver(undefined);
    authStoreMock.store = null;
    agentListMock.list = undefined;
    setInheritedOperatorPoolProver(undefined);
    setRoutingDbPathForTests(null);
    setSystemAgentIds([]);
    clearProjectEntityPresenceChecks();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("gives a helper started during a phone call the line's pool, and leaves the caller's chat as it is", async () => {
    const caller = "voice:15550001111";
    store[caller] = { sessionId: "s-call", updatedAt: 1 } as SessionEntry;
    setSessionProjectId(caller, testingProjectId);

    const release = holdPhoneLineCall(caller, "client-b");
    const result = await spawnSubagentDirect({ task: "Look up the order" }, { agentSessionKey: caller });
    release();

    expect(result.status).toBe("accepted");
    expect(store[result.childSessionKey ?? ""]).toMatchObject({
      poolId: "client-b",
      poolAssignedBy: "inherited",
      poolInheritedFromOperator: true,
    });
    expect(store[caller]).not.toHaveProperty("poolId");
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

  it("evaluates agent-named model cooldown against the inherited parent pool, not Default Pool", async () => {
    const resetAt = Date.now() + 90 * 60_000;
    const resetIso = new Date(resetAt).toISOString();

    // Parent is in client-b with a healthy account, while Default Pool holds only a cooling account:
    // spawn must succeed instead of falsely refusing against Default Pool.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:def-cool"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "client-b",
      name: "Client B",
      isDefault: false,
      accountOrder: ["anthropic:clientb-ok"],
      strategy: { kind: "inherit" },
    });
    authStoreMock.store = {
      version: 1,
      profiles: {
        "anthropic:def-cool": { type: "api_key", provider: "anthropic", key: "k-def" },
        "anthropic:clientb-ok": { type: "api_key", provider: "anthropic", key: "k-clientb" },
      },
      usageStats: {
        "anthropic:def-cool": { usageCooldownUntil: resetAt, usageCooldownReason: "rate_limit" },
      },
    };
    store[REQUESTER] = {
      sessionId: "s-main",
      updatedAt: 1,
      poolId: "client-b",
      poolAssignedBy: "operator",
      poolCoversChildren: true,
    } as SessionEntry;

    const accepted = await spawnSubagentDirect(
      { task: "Healthy inherited pool", model: "anthropic/claude-sonnet-4-5" },
      { agentSessionKey: REQUESTER },
    );
    expect(accepted.status).toBe("accepted");
    expect(store[accepted.childSessionKey!]?.poolId).toBe("client-b");

    // Reverse: Default Pool is healthy, while inherited client-b is cooling -> refuse up front
    // and roll back both the child session row and its inherited project row.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:def-ok"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "client-b",
      name: "Client B",
      isDefault: false,
      accountOrder: ["anthropic:clientb-cool"],
      strategy: { kind: "inherit" },
    });
    authStoreMock.store = {
      version: 1,
      profiles: {
        "anthropic:def-ok": { type: "api_key", provider: "anthropic", key: "k-def" },
        "anthropic:clientb-cool": { type: "api_key", provider: "anthropic", key: "k-clientb" },
      },
      usageStats: {
        "anthropic:clientb-cool": { usageCooldownUntil: resetAt, usageCooldownReason: "rate_limit" },
      },
    };

    const refused = await spawnSubagentDirect(
      { task: "Cooling inherited pool", model: "anthropic/claude-sonnet-4-5" },
      { agentSessionKey: REQUESTER },
    );
    expect(refused.status).toBe("error");
    expect(refused.error).toContain("anthropic/claude-sonnet-4-5");
    expect(refused.error?.toLowerCase()).toContain("cooling");
    expect(refused.error).toContain(resetIso);
    expect(store[refused.childSessionKey!]).toBeUndefined();
    expect(hasSessionProjectAssignment(refused.childSessionKey!)).toBe(false);
  });

  describe("a model the child's inherited pool has no account for", () => {
    const MODEL = "anthropic/claude-sonnet-4-5";

    beforeEach(() => {
      writeAccountPool({
        id: "client-b",
        name: "Client B",
        isDefault: false,
        accountOrder: ["kimi:clientb"],
        strategy: { kind: "inherit" },
      });
      authStoreMock.store = {
        version: 1,
        profiles: {
          "anthropic:other": { type: "api_key", provider: "anthropic", key: "k-other" }, // secret-scan-ok: inert fixture
          "kimi:clientb": { type: "api_key", provider: "kimi", key: "k-clientb" }, // secret-scan-ok: inert fixture
        },
      };
      store[REQUESTER] = {
        sessionId: "s-main",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      } as SessionEntry;
    });

    it("refuses the start when the agent named the model", async () => {
      const result = await spawnSubagentDirect({ task: "Inspect build", model: MODEL }, { agentSessionKey: REQUESTER });

      expect(result.status).toBe("error");
      expect(result.error).toContain("Client B");
      expect(store[result.childSessionKey!]).toBeUndefined();
    });

    it("starts the child on its route when the model is only a configured default", async () => {
      agentListMock.list = [{ id: "main", subagents: { model: MODEL } }];

      const result = await spawnSubagentDirect({ task: "Inspect build" }, { agentSessionKey: REQUESTER });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe("accepted");
      expect(result.modelApplied).toBe(false);
      expect(store[result.childSessionKey!]?.modelOverride).toBeUndefined();
    });

    it.each(["not_installed", "unknown"] as const)(
      "keeps a configured default on an account in the pool whose extension is %s",
      async (state) => {
        const account = "anthropic:clientb";
        writeAccountPool({
          id: "client-b",
          name: "Client B",
          isDefault: false,
          accountOrder: [account, "kimi:clientb"],
          strategy: { kind: "inherit" },
        });
        authStoreMock.store!.profiles[account] = {
          type: "oauth",
          provider: "anthropic",
          access: "a-clientb", // secret-scan-ok: inert fixture
          refresh: "r-clientb", // secret-scan-ok: inert fixture
          expires: Date.now() + 3_600_000,
        };
        setProviderExtensionInstalledStateResolver((provider, type) =>
          provider === "anthropic" && type !== "api_key" ? state : "installed",
        );
        agentListMock.list = [{ id: "main", subagents: { model: `${MODEL}@${account}` } }];

        const result = await spawnSubagentDirect({ task: "Inspect build" }, { agentSessionKey: REQUESTER });

        // Dropped, the child would run on its route and that account would pay.
        expect(result.error).toBeUndefined();
        expect(store[result.childSessionKey!]).toMatchObject({
          providerOverride: "anthropic",
          authProfileOverride: account,
        });
      },
    );
  });

  describe("a child of another agent in a project with no pool settings", () => {
    async function startResearcher() {
      const bare = createProject({ name: "No Pool Settings" });
      linkEntity("agent", "researcher", bare.id);
      setSessionProjectId(REQUESTER, bare.id);
      agentListMock.list = [{ id: "main", subagents: { allowAgents: ["researcher"] } }, { id: "researcher" }];
      const reportUnproven = vi.fn();
      setInheritedOperatorPoolProver({ prove: () => ({ kind: "unproven", cause: "no_parent" }), reportUnproven });
      const result = await spawnSubagentDirect(
        { task: "Look something up", agentId: "researcher" },
        { agentSessionKey: REQUESTER },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe("accepted");
      const childKey = result.childSessionKey!;
      return { child: store[childKey], childKey, reportUnproven };
    }

    it("stores no pool the child wouldn't pay from, so its first paying turn reports nothing", async () => {
      writeAgentPool("main", "client-b");
      store[REQUESTER] = { sessionId: "s-main", updatedAt: 1 } as SessionEntry;

      const { child, childKey, reportUnproven } = await startResearcher();

      expect(child?.spawnedBy).toBe(REQUESTER);
      expect(child?.poolId).toBeUndefined();
      expect(child?.poolAssignedBy).toBeUndefined();
      expect(sessionRowPoolInput(child, { sessionKey: childKey })).toEqual({});
      expect(reportUnproven).not.toHaveBeenCalled();
    });

    it("stores the pool the operator picked for the parent, with the mark", async () => {
      store[REQUESTER] = {
        sessionId: "s-main",
        updatedAt: 1,
        poolId: "client-b",
        poolAssignedBy: "operator",
      } as SessionEntry;

      const { child } = await startResearcher();

      expect(child).toMatchObject({ poolId: "client-b", poolAssignedBy: "inherited", poolInheritedFromOperator: true });
    });
  });

  describe("an older child chat starting a child of its own", () => {
    const GRANDPARENT = "agent:main:aa:grandparent";
    afterEach(() => {
      setInheritedOperatorPoolProver(undefined);
    });

    // Loaded here, not at the top: importing the gateway's prover module first
    // loads the session helpers before this file's mocks apply.
    async function registerProver(dates: { old: boolean }) {
      const { createInheritedOperatorPoolProver } = await import("../gateway/inherited-operator-pool-proof.js");
      setInheritedOperatorPoolProver(
        createInheritedOperatorPoolProver(
          {
            readRow: (key) => {
              const row = store[key];
              if (row && (row as { __unreadable?: true }).__unreadable) {
                throw new Error("sessions.db locked");
              }
              return row;
            },
          },
          undefined,
          { write: async () => false },
          {
            markSince: () => (dates.old ? "2026-12-22T00:30:00.000Z" : undefined),
            createdAtOf: () => "2026-12-10T09:00:00.000Z",
            keyOfSessionId: () => REQUESTER,
          },
        ),
      );
    }

    function oldChildOf(parentPool: Partial<SessionEntry>) {
      store[GRANDPARENT] = { sessionId: "s-grand", updatedAt: 1, poolId: "client-b", ...parentPool } as SessionEntry;
      // As 4.0.74 wrote it: inherited, no mark (`subagent-spawn.ts:916-950` at v4.0.74).
      store[REQUESTER] = {
        sessionId: "s-main",
        updatedAt: 2,
        spawnedBy: GRANDPARENT,
        poolId: "client-b",
        poolAssignedBy: "inherited",
      } as SessionEntry;
    }

    it("doesn't pass a pool it only keeps because it's old on to its child, nor mark it", async () => {
      await registerProver({ old: true });
      oldChildOf({ poolAssignedBy: "agent" });

      const result = await spawnSubagentDirect({ task: "Child of an old chat" }, { agentSessionKey: REQUESTER });

      expect(result.status).toBe("accepted");
      const child = store[result.childSessionKey!];
      expect(child?.poolInheritedFromOperator).toBeUndefined();
      expect(child?.poolId).not.toBe("client-b");
    });

    it.each([
      ["keeps", true],
      ["moved off", false],
    ])("passes on a pool it %s once the operator chooses Inherit and then that pool", async (_name, old) => {
      await registerProver({ old });
      oldChildOf({ poolAssignedBy: "agent" });
      // The two writes the web app's pool chooser makes.
      await callGatewayMock({ method: "sessions.patch", params: { key: REQUESTER, poolId: null } });
      await callGatewayMock({ method: "sessions.patch", params: { key: REQUESTER, poolId: "client-b" } });
      expect(store[REQUESTER]).toMatchObject({ poolId: "client-b", poolAssignedBy: "operator" });

      const result = await spawnSubagentDirect({ task: "Helper after the pick" }, { agentSessionKey: REQUESTER });

      expect(result.status).toBe("accepted");
      const child = store[result.childSessionKey!];
      expect(child).toMatchObject({ poolId: "client-b", poolAssignedBy: "inherited", poolInheritedFromOperator: true });
    });

    it("passes a proven operator pool on, with the mark", async () => {
      await registerProver({ old: true });
      oldChildOf({ poolAssignedBy: "operator" });

      const result = await spawnSubagentDirect({ task: "Child of a proven chat" }, { agentSessionKey: REQUESTER });

      expect(result.status).toBe("accepted");
      const child = store[result.childSessionKey!];
      expect(child?.poolId).toBe("client-b");
      expect(child?.poolInheritedFromOperator).toBe(true);
    });

    it("refuses an old chat's start too when its chain can't be read, though its own runs keep the pool", async () => {
      await registerProver({ old: true });
      oldChildOf({ poolAssignedBy: "operator" });
      store[GRANDPARENT] = { ...store[GRANDPARENT], __unreadable: true } as unknown as SessionEntry;

      const result = await spawnSubagentDirect({ task: "Should not start" }, { agentSessionKey: REQUESTER });

      expect(result.status).toBe("error");
      expect(result.error).toContain("can't be confirmed");
      expect(callGatewayMock).not.toHaveBeenCalled();
    });

    it("lets the start through when the parent's chain can't be read but the project allows the pool", async () => {
      await registerProver({ old: false });
      oldChildOf({ poolAssignedBy: "operator" });
      store[GRANDPARENT] = { ...store[GRANDPARENT], __unreadable: true } as unknown as SessionEntry;
      store[REQUESTER] = { ...store[REQUESTER], poolId: "kimi-code-pool" } as SessionEntry;
      store[GRANDPARENT] = { ...store[GRANDPARENT], poolId: "kimi-code-pool" } as SessionEntry;

      const result = await spawnSubagentDirect({ task: "Allowed pool" }, { agentSessionKey: REQUESTER });

      expect(result.status).toBe("accepted");
    });

    it("lets the start through when the parent's pool doesn't cover children, even if its chain can't be read", async () => {
      await registerProver({ old: false });
      oldChildOf({ poolAssignedBy: "operator" });
      store[GRANDPARENT] = { ...store[GRANDPARENT], __unreadable: true } as unknown as SessionEntry;
      store[REQUESTER] = { ...store[REQUESTER], poolCoversChildren: false } as SessionEntry;

      const result = await spawnSubagentDirect(
        { task: "Parent pool does not cover children" },
        { agentSessionKey: REQUESTER },
      );

      expect(result.status).toBe("accepted");
      const child = store[result.childSessionKey!];
      expect(child?.poolId).not.toBe("client-b");
      expect(child?.poolInheritedFromOperator).toBeUndefined();
    });

    it("refuses the start, creating nothing, when the parent's chain can't be read", async () => {
      await registerProver({ old: false });
      oldChildOf({ poolAssignedBy: "operator" });
      store[GRANDPARENT] = { ...store[GRANDPARENT], __unreadable: true } as unknown as SessionEntry;

      const result = await spawnSubagentDirect({ task: "Should not start" }, { agentSessionKey: REQUESTER });

      expect(result.status).toBe("error");
      expect(result.error).toContain("can't be confirmed");
      expect(callGatewayMock).not.toHaveBeenCalled();
    });
  });
});
