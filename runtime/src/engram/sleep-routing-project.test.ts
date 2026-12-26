import { describe, expect, it, vi } from "vitest";
import { UNREADABLE_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { MemorySpacePermanentFaultError } from "../memory-spaces/provider.js";
import { UNREADABLE_PROJECT_ID } from "../projects/pool-read.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  describeEngramSleepPoolsDiffer,
  engramSleepSlugFromSessionKey,
  resolveEngramSleepRoutingProject,
  resolveEngramSpaceRoutingProject,
  routingProjectIdForSession,
  type EngramSleepRoutingDeps,
  type EngramSleepSpace,
} from "./sleep-routing-project.js";

const DEFAULT = { id: DEFAULT_PROJECT_ID, name: "Default Project" };
const NORTH = { id: "p-north", name: "Team North" };
const PLAYER_ONE = { id: "p-player-one", name: "Player One" };
const SOUTH = { id: "p-south", name: "Team South" };

const POOLS: Record<string, string> = { "p-north": "g1", "p-player-one": "default", "p-south": "g1" };
const deps = {
  isRuleMemberAgent: (agentId: string) => agentId === "main" || agentId === "general",
  projectPoolId: (projectId: string) => POOLS[projectId] ?? "default",
};

function space(overrides: Partial<EngramSleepSpace>): EngramSleepSpace {
  return { slug: "s", kind: "shared", ownerAgentId: null, projects: [], ...overrides };
}

describe("engramSleepSlugFromSessionKey", () => {
  it("reads the slug of a sleep key only", () => {
    expect(engramSleepSlugFromSessionKey("agent:engram:sleep:north-memory:q-1")).toBe("north-memory");
    expect(engramSleepSlugFromSessionKey("agent:engram:cancelled:north-memory:1")).toBeNull();
    expect(engramSleepSlugFromSessionKey("agent:main:sleep:north-memory:q-1")).toBeNull();
    expect(engramSleepSlugFromSessionKey("agent:engram:sleep:north-memory")).toBeNull();
    expect(engramSleepSlugFromSessionKey("agent:engram:sleep:a:b:c")).toBeNull();
    expect(engramSleepSlugFromSessionKey(undefined)).toBeNull();
  });
});

describe("resolveEngramSpaceRoutingProject", () => {
  it("routes an agent's own space as its owner's one project", () => {
    expect(
      resolveEngramSpaceRoutingProject(
        space({ kind: "agent", ownerAgentId: "team-agent", projects: [DEFAULT, NORTH] }),
        deps,
      ),
    ).toMatchObject({ kind: "project", projectId: "p-north" });
  });

  it("keeps the Default route for an owner in projects by rule", () => {
    expect(
      resolveEngramSpaceRoutingProject(
        space({ kind: "agent", ownerAgentId: "main", projects: [DEFAULT, NORTH, PLAYER_ONE] }),
        deps,
      ),
    ).toMatchObject({ kind: "none", reason: "owner_in_projects_by_rule" });
    // Even where the rule member is in just one non-Default project.
    expect(
      resolveEngramSpaceRoutingProject(space({ kind: "agent", ownerAgentId: "general", projects: [NORTH] }), deps),
    ).toMatchObject({ kind: "none", reason: "owner_in_projects_by_rule" });
  });

  it("keeps the Default route, without refusing, for an owner working in several projects", () => {
    const poolOf = vi.fn(deps.projectPoolId);
    expect(
      resolveEngramSpaceRoutingProject(
        space({ kind: "agent", ownerAgentId: "shared-runner", projects: [PLAYER_ONE, NORTH, SOUTH] }),
        { ...deps, projectPoolId: poolOf },
      ),
    ).toMatchObject({ kind: "none", reason: "owner_in_several_projects" });
    expect(poolOf).not.toHaveBeenCalled();
  });

  it("keeps the Default route for an agent space without an owner", () => {
    expect(
      resolveEngramSpaceRoutingProject(space({ kind: "agent", ownerAgentId: null, projects: [NORTH] }), deps),
    ).toMatchObject({ kind: "none", reason: "no_owner" });
  });

  it("routes a shared space as its one linked project, ignoring Default", () => {
    expect(resolveEngramSpaceRoutingProject(space({ projects: [DEFAULT, NORTH] }), deps)).toMatchObject({
      kind: "project",
      projectId: "p-north",
    });
  });

  it("keeps the Default route for a space with no project", () => {
    expect(resolveEngramSpaceRoutingProject(space({ projects: [] }), deps)).toMatchObject({ kind: "none" });
    expect(resolveEngramSpaceRoutingProject(space({ projects: [DEFAULT] }), deps)).toMatchObject({ kind: "none" });
  });

  it("routes a shared space linked to several projects on one pool", () => {
    expect(resolveEngramSpaceRoutingProject(space({ projects: [SOUTH, NORTH] }), deps)).toMatchObject({
      kind: "project",
      projectId: "p-north",
    });
  });

  it("refuses a shared space linked to projects whose pools differ", () => {
    const result = resolveEngramSpaceRoutingProject(space({ slug: "mixed", projects: [NORTH, PLAYER_ONE] }), deps);
    expect(result).toEqual({
      kind: "pools_differ",
      slug: "mixed",
      projects: [
        { projectId: "p-north", projectName: "Team North", poolId: "g1" },
        { projectId: "p-player-one", projectName: "Player One", poolId: "default" },
      ],
    });
    if (result.kind !== "pools_differ") {
      throw new Error("expected pools_differ");
    }
    const described = describeEngramSleepPoolsDiffer(result);
    expect(described.logLine).toBe(
      "evt=engram-sleep-refused-pools-differ slug=mixed project=p-north pool=g1 project=p-player-one pool=default",
    );
    expect(described.reason).toContain("Team North (pool g1), Player One (pool default)");
    expect(described.remediation).toContain("Link the Memory Space to one project");
  });
});

