import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import type { ProjectPoolBinding } from "../../projects/pool-read.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";

// Which accounts a harness's list may not reach (D-1214): those of a named pool that is neither Default nor the
// harness's bound one. Before pools fence nothing is; when they fence and cannot be read, every account is.

const world = vi.hoisted(() => ({
  fenced: true,
  pools: [] as AccountPool[],
  fail: false,
  projects: [] as ProjectPoolBinding[],
  projectsUnavailable: false,
}));

vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../agents/routing/pools-store.js")>();
  return {
    ...real,
    isPoolListFenced: (poolId: string | undefined) => world.fenced || real.isHardPoolFenceId(poolId),
    listAccountPools: () => {
      if (world.fail) {
        throw new Error("routing.db unreadable");
      }
      return world.pools;
    },
  };
});

vi.mock("../../projects/pool-read.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../projects/pool-read.js")>();
  return {
    ...real,
    listProjectPoolBindingsStrict: () =>
      world.projectsUnavailable
        ? { status: "unavailable" as const, error: "projects db unreadable" }
        : { status: "present" as const, projects: world.projects },
  };
});

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const { readAccountsOfOtherPools, resolveHarnessPoolAccountOtherProject } = await import("./other-pools.js");

const pool = (id: string, accountOrder: string[], name = id): AccountPool => ({
  id,
  name,
  isDefault: id === "default",
  accountOrder,
  strategy: { kind: "inherit" },
});

