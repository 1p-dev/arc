import { describe, expect, it, vi } from "vitest";

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

import type { MemorySystemScopePolicy } from "../knowledge/memory-system-access.js";
import type { MemorySystemRow } from "../knowledge/memory-systems.js";
import { saveRoute, writeScopeLabel } from "./route.js";
import type { SaveSystem } from "./types.js";

/**
 * The save route is the one decision about where a save may go (memory
 * provider design, section 05): the order, the reasons and the systems, read
 * from what is handed in, with no provider and no I/O.
 */

const AGENT = "scout";
const INSTANCE: SaveSystem = { id: "instance", name: "this instance's Memory Spaces", outside: false, how: "inbox" };
const ELSEWHERE: SaveSystem = { id: "elsewhere", name: "Elsewhere", outside: true, how: "its own tools" };

/** A Space whose registry id, the key its policies are read by, is its slug here, so the table below reads by name. */
function space(slug: string, overrides: Partial<MemorySystemRow> = {}): MemorySystemRow {
  return {
    slug,
    memory_id: slug,
    space_kind: "shared",
    owner_agent_id: null,
    audience: "internal",
    summary: null,
    purpose: null,
    access_json: { audience: "internal", owners: [], agents: {} },
    ...overrides,
  } as MemorySystemRow;
}

function policy(overrides: Partial<MemorySystemScopePolicy>): MemorySystemScopePolicy {
  return { projectLinked: false, projectWrite: false, global: false, globalWrite: false, ...overrides };
}

const SPACES = [
  space("legacy", {
    access_json: { audience: "internal", owners: [], agents: { [AGENT]: { r: true, w: true, s: true } } },
  }),
  space("everyone", { summary: "What every project shares", audience: "public" }),
  space("grandparent"),
  space("parent"),
  space("own-project", { purpose: "The project's decisions\nand more" }),
  space("mine", { space_kind: "agent", owner_agent_id: AGENT }),
  space("read-only"),
  space("someone-elses", { space_kind: "agent", owner_agent_id: "other" }),
];

const POLICIES = new Map<string, MemorySystemScopePolicy>([
  ["own-project", policy({ projectLinked: true, projectWrite: true })],
  [
    "parent",
    policy({
      projectLinked: true,
      projectWrite: true,
      inheritedFrom: { projectId: "p1", projectName: "Europe", depth: 1 },
    }),
  ],
  [
    "grandparent",
    policy({
      projectLinked: true,
      projectWrite: true,
      inheritedFrom: { projectId: "p0", projectName: "G1", depth: 2 },
    }),
  ],
  ["everyone", policy({ global: true, globalWrite: true })],
  ["read-only", policy({ projectLinked: true, projectWrite: false })],
]);

describe("the save route", () => {
  it("orders the project's own Spaces, then those from above nearest first, the agent's own, Global and legacy", () => {
    const route = saveRoute({ agentId: AGENT }, { spaces: SPACES, policies: POLICIES, systemOf: () => INSTANCE });
    expect(route.locations.map((location) => location.space)).toEqual([
      "own-project",
      "parent",
      "grandparent",
      "mine",
      "everyone",
      "legacy",
    ]);
  });

  it("offers no Space the agent may only read, and none it has no right to", () => {
    const route = saveRoute({ agentId: AGENT }, { spaces: SPACES, policies: POLICIES, systemOf: () => INSTANCE });
    const offered = route.locations.map((location) => location.space);
    expect(offered).not.toContain("read-only");
    expect(offered).not.toContain("someone-elses");
  });

  it("says when to use each one, and keeps the guide's label for the same reasons", () => {
    const route = saveRoute({ agentId: AGENT }, { spaces: SPACES, policies: POLICIES, systemOf: () => INSTANCE });
    const bySpace = new Map(route.locations.map((location) => [location.space, location]));
    expect(bySpace.get("own-project")).toMatchObject({
      when: "This project's memory: what holds for this project",
      description: "The project's decisions",
    });
    expect(bySpace.get("parent")?.when).toBe("From project Europe: only what is about that project");
    expect(bySpace.get("mine")?.when).toBe("Your own memory: your role, and what holds across projects");
    expect(bySpace.get("everyone")).toMatchObject({
      when: "Every project reads this",
      description: "What every project shares",
      audience: "public",
    });
    expect(bySpace.get("legacy")?.when).toBe("Granted to you directly");
    expect(writeScopeLabel(bySpace.get("parent")!.via)).toBe("from project Europe");
    expect(writeScopeLabel(bySpace.get("own-project")!.via)).toBe("current project");
  });

  it("says every reason a Space is offered, one sentence each", () => {
    const both = space("both");
    const route = saveRoute(
      { agentId: AGENT },
      {
        spaces: [both],
        policies: new Map([
          ["both", policy({ projectLinked: true, projectWrite: true, global: true, globalWrite: true })],
        ]),
        systemOf: () => INSTANCE,
      },
    );
    expect(route.locations[0].when).toBe(
      "This project's memory: what holds for this project. Every project reads this",
    );
    expect(writeScopeLabel(route.locations[0].via)).toBe("current project, global");
  });

  it("lists each system in use once, in the order its first location comes", () => {
    const route = saveRoute(
      { agentId: AGENT },
      {
        spaces: SPACES,
        policies: POLICIES,
        systemOf: (row) => (row.slug === "parent" || row.slug === "everyone" ? ELSEWHERE : INSTANCE),
      },
    );
    expect(route.systems.map((system) => system.id)).toEqual(["instance", "elsewhere"]);
    expect(route.locations.find((location) => location.space === "parent")?.system).toBe("elsewhere");
  });

  it("still routes to the agent's own and legacy Spaces when the project's connections cannot be read", () => {
    const route = saveRoute({ agentId: AGENT }, { spaces: SPACES, policies: undefined, systemOf: () => INSTANCE });
    expect(route.locations.map((location) => location.space)).toEqual(["mine", "legacy"]);
  });

  it("routes nothing for a caller with no agent", () => {
    expect(saveRoute({}, { spaces: SPACES, policies: POLICIES, systemOf: () => INSTANCE })).toEqual({
      systems: [],
      locations: [],
    });
  });

  it("places a memory connected from an account as the project's own, or as one every project reads, under its provider's system", () => {
    const route = saveRoute(
      { agentId: AGENT },
      {
        spaces: SPACES,
        policies: POLICIES,
        systemOf: () => INSTANCE,
        memories: [
          {
            space: "manual-fold:launch",
            description: "Launch notes, kept at Fold",
            system: ELSEWHERE,
            everyProject: false,
          },
          { space: "manual-fold:brand", description: "Brand, kept at Fold", system: ELSEWHERE, everyProject: true },
        ],
      },
    );
    const order = route.locations.map((location) => location.space);
    expect(order.slice(0, 2)).toEqual(["manual-fold:launch", "own-project"]);
    expect(order.indexOf("manual-fold:brand")).toBeGreaterThan(order.indexOf("mine"));
    expect(route.locations[0]).toMatchObject({
      system: "elsewhere",
      when: "This project's memory: what holds for this project",
    });
    expect(route.systems.map((system) => system.id)).toEqual(["elsewhere", "instance"]);
  });
});
