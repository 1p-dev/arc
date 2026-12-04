import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  checkCrossPayerPoolAccess,
  effectiveAllowedPoolsForProject,
  evaluatePoolCapabilityWithAlternative,
  resolveActivePoolForContext,
  resolveInheritedPoolIdForChild,
} from "./active-pool.js";
import { type AccountPool, DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME } from "./pools-store.js";

const DEFAULT_POOL: AccountPool = {
  id: DEFAULT_ACCOUNT_POOL_ID,
  name: DEFAULT_ACCOUNT_POOL_NAME,
  isDefault: true,
  accountOrder: ["anthropic:default", "openai:default"],
  strategy: { kind: "inherit" },
};

const STUDIO_POOL: AccountPool = {
  id: "studio",
  name: "Studio Pool",
  isDefault: false,
  accountOrder: ["anthropic:studio"],
  disabledKinds: { "image-generation": true },
  strategy: { kind: "inherit" },
};

const CLIENT_X_POOL: AccountPool = {
  id: "client-x",
  name: "Client X",
  isDefault: false,
  accountOrder: ["openai:client-x"],
  strategy: { kind: "auto" },
};

const ALL_POOLS: Record<string, AccountPool> = {
  default: DEFAULT_POOL,
  studio: STUDIO_POOL,
  "client-x": CLIENT_X_POOL,
};

