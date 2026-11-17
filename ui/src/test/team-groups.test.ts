import { describe, expect, it } from "vitest";

import { groupLabel, groupTeam } from "@/components/team-view/team-groups";

type M = { agentId: string; role: string; position: number };
const m = (agentId: string, role: string, position = 0): M => ({ agentId, role, position });
const ids = (members: M[]) => members.map((member) => member.agentId);

describe("a team has managers and workers, by role alone", () => {
  it("is a manager when the role is manager, trimmed and in any case, and a worker for every other role", () => {
    const { managers, groups } = groupTeam([
      m("a", "manager", 0),
      m("b", " Manager ", 1),
      m("c", "MANAGER", 2),
      m("d", "worker", 3),
      m("e", "specialist", 4),
      m("f", "Legal reviewer", 5),
      m("g", "managers", 6),
    ]);
    expect(ids(managers)).toEqual(["a", "b", "c"]);
    expect(groups.flatMap((group) => ids(group.members)).sort()).toEqual(["d", "e", "f", "g"]);
  });

  it("has no managers, and so no line to draw, when no member is one", () => {
    const { managers, groups } = groupTeam([m("a", "worker"), m("b", "specialist", 1)]);
    expect(managers).toEqual([]);
    expect(groups.map((group) => group.label)).toEqual(["Worker", "Specialist"]);
  });

  it("is empty for a team with no members", () => {
    expect(groupTeam([])).toEqual({ managers: [], groups: [] });
  });
});

describe("the workers are in groups, one per role as roleLabel writes it", () => {
  it("puts Worker first, then Specialist, then any other role in alphabetical order", () => {
    const { groups } = groupTeam([
      m("a", "Reviewer", 0),
      m("b", "specialist", 1),
      m("c", "analyst", 2),
      m("d", "worker", 3),
      m("e", "Zebra handler", 4),
      m("f", "Auditor", 5),
    ]);
    expect(groups.map((group) => group.label)).toEqual(["Worker", "Specialist", "analyst", "Auditor", "Reviewer", "Zebra handler"]);
  });

  it("is one group for one role written in different cases, labelled as roleLabel writes it", () => {
    const { groups } = groupTeam([m("a", "WORKER", 0), m("b", "worker", 1), m("c", " Worker ", 2)]);
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("Worker");
    expect(ids(groups[0].members)).toEqual(["a", "b", "c"]);
  });

  it("keeps another role's text as written, so two spellings of it are two groups", () => {
    const { groups } = groupTeam([m("a", "Legal", 0), m("b", "legal", 1)]);
    expect(groups.map((group) => group.label).sort()).toEqual(["Legal", "legal"]);
  });

  it("counts an empty role as a worker, the runtime's default, not as a group of its own", () => {
    expect(groupLabel("")).toBe("Worker");
    expect(groupLabel("   ")).toBe("Worker");
    const { managers, groups } = groupTeam([m("a", "", 0), m("b", "worker", 1)]);
    expect(managers).toEqual([]);
    expect(groups.map((group) => [group.label, ids(group.members)])).toEqual([["Worker", ["a", "b"]]]);
  });

  it("is a group of one for a role held once, which the view draws as the member itself", () => {
    const { groups } = groupTeam([m("a", "worker", 0), m("b", "worker", 1), m("c", "specialist", 2)]);
    expect(groups.map((group) => group.members.length)).toEqual([2, 1]);
  });
});

describe("inside a list the team's own order holds", () => {
  it("is the position, then the agent id, for the managers and for each group", () => {
    const { managers, groups } = groupTeam([
      m("zed", "worker", 2),
      m("amy", "worker", 2),
      m("bo", "worker", 0),
      m("mia", "manager", 5),
      m("lee", "manager", 1),
      m("ann", "manager", 1),
    ]);
    expect(ids(managers)).toEqual(["ann", "lee", "mia"]);
    expect(ids(groups[0].members)).toEqual(["bo", "amy", "zed"]);
  });

  it("does not reorder or change what it was given", () => {
    const given = [m("b", "worker", 1), m("a", "manager", 0)];
    const copy = structuredClone(given);
    groupTeam(given);
    expect(given).toEqual(copy);
  });
});
