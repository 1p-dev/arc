import { describe, expect, it, vi } from "vitest";
import { describePoolPayer, type ResolvedActivePool } from "../../agents/routing/active-pool.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/pool-read.js";
import { describeRoutingTestPools, withNamedProject, withSimulatedAgentProject } from "./routing-pool-context.js";

// The pool half of routing.test, with the stores out of the way: the report reads what the route resolved, the chat's
// row, one fallback resolution and one project, and states them without recomputing the hierarchy.

const G1: AccountPool = {
  id: "g1",
  name: "G1",
  isDefault: false,
  accountOrder: [],
  strategy: { kind: "inherit" },
};

const DEFAULT_POOL: AccountPool = {
  id: "default",
  name: "Default Pool",
  isDefault: true,
  accountOrder: [],
  strategy: { kind: "inherit" },
};

function resolved(pool: AccountPool, source: ResolvedActivePool["source"]): ResolvedActivePool {
  return { poolId: pool.id, pool, source, exists: true };
}

const NO_PROJECT = { readProject: () => null };

/** A route that resolved to Default Pool, the answer for a chat or run with nothing bound. */
const DEFAULT_ROUTE = { poolId: "default", poolName: "Default Pool", poolSource: "default", poolExists: true } as const;

describe("routing.test's active pool", () => {
  it.each(["session_explicit", "session_inherited", "agent", "project", "default"] as const)(
    "reports the tier the route resolved the pool from: %s",
    (source) => {
      const { activePool } = describeRoutingTestPools(
        { route: { poolId: "g1", poolName: "G1", poolSource: source, poolExists: true }, context: {} },
        NO_PROJECT,
      );
      expect(activePool).toEqual({
        id: "g1",
        name: "G1",
        source,
        exists: true,
        payerSummary: describePoolPayer(G1),
      });
    },
  );

  it("says so when the pool in force does not exist, and does not read it as Default", () => {
    const { activePool } = describeRoutingTestPools(
      {
        route: { poolId: "ghost", poolName: "ghost", poolSource: "session_explicit", poolExists: false },
        context: {},
      },
      NO_PROJECT,
    );
    expect(activePool).toMatchObject({ id: "ghost", source: "session_explicit", exists: false });
  });

  it("names Default Pool when the route carries no pool because its row is not stored yet", () => {
    const { activePool } = describeRoutingTestPools(
      { route: { poolSource: "default", poolExists: true }, context: {} },
      NO_PROJECT,
    );
    expect(activePool).toEqual({
      id: "default",
      name: "Default Pool",
      source: "default",
      exists: true,
      payerSummary: describePoolPayer(DEFAULT_POOL),
    });
    expect(activePool.payerSummary).toBe("Default Pool (instance default accounts)");
  });

  it("passes the fenced-store flag through only when the route has it", () => {
    const fenced = describeRoutingTestPools(
      { route: { ...DEFAULT_ROUTE, poolStoreUnavailableFenced: true }, context: {} },
      NO_PROJECT,
    );
    expect(fenced.activePool.storeUnavailableFenced).toBe(true);
    const plain = describeRoutingTestPools({ route: DEFAULT_ROUTE, context: {} }, NO_PROJECT);
    expect(plain.activePool).not.toHaveProperty("storeUnavailableFenced");
  });
});