describe("active-pool resolution hierarchy", () => {
  const deps = {
    readPool: (id: string) => ALL_POOLS[id],
    readDefaultPool: () => DEFAULT_POOL,
    readAgentPool: (agentId: string) => (agentId === "designer" ? "studio" : undefined),
    readProjectDefaultPool: (projectId: string) => (projectId === "proj-client" ? "client-x" : undefined),
  };

  it("follows Explicit session -> Inherited parent -> Agent -> Project -> Default Pool", () => {
    expect(
      resolveActivePoolForContext(
        {
          sessionPoolId: "client-x",
          sessionPoolAssignedBy: "operator",
          parentPoolId: "studio",
          agentId: "designer",
          projectId: "proj-client",
        },
        deps,
      ),
    ).toMatchObject({ poolId: "client-x", source: "session_explicit", exists: true });

    expect(
      resolveActivePoolForContext(
        {
          sessionPoolId: "studio",
          sessionPoolAssignedBy: "inherited",
          agentId: "other",
          projectId: "proj-client",
        },
        deps,
      ),
    ).toMatchObject({ poolId: "studio", source: "session_inherited", exists: true });

    expect(
      resolveActivePoolForContext({ parentPoolId: "studio", agentId: "other", projectId: "proj-client" }, deps),
    ).toMatchObject({ poolId: "studio", source: "session_inherited", exists: true });

    expect(resolveActivePoolForContext({ agentId: "designer", projectId: "proj-client" }, deps)).toMatchObject({
      poolId: "studio",
      source: "agent",
      exists: true,
    });

    expect(resolveActivePoolForContext({ agentId: "general", projectId: "proj-client" }, deps)).toMatchObject({
      poolId: "client-x",
      source: "project",
      exists: true,
    });

    expect(resolveActivePoolForContext({ agentId: "general", projectId: "proj-none" }, deps)).toMatchObject({
      poolId: "default",
      source: "default",
      exists: true,
    });
  });

  it("resolves Default Project's defaultPoolId identically whether projectId is explicit DEFAULT_PROJECT_ID or omitted (Astra P2)", async () => {
    const { DEFAULT_PROJECT_ID } = await import("../../projects/pool-read.js");
    const defaultProjectDeps = {
      ...deps,
      readProjectDefaultPool: (projectId: string) => (projectId === DEFAULT_PROJECT_ID ? "studio" : undefined),
    };
    const fromTurn = resolveActivePoolForContext(
      { agentId: "general", projectId: DEFAULT_PROJECT_ID },
      defaultProjectDeps,
    );
    const fromUnboundPreview = resolveActivePoolForContext({ agentId: "general" }, defaultProjectDeps);
    expect(fromTurn).toMatchObject({ poolId: "studio", source: "project", exists: true });
    expect(fromUnboundPreview).toEqual(fromTurn);
  });

  it("fails closed instead of falling back to Default Pool when agent or project pool DB reads are unavailable (Fable P2)", () => {
    const agentUnavailable = resolveActivePoolForContext(
      { agentId: "designer", projectId: "proj-none" },
      {
        ...deps,
        readAgentPoolStrict: () => ({ status: "unavailable", error: "routing.db fault" }),
      },
    );
    expect(agentUnavailable.exists).toBe(false);
    expect(agentUnavailable.poolId).toBe("__unreadable__");
    expect(agentUnavailable.source).toBe("agent");
    expect(agentUnavailable.pool?.accountOrder).toEqual([]);
    expect(agentUnavailable.pool?.isDefault).toBe(false);

    const projectUnavailable = resolveActivePoolForContext(
      { agentId: "general", projectId: "proj-client" },
      {
        ...deps,
        readProjectDefaultPoolStrict: () => ({ status: "unavailable", error: "1p.db fault" }),
      },
    );
    expect(projectUnavailable.exists).toBe(false);
    expect(projectUnavailable.poolId).toBe("__unreadable__");
    expect(projectUnavailable.source).toBe("project");
    expect(projectUnavailable.pool?.accountOrder).toEqual([]);
    expect(projectUnavailable.pool?.isDefault).toBe(false);
  });

  it("fails closed when an explicit or inherited non-default pool is missing (zero cross-payer leak)", () => {
    const resolved = resolveActivePoolForContext(
      { sessionPoolId: "deleted-client-pool", sessionPoolAssignedBy: "inherited" },
      deps,
    );
    expect(resolved.exists).toBe(false);
    expect(resolved.poolId).toBe("deleted-client-pool");
    expect(resolved.pool?.accountOrder).toEqual([]);
    expect(resolved.pool?.isDefault).toBe(false);
  });

  it("fails closed when readPool or readDefaultPool throws", () => {
    const throwingPool = resolveActivePoolForContext(
      { sessionPoolId: "studio" },
      {
        ...deps,
        readPool: () => {
          throw new Error("pool row read failure");
        },
      },
    );
    expect(throwingPool.exists).toBe(false);
    expect(throwingPool.poolId).toBe("__unreadable__");
    expect(throwingPool.pool?.accountOrder).toEqual([]);
    expect(throwingPool.pool?.isDefault).toBe(false);

    const throwingDefault = resolveActivePoolForContext(
      { agentId: "general", projectId: "proj-none" },
      {
        ...deps,
        readDefaultPool: () => {
          throw new Error("default pool read failure");
        },
      },
    );
    expect(throwingDefault.exists).toBe(false);
    expect(throwingDefault.poolId).toBe("__unreadable__");
    expect(throwingDefault.pool?.accountOrder).toEqual([]);
    expect(throwingDefault.pool?.isDefault).toBe(false);
  });

  it("resolves inherited pool for child sessions only when parent has an assigned/inherited/agent/project pool", () => {
    expect(
      resolveInheritedPoolIdForChild({ parentSessionPoolId: "studio", parentSessionPoolAssignedBy: "operator" }, deps),
    ).toBe("studio");
    expect(resolveInheritedPoolIdForChild({ parentAgentId: "designer" }, deps)).toBe("studio");
    expect(resolveInheritedPoolIdForChild({ parentProjectId: "proj-client" }, deps)).toBe("client-x");
    // Implicit default leaves child unbound so child agent's own binding still applies.
    expect(
      resolveInheritedPoolIdForChild({ parentAgentId: "general", parentProjectId: "proj-none" }, deps),
    ).toBeUndefined();
    // Explicit parent session pool with coversChildren=false ("this chat/task only") does not propagate to children.
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: "client-x",
          parentSessionPoolAssignedBy: "operator",
          parentSessionPoolCoversChildren: false,
          parentAgentId: "designer",
          parentProjectId: "proj-none",
        },
        deps,
      ),
    ).toBe("studio");
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: "client-x",
          parentSessionPoolAssignedBy: "operator",
          parentSessionPoolCoversChildren: false,
          parentAgentId: "general",
          parentProjectId: "proj-none",
        },
        deps,
      ),
    ).toBeUndefined();
  });
});