describe("routingProjectIdForSession", () => {
  const sessionDeps: EngramSleepRoutingDeps = {
    ...deps,
    readSpace: (slug: string) =>
      slug === "north-memory"
        ? { memory_id: "m-north", space_kind: "shared" as const, owner_agent_id: null }
        : slug === "mixed"
          ? { memory_id: "m-mixed", space_kind: "shared" as const, owner_agent_id: null }
          : null,
    spaceProjects: (row: { memory_id: string }) => (row.memory_id === "m-north" ? [NORTH] : [NORTH, PLAYER_ONE]),
  };

  it("routes a sleep as its space's project, not the session's filing", () => {
    const filed = vi.fn(() => DEFAULT_PROJECT_ID);
    expect(routingProjectIdForSession("agent:engram:sleep:north-memory:q-1", filed, sessionDeps)).toBe("p-north");
    expect(filed).not.toHaveBeenCalled();
  });

  it("falls back to the session's filing for other sessions and project-less sleeps", () => {
    expect(routingProjectIdForSession("agent:main:main", () => "p-filed", sessionDeps)).toBe("p-filed");
    expect(routingProjectIdForSession("agent:engram:sleep:gone:q-1", () => DEFAULT_PROJECT_ID, sessionDeps)).toBe(
      DEFAULT_PROJECT_ID,
    );
    expect(
      routingProjectIdForSession(
        "agent:main:main",
        () => {
          throw new Error("db");
        },
        sessionDeps,
      ),
    ).toBe(UNREADABLE_PROJECT_ID);
  });

  it("throws, to be tried again, rather than route a sleep whose space's pools can't be read", () => {
    // Every pool unreadable would otherwise look like projects that agree.
    const unread = { ...sessionDeps, projectPoolId: () => UNREADABLE_ACCOUNT_POOL_ID };
    let thrown: unknown;
    try {
      routingProjectIdForSession("agent:engram:sleep:mixed:q-1", () => DEFAULT_PROJECT_ID, unread);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { engramFailure?: unknown }).engramFailure).toMatchObject({
      permanence: "transient",
      code: "project_pools_unreadable",
      remediation: expect.stringContaining("choose its pools again under Account pools"),
    });
  });

  it("throws rather than route a sleep whose space's pools differ", () => {
    expect(() =>
      routingProjectIdForSession("agent:engram:sleep:mixed:q-1", () => DEFAULT_PROJECT_ID, sessionDeps),
    ).toThrow(MemorySpacePermanentFaultError);
    try {
      routingProjectIdForSession("agent:engram:sleep:mixed:q-1", () => DEFAULT_PROJECT_ID, sessionDeps);
    } catch (error) {
      expect((error as MemorySpacePermanentFaultError).engramFailure).toMatchObject({
        scope: "memory_space",
        permanence: "permanent",
        category: "routing",
        code: "project_pools_differ",
      });
    }
  });

  it("reads nothing for a key that is not a sleep", () => {
    expect(resolveEngramSleepRoutingProject("agent:main:main", sessionDeps)).toEqual({
      kind: "none",
      reason: "not_a_sleep_session",
    });
  });
});
