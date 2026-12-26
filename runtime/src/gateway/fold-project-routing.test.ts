import { beforeEach, describe, expect, it, vi } from "vitest";
import { UNREADABLE_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import type { MemorySystemRow } from "../knowledge/memory-systems.js";
import type { StoredMemorySpace } from "../memory-space-registry/store.js";
import { UNREADABLE_PROJECT_ID } from "../projects/pool-read.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { foldProjectRoutingProjectId, type FoldProjectRoutingDeps } from "./fold-project-routing.js";

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logger }));

const DEFAULT = { id: DEFAULT_PROJECT_ID, name: "Default Project" };
const NORTH = { id: "p-north", name: "Team North" };
const SOUTH = { id: "p-south", name: "Team South" };
const PLAYER_ONE = { id: "p-player-one", name: "Player One" };
const POOLS: Record<string, string> = { "p-north": "g1", "p-south": "g1", "p-player-one": "default" };

function stored(id: string, kind: StoredMemorySpace["kind"] = "instance"): StoredMemorySpace {
  return {
    id,
    kind,
    provider: "fold-community",
    spaceId: id,
    title: null,
    titleFrom: null,
    providerTitle: null,
    account: null,
    indexSource: null,
    indexMade: `fold-${id}`,
    createdAt: 0,
    updatedAt: 0,
  };
}

type System = Pick<MemorySystemRow, "memory_id" | "slug" | "space_kind" | "owner_agent_id">;

const SYSTEMS: Record<string, System> = {
  "m-north": { memory_id: "m-north", slug: "north-memory", space_kind: "shared", owner_agent_id: null },
  "m-agent": { memory_id: "m-agent", slug: "north-agent-memory", space_kind: "agent", owner_agent_id: "north-agent" },
  "m-mixed": { memory_id: "m-mixed", slug: "mixed-memory", space_kind: "shared", owner_agent_id: null },
  "m-loose": { memory_id: "m-loose", slug: "loose-memory", space_kind: "shared", owner_agent_id: null },
};
const LINKS: Record<string, Array<{ id: string; name: string }>> = {
  "m-north": [DEFAULT, NORTH],
  "m-agent": [NORTH],
  "m-mixed": [NORTH, PLAYER_ONE],
  "m-loose": [DEFAULT],
};
const MADE: Record<string, StoredMemorySpace[]> = {
  "fold-north": [stored("m-north")],
  "fold-agent": [stored("m-agent")],
  "fold-mixed": [stored("m-mixed")],
  "fold-loose": [stored("m-loose")],
  "fold-twice": [stored("m-north"), stored("m-agent")],
  "fold-connected": [stored("m-north", "connected")],
};

const deps: FoldProjectRoutingDeps = {
  spacesMadeAs: (id) => MADE[id] ?? [],
  instanceSystem: (memoryId) => (SYSTEMS[memoryId] as MemorySystemRow | undefined) ?? null,
  spaceProjects: (row) => LINKS[row.memory_id] ?? [],
  projectPoolId: (projectId) => POOLS[projectId] ?? "default",
  isRuleMemberAgent: (agentId) => agentId === "main",
};

beforeEach(() => {
  logger.warn.mockClear();
});

describe("foldProjectRoutingProjectId", () => {
  it("routes a call for a shared space as its one linked project", () => {
    expect(foldProjectRoutingProjectId("fold-north", deps)).toBe("p-north");
    expect(foldProjectRoutingProjectId("  fold-north  ", deps)).toBe("p-north");
  });

  it("routes a call for an agent's own space as its owner's one project", () => {
    expect(foldProjectRoutingProjectId("fold-agent", deps)).toBe("p-north");
  });

  it("keeps Default with no header, an unknown project, or a space with no project", () => {
    expect(foldProjectRoutingProjectId(undefined, deps)).toBeUndefined();
    expect(foldProjectRoutingProjectId("   ", deps)).toBeUndefined();
    expect(foldProjectRoutingProjectId("fold-nobody", deps)).toBeUndefined();
    expect(foldProjectRoutingProjectId("fold-loose", deps)).toBeUndefined();
    expect(foldProjectRoutingProjectId("x".repeat(129), { ...deps, spacesMadeAs: () => MADE["fold-north"] })).toBe(
      undefined,
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("matches only the instance's own spaces, never a connected space's index record", () => {
    expect(foldProjectRoutingProjectId("fold-connected", deps)).toBeUndefined();
  });

  it("keeps Default, with a log line, when two spaces claim one Fold project", () => {
    expect(foldProjectRoutingProjectId("fold-twice", deps)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith("evt=fold-project-route-ambiguous spaces=2 route=default");
  });

  it("keeps Default without refusing for a shared space whose projects pay from different pools, naming the space and each project with its pool", () => {
    expect(foldProjectRoutingProjectId("fold-mixed", deps)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'evt=fold-project-route-pools-differ space="mixed-memory" project="Team North" pool=g1 project="Player One" pool=default route=default',
    );
  });

  it("routes a shared space linked to several projects on one pool", () => {
    LINKS["m-mixed-same"] = [SOUTH, NORTH];
    SYSTEMS["m-mixed-same"] = { ...SYSTEMS["m-mixed"], memory_id: "m-mixed-same" };
    MADE["fold-mixed-same"] = [stored("m-mixed-same")];
    expect(foldProjectRoutingProjectId("fold-mixed-same", deps)).toBe("p-north");
  });

  it("is routed as the unreadable project when a linked project's pools can't be read", () => {
    const unread = (projectId: string) => (projectId === "p-north" ? UNREADABLE_ACCOUNT_POOL_ID : "default");
    expect(foldProjectRoutingProjectId("fold-mixed", { ...deps, projectPoolId: unread })).toBe(UNREADABLE_PROJECT_ID);
    expect(logger.warn).toHaveBeenCalledWith(
      'evt=fold-project-route-pools-unreadable space="mixed-memory" route=refused',
    );
  });

  it("is routed as the unreadable project, with a log line, when a store can't be read", () => {
    const failing = (name: keyof FoldProjectRoutingDeps): FoldProjectRoutingDeps => ({
      ...deps,
      [name]: () => {
        throw new Error("SQLITE_BUSY with a path /secret/state/1p.db");
      },
    });
    for (const name of ["spacesMadeAs", "instanceSystem", "spaceProjects", "projectPoolId"] as const) {
      logger.warn.mockClear();
      expect(foldProjectRoutingProjectId(name === "projectPoolId" ? "fold-mixed" : "fold-north", failing(name))).toBe(
        UNREADABLE_PROJECT_ID,
      );
      expect(logger.warn).toHaveBeenCalledWith("evt=fold-project-route-unreadable error=Error route=refused");
    }
  });
});