describe("accounts of other pools", () => {
  beforeEach(() => {
    world.fenced = true;
    world.fail = false;
    world.projectsUnavailable = false;
    world.pools = [
      pool("default", ["a6", "a8"], "Default Pool"),
      pool("claude-code-pool", ["a1", "a3"], "Claude Code Pool"),
      pool("beta-pool", ["a2", "a9", "a6"], "Beta Pool"),
    ];
    world.projects = [
      { id: "proj-alpha", name: "Alpha", defaultPoolId: "claude-code-pool" },
      { id: "proj-beta", name: "Beta", defaultPoolId: "beta-pool" },
    ];
  });

  it("are a named pool's own, not Default's, and not the bound pool's", () => {
    const elsewhere = readAccountsOfOtherPools("claude-code-pool");
    expect(["a1", "a2", "a3", "a6", "a8", "a9", "a-new"].filter(elsewhere)).toEqual(["a2", "a9"]);
    // Bound to Default, or to nothing, Claude Code's own are another pool's too.
    expect(["a1", "a2", "a3", "a6"].filter(readAccountsOfOtherPools(undefined))).toEqual(["a1", "a2", "a3"]);
    expect(["a1", "a2"].filter(readAccountsOfOtherPools("default"))).toEqual(["a1", "a2"]);
    // Bound to Beta, Alpha's are the other pool's.
    expect(["a1", "a2", "a6"].filter(readAccountsOfOtherPools("BETA-POOL"))).toEqual(["a1"]);
  });

  it("are none before pools fence, as before pools existed", () => {
    world.fenced = false;
    expect(readAccountsOfOtherPools(undefined)("a2")).toBe(false);
  });

  it("are another pool's for a harness bound to a named pool, though Default's row does not fence yet", () => {
    world.fenced = false;
    expect(["a1", "a2", "a6"].filter(readAccountsOfOtherPools("claude-code-pool"))).toEqual(["a2"]);
    // When those pools cannot be read, a named binding fails closed.
    world.pools = [];
    expect(readAccountsOfOtherPools("claude-code-pool")("a1")).toBe(true);
  });

  it("are every account when the pools fence and cannot be read", () => {
    world.fail = true;
    expect(readAccountsOfOtherPools("claude-code-pool")("a1")).toBe(true);
    world.fail = false;
    world.pools = [];
    expect(readAccountsOfOtherPools("claude-code-pool")("a1")).toBe(true);
  });

  it("resolves both project names for another project's account and leaves same-project accounts clear", () => {
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a1")).toBeUndefined();
    // Unbound, Default Pool is home: a6 (Default and Beta) is clear.
    expect(resolveHarnessPoolAccountOtherProject(undefined, "a6")).toBeUndefined();
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a2")).toEqual({
      accountProject: "Beta",
      harnessProject: "Alpha",
      accountPoolIds: ["beta-pool"],
      harnessPoolId: "claude-code-pool",
    });
    // Falls back to pool names when no project row references the pool.
    world.projects = [];
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a2")).toEqual({
      accountProject: "Beta Pool",
      harnessProject: "Claude Code Pool",
      accountPoolIds: ["beta-pool"],
      harnessPoolId: "claude-code-pool",
    });
  });

  it("counts Default Pool as another project's for a harness bound to a named pool, and as home for an unbound one", () => {
    world.projects.push({ id: DEFAULT_PROJECT_ID, name: "Main" });
    // a8 is only in Default Pool: to Alpha's bound harness it is the default project's.
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a8")).toEqual({
      accountProject: "Main",
      harnessProject: "Alpha",
      accountPoolIds: ["default"],
      harnessPoolId: "claude-code-pool",
    });
    // a6 is in Default and Beta: both are named.
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a6")).toMatchObject({
      accountProject: "Beta",
      accountPoolIds: ["beta-pool", "default"],
    });
    // Unbound, or bound to Default, Default is home.
    expect(resolveHarnessPoolAccountOtherProject(undefined, "a8")).toBeUndefined();
    expect(resolveHarnessPoolAccountOtherProject("default", "a8")).toBeUndefined();
    // With no project naming Default, its pool name is used.
    world.projects = world.projects.filter((project) => project.id !== DEFAULT_PROJECT_ID);
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a8")?.accountProject).toBe("Default Pool");
  });

  it("names the pools by id, so two projects of one name stay apart, and an unbound harness as Default Pool's", () => {
    world.pools.push(pool("beta-pool-2", ["a7"], "Beta Pool"));
    world.projects.push({ id: "proj-beta-2", name: "Beta", defaultPoolId: "beta-pool-2" });
    const first = resolveHarnessPoolAccountOtherProject("CLAUDE-CODE-POOL", "a2");
    const second = resolveHarnessPoolAccountOtherProject("claude-code-pool", "a7");
    expect(first?.accountProject).toBe(second?.accountProject);
    expect(first?.accountPoolIds).toEqual(["beta-pool"]);
    expect(second?.accountPoolIds).toEqual(["beta-pool-2"]);
    expect(first?.harnessPoolId).toBe("claude-code-pool");
    expect(resolveHarnessPoolAccountOtherProject(undefined, "a2")?.harnessPoolId).toBe("default");
    // Unresolved: no owning pool to name.
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a-unassigned")?.accountPoolIds).toEqual([]);
  });

  it("leaves adds unrestricted before pools fence", () => {
    world.fenced = false;
    expect(resolveHarnessPoolAccountOtherProject(undefined, "a2")).toBeUndefined();
  });

  it("fails closed when the account's project or pool store cannot be resolved while fenced", () => {
    // Account in no pool at all while fenced -> project cannot be resolved.
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a-unassigned")).toMatchObject({
      harnessProject: "Alpha",
      unresolved: true,
    });
    // Missing bound pool -> cannot resolve ownership.
    expect(resolveHarnessPoolAccountOtherProject("missing-pool", "a1")).toMatchObject({
      unresolved: true,
    });
    // Unreadable pool store -> fails closed.
    world.fail = true;
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a1")).toMatchObject({
      unresolved: true,
    });
    // Empty pool store while fenced -> fails closed.
    world.fail = false;
    world.pools = [];
    expect(resolveHarnessPoolAccountOtherProject("claude-code-pool", "a1")).toMatchObject({
      unresolved: true,
    });
  });
});