describe("routing.test's inherited fallback", () => {
  const chatRoute = { poolId: "g1", poolName: "G1", poolSource: "session_explicit", poolExists: true } as const;

  it("is what the chat would be on with no pool of its own, asked with the chat's agent and project", () => {
    const resolveFallbackPool = vi.fn(() => resolved(DEFAULT_POOL, "default"));
    const { activePool } = describeRoutingTestPools(
      {
        route: chatRoute,
        context: { agentId: "main", projectId: "proj-1" },
        chatEntry: { poolId: "g1", poolAssignedBy: "operator" },
      },
      { ...NO_PROJECT, resolveFallbackPool },
    );
    expect(resolveFallbackPool).toHaveBeenCalledWith({ agentId: "main", projectId: "proj-1" });
    expect(activePool.inheritedFallback).toEqual({ id: "default", name: "Default Pool", source: "default" });
  });

  it("follows the agent or project pool the chat would fall back to", () => {
    const { activePool } = describeRoutingTestPools(
      { route: chatRoute, context: { agentId: "designer" }, chatEntry: { poolId: "g1" } },
      { ...NO_PROJECT, resolveFallbackPool: () => resolved(G1, "agent") },
    );
    expect(activePool.inheritedFallback).toEqual({ id: "g1", name: "G1", source: "agent" });
  });

  it("names a fallback pool whose row is not stored by its id, and Default by its name", () => {
    const unstoredDefault: ResolvedActivePool = { poolId: "default", pool: undefined, source: "default", exists: true };
    const missing = describeRoutingTestPools(
      { route: chatRoute, context: {}, chatEntry: { poolId: "g1" } },
      { ...NO_PROJECT, resolveFallbackPool: () => unstoredDefault },
    );
    expect(missing.activePool.inheritedFallback).toEqual({ id: "default", name: "Default Pool", source: "default" });
    const danglingProject: ResolvedActivePool = { poolId: "gone", pool: undefined, source: "project", exists: false };
    const dangling = describeRoutingTestPools(
      { route: chatRoute, context: {}, chatEntry: { poolId: "g1" } },
      { ...NO_PROJECT, resolveFallbackPool: () => danglingProject },
    );
    expect(dangling.activePool.inheritedFallback).toEqual({ id: "gone", name: "gone", source: "project" });
  });

  it("is left out, without failing the answer, when it cannot be resolved", () => {
    const answer = describeRoutingTestPools(
      { route: chatRoute, context: {}, chatEntry: { poolId: "g1", poolAssignedBy: "operator" } },
      {
        ...NO_PROJECT,
        resolveFallbackPool: () => {
          throw new Error("routing.db is locked");
        },
      },
    );
    expect(answer.activePool).toMatchObject({ id: "g1", source: "session_explicit" });
    expect(answer.activePool).not.toHaveProperty("inheritedFallback");
    expect(answer.sessionPool).toEqual({ poolId: "g1", assignedBy: "operator", coversChildren: true });
  });

  it("is left out, and never asked for, when the chat has no pool of its own", () => {
    const resolveFallbackPool = vi.fn(() => resolved(DEFAULT_POOL, "default"));
    const noEntry = describeRoutingTestPools(
      { route: DEFAULT_ROUTE, context: {} },
      { ...NO_PROJECT, resolveFallbackPool },
    );
    const emptyEntry = describeRoutingTestPools(
      { route: DEFAULT_ROUTE, context: {}, chatEntry: { poolId: "  " } },
      { ...NO_PROJECT, resolveFallbackPool },
    );
    expect(noEntry.activePool).not.toHaveProperty("inheritedFallback");
    expect(emptyEntry.activePool).not.toHaveProperty("inheritedFallback");
    expect(resolveFallbackPool).not.toHaveBeenCalled();
  });
});

describe("routing.test's session pool", () => {
  const route = { poolId: "g1", poolName: "G1", poolSource: "session_explicit", poolExists: true } as const;
  const deps = { ...NO_PROJECT, resolveFallbackPool: () => resolved(DEFAULT_POOL, "default") };

  it("is the chat's stored pool, who assigned it, and that helpers inherit it unless the flag says false", () => {
    expect(
      describeRoutingTestPools({ route, context: {}, chatEntry: { poolId: "g1", poolAssignedBy: "operator" } }, deps)
        .sessionPool,
    ).toEqual({ poolId: "g1", assignedBy: "operator", coversChildren: true });
    expect(
      describeRoutingTestPools(
        { route, context: {}, chatEntry: { poolId: "g1", poolAssignedBy: "inherited", poolCoversChildren: true } },
        deps,
      ).sessionPool,
    ).toEqual({ poolId: "g1", assignedBy: "inherited", coversChildren: true });
    expect(
      describeRoutingTestPools(
        { route, context: {}, chatEntry: { poolId: "g1", poolAssignedBy: "agent", poolCoversChildren: false } },
        deps,
      ).sessionPool,
    ).toEqual({ poolId: "g1", assignedBy: "agent", coversChildren: false });
  });

  it("leaves out an assigner the row does not store", () => {
    const { sessionPool } = describeRoutingTestPools({ route, context: {}, chatEntry: { poolId: "g1" } }, deps);
    expect(sessionPool).toEqual({ poolId: "g1", coversChildren: true });
    expect(sessionPool).not.toHaveProperty("assignedBy");
  });

  it("is null for a chat with no pool, and for a context that is not a chat", () => {
    expect(describeRoutingTestPools({ route, context: {}, chatEntry: {} }, deps).sessionPool).toBeNull();
    expect(describeRoutingTestPools({ route, context: {} }, deps).sessionPool).toBeNull();
  });
});

