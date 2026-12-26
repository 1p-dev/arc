import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  checkCrossPayerPoolAccess,
  describePoolPayer,
  effectiveAllowedPoolsForProject,
  emptyFailClosedPool,
  evaluatePoolCapabilityWithAlternative,
  isChildCoveredByParentOperatorPool,
  resolveActivePoolForContext,
  resolveInheritedPoolIdForChild,
  resolveInheritedPoolIdToStore,
  UNREADABLE_ACTIVE_POOL_ID,
  UNREADABLE_POOL_DISPLAY_NAME,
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
    readProjectPoolPolicyStrict: (projectId: string) =>
      projectId === "proj-client"
        ? { status: "present" as const, defaultPoolId: "client-x", allowedPools: ["client-x", "studio"] }
        : { status: "absent" as const },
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
      readPool: deps.readPool,
      readDefaultPool: deps.readDefaultPool,
      readAgentPool: deps.readAgentPool,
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

  it("follows the 7 Dec ruling when agent or project pool DB reads are unavailable (T-1204 / fail-closed when fenced)", () => {
    // Unfenced install (only ever had Default): unreadable agent-tier binding degrades to Default instead of pausing (T-1204).
    const agentUnavailableUnfenced = resolveActivePoolForContext(
      { agentId: "designer", projectId: "proj-none" },
      {
        ...deps,
        readAgentPoolStrict: () => ({ status: "unavailable", error: "routing.db fault" }),
        isPoolFenceSeen: () => false,
      },
    );
    expect(agentUnavailableUnfenced.exists).toBe(true);
    expect(agentUnavailableUnfenced.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(agentUnavailableUnfenced.source).toBe("default");

    // Fenced install: unreadable agent-tier binding resolves to empty-list Default fence (never __unreadable__).
    const agentUnavailableFenced = resolveActivePoolForContext(
      { agentId: "designer", projectId: "proj-none" },
      {
        ...deps,
        readAgentPoolStrict: () => ({ status: "unavailable", error: "routing.db fault" }),
        isPoolFenceSeen: () => true,
      },
    );
    expect(agentUnavailableFenced.exists).toBe(true);
    expect(agentUnavailableFenced.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(agentUnavailableFenced.storeUnavailableFenced).toBe(true);
    expect(agentUnavailableFenced.pool?.accountOrder).toEqual([]);
    expect(agentUnavailableFenced.pool?.isDefault).toBe(true);

    // Unreadable 1p.db (project-tier unavailable) always reads as fenced -> empty-list Default fence (never __unreadable__).
    const projectUnavailable = resolveActivePoolForContext(
      { agentId: "general", projectId: "proj-client" },
      {
        readPool: deps.readPool,
        readDefaultPool: deps.readDefaultPool,
        readAgentPool: deps.readAgentPool,
        readProjectDefaultPoolStrict: () => ({ status: "unavailable", error: "1p.db fault" }),
      },
    );
    expect(projectUnavailable.exists).toBe(true);
    expect(projectUnavailable.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(projectUnavailable.storeUnavailableFenced).toBe(true);
    expect(projectUnavailable.pool?.accountOrder).toEqual([]);
    expect(projectUnavailable.pool?.isDefault).toBe(true);
  });

  it("gives emptyFailClosedPool a plain display name for UNREADABLE_ACTIVE_POOL_ID", () => {
    const pool = emptyFailClosedPool(UNREADABLE_ACTIVE_POOL_ID);
    expect(pool.id).toBe(UNREADABLE_ACTIVE_POOL_ID);
    expect(pool.name).toBe(UNREADABLE_POOL_DISPLAY_NAME);
    expect(pool.name).not.toContain("__unreadable__");
  });

  it("says in words who pays when the pool can't be read, and names any other pool", () => {
    const access = checkCrossPayerPoolAccess({ requestedPool: emptyFailClosedPool(UNREADABLE_ACTIVE_POOL_ID) });
    expect(access).toMatchObject({ allowed: false, payerSummary: "an account pool that can't be read right now" });
    expect(describePoolPayer(STUDIO_POOL)).toBe("Studio Pool (studio)");
  });

  it("fails closed when an operator-picked or allowed inherited non-default pool is missing (zero cross-payer leak)", () => {
    const resolved = resolveActivePoolForContext(
      { sessionPoolId: "deleted-client-pool", sessionPoolAssignedBy: "operator" },
      deps,
    );
    expect(resolved.exists).toBe(false);
    expect(resolved.poolId).toBe("deleted-client-pool");
    expect(resolved.pool?.accountOrder).toEqual([]);
    expect(resolved.pool?.isDefault).toBe(false);
  });

  it("fails closed on named pool throw and follows fence flag on Default Pool throw", () => {
    const throwingPool = resolveActivePoolForContext(
      { sessionPoolId: "studio", sessionPoolAssignedBy: "operator" },
      {
        ...deps,
        readPool: () => {
          throw new Error("pool row read failure");
        },
      },
    );
    expect(throwingPool.exists).toBe(false);
    expect(throwingPool.poolId).toBe("__unreadable__");
    expect(throwingPool.pool?.name).toBe(UNREADABLE_POOL_DISPLAY_NAME);
    expect(throwingPool.pool?.accountOrder).toEqual([]);
    expect(throwingPool.pool?.isDefault).toBe(false);
    expect(throwingPool.storeUnavailableFenced).toBe(true);

    const throwingDefaultFenced = resolveActivePoolForContext(
      { agentId: "general", projectId: "proj-none" },
      {
        ...deps,
        readDefaultPool: () => {
          throw new Error("default pool read failure");
        },
        isPoolFenceSeen: () => true,
      },
    );
    expect(throwingDefaultFenced.exists).toBe(true);
    expect(throwingDefaultFenced.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(throwingDefaultFenced.storeUnavailableFenced).toBe(true);
    expect(throwingDefaultFenced.pool?.accountOrder).toEqual([]);
    expect(throwingDefaultFenced.pool?.isDefault).toBe(true);

    const throwingDefaultUnfenced = resolveActivePoolForContext(
      { agentId: "general", projectId: "proj-none" },
      {
        ...deps,
        readDefaultPool: () => {
          throw new Error("default pool read failure");
        },
        isPoolFenceSeen: () => false,
      },
    );
    expect(throwingDefaultUnfenced.exists).toBe(true);
    expect(throwingDefaultUnfenced.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(throwingDefaultUnfenced.pool).toBeUndefined();
  });

  it("tells a named pool behind a shut store from a deleted one, and serves neither", () => {
    const resolveMissing = (available: boolean) =>
      resolveActivePoolForContext(
        { sessionPoolId: "studio", sessionPoolAssignedBy: "operator" },
        { ...deps, readPool: () => undefined, isRoutingStoreAvailable: () => available },
      );
    const shut = resolveMissing(false);
    expect(shut).toMatchObject({ poolId: "studio", exists: false, storeUnavailableFenced: true });
    expect(shut.pool?.accountOrder).toEqual([]);

    const deleted = resolveMissing(true);
    expect(deleted).toMatchObject({ poolId: "studio", exists: false });
    expect(deleted).not.toHaveProperty("storeUnavailableFenced");
    expect(deleted.pool?.accountOrder).toEqual([]);
  });

  it("leaves a pool the child would not pay from off its row while the pool store is shut", () => {
    const stored = resolveInheritedPoolIdToStore(
      {
        parentSessionPoolId: "studio",
        parentSessionPoolAssignedBy: "agent",
        parentProjectId: "proj-studio",
        childAgentId: "general",
        childProjectId: "proj-x",
      },
      {
        ...deps,
        readPool: () => undefined,
        isRoutingStoreAvailable: () => false,
        readProjectPoolPolicyStrict: (projectId: string) => ({
          status: "present" as const,
          defaultPoolId: projectId === "proj-x" ? "client-x" : "studio",
        }),
      },
    );
    expect(stored).toBeUndefined();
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

  it("never carries a pool inherited from the parent agent into a child in a project with no pool settings", () => {
    const inherited = resolveInheritedPoolIdForChild({ parentAgentId: "designer", parentProjectId: "proj-none" }, deps);
    expect(inherited).toBe("studio");

    const childInherited = resolveActivePoolForContext(
      {
        sessionPoolId: inherited,
        sessionPoolAssignedBy: "inherited",
        agentId: "general",
        projectId: "proj-none",
      },
      deps,
    );
    expect(childInherited).toMatchObject({ poolId: DEFAULT_ACCOUNT_POOL_ID, source: "default" });

    const childPreCreation = resolveActivePoolForContext(
      { parentPoolId: inherited, agentId: "general", projectId: "proj-none" },
      deps,
    );
    expect(childPreCreation).toMatchObject({ poolId: DEFAULT_ACCOUNT_POOL_ID, source: "default" });
  });

  it("stores an inherited pool on a new chat only when that chat pays from it", () => {
    const start = { parentAgentId: "designer", parentProjectId: "proj-none", childProjectId: "proj-none" };
    // Another agent's chat pays from Default Pool there; the same agent's chat pays from the agent's own pool.
    expect(resolveInheritedPoolIdToStore({ ...start, childAgentId: "general" }, deps)).toBeUndefined();
    expect(resolveInheritedPoolIdToStore({ ...start, childAgentId: "designer" }, deps)).toBe("studio");
    // A chat in another project gets nothing from its parent, even a pool that project allows.
    expect(
      resolveInheritedPoolIdToStore({ ...start, childAgentId: "general", childProjectId: "proj-client" }, deps),
    ).toBeUndefined();
  });

  it("stores a pool the operator's choice covers on a new chat, whatever its project allows", () => {
    const start = {
      parentSessionPoolId: "client-x",
      parentAgentId: "general",
      parentProjectId: "proj-none",
      childAgentId: "general",
      childProjectId: "proj-none",
    };
    expect(resolveInheritedPoolIdToStore({ ...start, parentSessionPoolAssignedBy: "operator" }, deps)).toBe("client-x");
    expect(
      resolveInheritedPoolIdToStore(
        { ...start, parentSessionPoolAssignedBy: "inherited", parentSessionPoolInheritedFromOperator: true },
        deps,
      ),
    ).toBe("client-x");
  });

  it("stores an inherited pool as passed on when the new chat's project isn't given or its agent can't be read", () => {
    const start = { parentAgentId: "designer", parentProjectId: "proj-none", childAgentId: "general" };
    const unreadProject = {
      readPool: deps.readPool,
      readDefaultPool: deps.readDefaultPool,
      readAgentPool: deps.readAgentPool,
      readProjectPoolPolicyStrict: (projectId: string) =>
        projectId === "proj-unread" ? { status: "unavailable" as const } : { status: "absent" as const },
    };
    // Another project gets nothing from the parent, whether or not its pools can be read.
    expect(resolveInheritedPoolIdToStore({ ...start, childProjectId: "proj-unread" }, unreadProject)).toBeUndefined();
    expect(resolveInheritedPoolIdToStore(start, deps)).toBe("studio");
    const unreadAgent = {
      ...unreadProject,
      isPoolFenceSeen: () => true,
      readAgentPoolStrict: (agentId: string) =>
        agentId === "designer" ? { status: "present" as const, poolId: "studio" } : { status: "unavailable" as const },
    };
    expect(resolveInheritedPoolIdToStore({ ...start, childProjectId: "proj-none" }, unreadAgent)).toBe("studio");
  });
});

describe("a project with no pool settings borrows no other project's pool", () => {
  // Two projects on one installation, as on a live one: project A pays from its own pool (g1); project B has no pool
  // settings, so its chats pay from Default Pool.
  const G1_POOL: AccountPool = {
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:local-a", "anthropic:local-b"],
    strategy: { kind: "inherit" },
  };
  const pools: Record<string, AccountPool> = { default: DEFAULT_POOL, g1: G1_POOL };
  const deps = {
    readPool: (id: string) => pools[id],
    readDefaultPool: () => DEFAULT_POOL,
    readAgentPool: () => undefined,
    readProjectPoolPolicyStrict: (projectId: string) =>
      projectId === "proj-a"
        ? { status: "present" as const, defaultPoolId: "g1", allowedPools: ["g1"] }
        : { status: "absent" as const },
  };

  it("never runs a g1-inherited, agent-set, unattributed or pre-creation parent pool in another project on g1", () => {
    const fromProjectA = resolveInheritedPoolIdForChild(
      { parentAgentId: "local-lead", parentProjectId: "proj-a" },
      deps,
    );
    expect(fromProjectA).toBe("g1");

    for (const context of [
      { sessionPoolId: "g1", sessionPoolAssignedBy: "inherited" as const },
      { sessionPoolId: "g1", sessionPoolAssignedBy: "agent" as const },
      { sessionPoolId: "g1" },
      { parentPoolId: "g1" },
    ]) {
      const resolved = resolveActivePoolForContext({ ...context, agentId: "main", projectId: "proj-b" }, deps);
      expect(resolved, JSON.stringify(context)).toMatchObject({ poolId: DEFAULT_ACCOUNT_POOL_ID, source: "default" });
      expect(resolved.pool?.accountOrder ?? []).not.toContain("anthropic:local-a");
    }
  });

  it("keeps an inherited Default Pool, the operator's own pick, and g1 in its own project", () => {
    expect(
      resolveActivePoolForContext(
        { sessionPoolId: "default", sessionPoolAssignedBy: "inherited", agentId: "main", projectId: "proj-b" },
        deps,
      ),
    ).toMatchObject({ poolId: DEFAULT_ACCOUNT_POOL_ID });
    expect(
      resolveActivePoolForContext(
        { sessionPoolId: "g1", sessionPoolAssignedBy: "operator", agentId: "main", projectId: "proj-b" },
        deps,
      ),
    ).toMatchObject({ poolId: "g1", source: "session_explicit", exists: true });
    expect(
      resolveActivePoolForContext(
        { sessionPoolId: "g1", sessionPoolAssignedBy: "inherited", agentId: "local-lead", projectId: "proj-a" },
        deps,
      ),
    ).toMatchObject({ poolId: "g1", source: "session_inherited", exists: true });
  });

  it("never inherits a parent pool across projects or when either project is unreadable", () => {
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: "studio",
          parentSessionPoolAssignedBy: "operator",
          parentSessionPoolCoversChildren: true,
          parentAgentId: "designer",
          parentProjectId: "proj-client",
          childProjectId: "proj-client",
        },
        deps,
      ),
    ).toBe("studio");
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: "studio",
          parentSessionPoolAssignedBy: "operator",
          parentSessionPoolCoversChildren: true,
          parentAgentId: "designer",
          parentProjectId: "proj-client",
          childProjectId: "proj-none",
        },
        deps,
      ),
    ).toBeUndefined();
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: "studio",
          parentSessionPoolAssignedBy: "operator",
          parentSessionPoolCoversChildren: true,
          parentProjectId: "proj-client",
          childProjectId: "proj-client",
          parentProjectUnreadable: true,
        },
        deps,
      ),
    ).toBeUndefined();
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: "studio",
          parentSessionPoolAssignedBy: "operator",
          parentSessionPoolCoversChildren: true,
          parentProjectId: "proj-client",
          childProjectId: "proj-client",
          childProjectUnreadable: true,
        },
        deps,
      ),
    ).toBeUndefined();
  });

  it("checks same-project operator cover via isChildCoveredByParentOperatorPool and fails closed on unreadable projects", () => {
    const base = {
      poolId: "studio",
      parentSessionPoolId: "studio",
      parentSessionPoolAssignedBy: "operator" as const,
      parentSessionPoolInheritedFromOperator: undefined,
      parentSessionPoolCoversChildren: true,
      parentProjectId: "proj-a",
      childProjectId: "proj-a",
    };
    expect(isChildCoveredByParentOperatorPool(base)).toBe(true);
    expect(
      isChildCoveredByParentOperatorPool({
        ...base,
        parentSessionPoolAssignedBy: "inherited",
        parentSessionPoolInheritedFromOperator: true,
      }),
    ).toBe(true);
    expect(isChildCoveredByParentOperatorPool({ ...base, parentProjectId: undefined, childProjectId: undefined })).toBe(
      true,
    );
    expect(isChildCoveredByParentOperatorPool({ ...base, childProjectId: "proj-b" })).toBe(false);
    expect(isChildCoveredByParentOperatorPool({ ...base, childProjectId: undefined })).toBe(false);
    expect(isChildCoveredByParentOperatorPool({ ...base, parentSessionPoolCoversChildren: false })).toBe(false);
    expect(isChildCoveredByParentOperatorPool({ ...base, parentSessionPoolAssignedBy: "agent" })).toBe(false);
    expect(isChildCoveredByParentOperatorPool({ ...base, poolId: "client-x" })).toBe(false);
    expect(isChildCoveredByParentOperatorPool({ ...base, parentProjectUnreadable: true })).toBe(false);
    expect(isChildCoveredByParentOperatorPool({ ...base, childProjectUnreadable: true })).toBe(false);
  });
});

