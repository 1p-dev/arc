import { describe, expect, it } from "vitest";

import { TEAM_LIMITS } from "@/pages/teams/team-limits";

/**
 * The page's limits are a copy of the runtime's (the UI cannot import runtime
 * code), so this holds the copy to the module that owns them. The runtime's
 * module is read through import.meta.glob, as known-ui-routes.test.tsx reads
 * its runtime list, so the UI type-check never follows it.
 */
const RUNTIME_TYPES = import.meta.glob<{ TEAM_LIMITS: Record<string, number> }>("../../../runtime/src/teams/types.ts", {
  eager: true,
});
const runtime = Object.values(RUNTIME_TYPES)[0];

describe("the page's team limits", () => {
  it("are the build contract's", () => {
    expect(TEAM_LIMITS).toEqual({ name: 80, role: 40, title: 80, summary: 200, description: 4000, members: 50 });
  });

  // The runtime's teams module lands with the runtime lane's commits; on a tree
  // without it this case has nothing to compare and is skipped, not passed.
  it.runIf(runtime !== undefined)("are the runtime's TEAM_LIMITS, value for value", () => {
    expect(TEAM_LIMITS).toEqual(runtime?.TEAM_LIMITS);
  });
});