describe("cross-payer confirm guard (pure policy)", () => {
  it("defaults unset allowedPools strictly to Default Pool (plus configured project defaultPoolId)", () => {
    expect(effectiveAllowedPoolsForProject(undefined)).toEqual(["default"]);
    expect(effectiveAllowedPoolsForProject({ allowedPools: [] })).toEqual(["default"]);
    expect(effectiveAllowedPoolsForProject({ defaultPoolId: "studio" })).toEqual(["default", "studio"]);
  });

  it("allows pools inside project.allowedPools freely and requires confirmation outside", () => {
    const project = { id: "p1", name: "Studio Work", allowedPools: ["studio"], defaultPoolId: "studio" };

    const okStudio = checkCrossPayerPoolAccess({ requestedPool: STUDIO_POOL, project });
    expect(okStudio).toEqual({
      allowed: true,
      requestedPoolId: "studio",
      requestedPoolName: "Studio Pool",
      allowedPools: ["studio"],
    });

    const crossClient = checkCrossPayerPoolAccess({ requestedPool: CLIENT_X_POOL, project });
    expect(crossClient).toEqual({
      allowed: false,
      requiresConfirmation: true,
      requestedPoolId: "client-x",
      requestedPoolName: "Client X",
      payerSummary: "Client X (client-x)",
      projectId: "p1",
      projectName: "Studio Work",
      allowedPools: ["studio"],
    });

    // Even requesting Default Pool when a project explicitly restricts allowedPools to ["studio"] requires confirmation.
    const crossDefault = checkCrossPayerPoolAccess({ requestedPool: DEFAULT_POOL, project });
    expect(crossDefault.allowed).toBe(false);
    if (!crossDefault.allowed) {
      expect(crossDefault.requiresConfirmation).toBe(true);
      expect(crossDefault.payerSummary).toContain("Default Pool");
    }
  });
});

describe("missing capability -> concrete alternative pool suggestion", () => {
  it("surfaces exact evaluateAvailability reason and recommends a concrete alternative pool with payer", () => {
    const now = 1_800_000_000_000;
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:studio": {
          type: "oauth",
          provider: "anthropic",
          access: "tok",
          refresh: "ref",
          expires: now + 3_600_000,
        },
        "openai:default": {
          type: "api_key",
          provider: "openai",
          key: "sk-test", // secret-scan-ok: unit test fixture
        },
      },
    };
    const result = evaluatePoolCapabilityWithAlternative({
      kind: "image-generation",
      modelRef: "openai/gpt-image-2",
      activePoolId: "studio",
      caller: "operator",
      allowedPools: ["studio"],
      now,
      listPools: () => [DEFAULT_POOL, STUDIO_POOL],
      evalDeps: {
        store,
        providers: [
          { id: "anthropic", enabled: true },
          { id: "openai", enabled: true },
        ],
        readPool: (id) => ALL_POOLS[id],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
      },
    });
    expect(result.activeVerdict.automatic).toBe(false);
    expect(result.activeVerdict.pickable).toBe(false);
    expect(result.activeVerdict.reason).toBe("disabled_capability_for_pool");
    expect(result.alternative).toBeDefined();
    expect(result.alternative?.poolId).toBe("default");
    expect(result.alternative?.poolName).toBe("Default Pool");
    expect(result.alternative?.payerSummary).toContain("Default Pool");
    expect(result.alternative?.withinProjectAllowedPools).toBe(false);
  });
});