describe("cross-payer confirm guard (pure policy)", () => {
  it("admits a project's default pool alone when allowedPools is unset or empty, and Default Pool alone when neither is set", () => {
    expect(effectiveAllowedPoolsForProject(undefined)).toEqual(["default"]);
    expect(effectiveAllowedPoolsForProject({ allowedPools: [] })).toEqual(["default"]);
    expect(effectiveAllowedPoolsForProject({ defaultPoolId: "studio" })).toEqual(["studio"]);
    expect(effectiveAllowedPoolsForProject({ defaultPoolId: "studio", allowedPools: [] })).toEqual(["studio"]);
    expect(effectiveAllowedPoolsForProject({ defaultPoolId: "studio", allowedPools: ["client-x"] })).toEqual([
      "client-x",
    ]);

    // A project with only defaultPoolId set must require confirmation before crossing to Default Pool.
    const defaultOnlyProject = { id: "p-default-only", name: "Default-Only Project", defaultPoolId: "studio" };
    expect(checkCrossPayerPoolAccess({ requestedPool: STUDIO_POOL, project: defaultOnlyProject })).toMatchObject({
      allowed: true,
      allowedPools: ["studio"],
    });
    expect(checkCrossPayerPoolAccess({ requestedPool: DEFAULT_POOL, project: defaultOnlyProject })).toMatchObject({
      allowed: false,
      requiresConfirmation: true,
      allowedPools: ["studio"],
    });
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
