import { describe, expect, it } from "vitest";

import { newTeamId } from "@/gateway/teamsApi";
import { TEAM_LIMITS } from "@/pages/teams/team-limits";

/**
 * The page's limits are a copy of the runtime's (the UI cannot import runtime
 * code), so this holds the copy to the module that owns them. The runtime's
 * module is read through import.meta.glob, as known-ui-routes.test.tsx reads
 * its runtime list, so the UI type-check never follows it.
 */
const RUNTIME_TYPES = import.meta.glob<{ TEAM_LIMITS: Record<string, number>; TEAM_ID_PATTERN: string }>(
  "../../../runtime/src/teams/types.ts",
  { eager: true },
);

function runtimeTypes() {
  const modules = Object.values(RUNTIME_TYPES);
  expect(modules, "runtime/src/teams/types.ts has moved: re-point this glob").toHaveLength(1);
  return modules[0];
}

describe("the page's team limits", () => {
  it("are the build contract's", () => {
    expect(TEAM_LIMITS).toEqual({ name: 80, role: 40, title: 80, summary: 200, description: 4000, members: 50 });
  });

  // The runtime and the page land together, so a missing module is a moved
  // file, never a reason to skip the comparison.
  it("are the runtime's TEAM_LIMITS, value for value", () => {
    expect(TEAM_LIMITS).toEqual(runtimeTypes().TEAM_LIMITS);
  });
});

describe("a team id the page mints for New team", () => {
  // teams.create refuses an id outside the pattern with an INVALID_REQUEST frame.
  it("is one the runtime's teams.create takes, and new each time", () => {
    const pattern = new RegExp(runtimeTypes().TEAM_ID_PATTERN);
    const ids = Array.from({ length: 20 }, () => newTeamId());
    for (const id of ids) expect(id).toMatch(pattern);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