describe("routing.test's project pool policy", () => {
  const route = DEFAULT_ROUTE;

  it("lists the stored pools and the effective ones: a list that is set is the list", () => {
    const readProject = vi.fn(() => ({
      id: "proj-1",
      name: "Client X Work",
      allowedPools: ["default", "client-x"],
      defaultPoolId: "client-x",
    }));
    const { projectPoolPolicy } = describeRoutingTestPools(
      { route, context: { projectId: " proj-1 " } },
      { readProject },
    );
    expect(readProject).toHaveBeenCalledWith("proj-1");
    expect(projectPoolPolicy).toEqual({
      projectId: "proj-1",
      projectName: "Client X Work",
      defaultPoolId: "client-x",
      allowedPools: ["default", "client-x"],
      effectiveAllowedPools: ["default", "client-x"],
    });
  });

  it("is Default plus the project's own default pool when no list is set", () => {
    const withDefault = describeRoutingTestPools(
      { route, context: { projectId: "proj-1" } },
      { readProject: () => ({ id: "proj-1", name: "Alpha", defaultPoolId: "g1" }) },
    ).projectPoolPolicy;
    expect(withDefault).toEqual({
      projectId: "proj-1",
      projectName: "Alpha",
      defaultPoolId: "g1",
      allowedPools: [],
      effectiveAllowedPools: ["default", "g1"],
    });
    const bare = describeRoutingTestPools(
      { route, context: { projectId: "proj-2" } },
      { readProject: () => ({ id: "proj-2", name: "Beta" }) },
    ).projectPoolPolicy;
    expect(bare).toEqual({
      projectId: "proj-2",
      projectName: "Beta",
      allowedPools: [],
      effectiveAllowedPools: ["default"],
    });
    expect(bare).not.toHaveProperty("defaultPoolId");
  });

  it("reads Default Project for a context that names none, as the pool resolution does", () => {
    const readProject = vi.fn(() => ({ id: DEFAULT_PROJECT_ID, name: "Default" }));
    const { projectPoolPolicy } = describeRoutingTestPools({ route, context: {} }, { readProject });
    expect(readProject).toHaveBeenCalledWith(DEFAULT_PROJECT_ID);
    expect(projectPoolPolicy).toMatchObject({ projectId: DEFAULT_PROJECT_ID, effectiveAllowedPools: ["default"] });
  });

  it("is null for a project that does not exist, and for one that cannot be read", () => {
    const missing = describeRoutingTestPools({ route, context: { projectId: "nope" } }, NO_PROJECT);
    expect(missing.projectPoolPolicy).toBeNull();
    const unreadable = describeRoutingTestPools(
      { route, context: { projectId: "proj-1" } },
      {
        readProject: () => {
          throw new Error("1p.db is locked");
        },
      },
    );
    expect(unreadable.projectPoolPolicy).toBeNull();
    // The pool report does not depend on the project read.
    expect(unreadable.activePool).toMatchObject({ id: "default", source: "default" });
  });
});

describe("withNamedProject", () => {
  it("lets a chat with no stored row take the project the caller names", () => {
    expect(withNamedProject({ agentId: "main" }, { chatStored: false, projectId: "proj-1" })).toEqual({
      agentId: "main",
      projectId: "proj-1",
    });
  });

  it("keeps the chat's own project over the one the caller names", () => {
    const own = { agentId: "main", projectId: "own-project" };
    expect(withNamedProject(own, { chatStored: false, projectId: "proj-1" })).toBe(own);
  });

  it("ignores the caller's project for a chat that is stored, and when the caller names none", () => {
    const context = { agentId: "main" };
    expect(withNamedProject(context, { chatStored: true, projectId: "proj-1" })).toBe(context);
    expect(withNamedProject(context, { chatStored: false })).toBe(context);
  });
});

describe("withSimulatedAgentProject", () => {
  it("derives projectId when the simulated agent belongs to exactly one project", () => {
    expect(
      withSimulatedAgentProject(
        { agentId: "local-lead" },
        { listAgentProjects: () => [{ id: "proj-local-one" }] },
      ),
    ).toEqual({
      agentId: "local-lead",
      projectId: "proj-local-one",
    });
  });

  it("does not guess when an agent belongs to zero or multiple projects", () => {
    const multi = { agentId: "main" };
    expect(
      withSimulatedAgentProject(multi, {
        listAgentProjects: () => [{ id: "proj-1" }, { id: "proj-2" }],
      }),
    ).toBe(multi);
    expect(withSimulatedAgentProject(multi, { listAgentProjects: () => [] })).toBe(multi);
  });

  it("keeps an explicit projectId unchanged without querying agent links", () => {
    let called = false;
    const explicit = { agentId: "local-lead", projectId: "proj-explicit" };
    expect(
      withSimulatedAgentProject(explicit, {
        listAgentProjects: () => {
          called = true;
          return [{ id: "proj-other" }];
        },
      }),
    ).toBe(explicit);
    expect(called).toBe(false);
  });
});
