import { describe, expect, it } from "vitest";
import { decideArcAdopt, type ArcAdoptFacts } from "./arc-adopt.js";
import type { ArcMoveRow } from "./arc-move.js";
import { MAX_LINEAGE_DEPTH } from "./session-lineage.js";

const MAI = "agent:main:aa:mai-top";
const PLANNER = "agent:planner:aa:planner-top";
const LEAD_A = "agent:main:subagent:lead-a";

const ROWS: Record<string, ArcMoveRow> = {
  [MAI]: {},
  [PLANNER]: {},
  [LEAD_A]: { spawnedBy: MAI, role: "manager", arcTeam: "div-a", arcTeamsLed: ["div-a"] },
};

function adoptFacts(over: Partial<ArcAdoptFacts> = {}): ArcAdoptFacts {
  return {
    sessionKey: PLANNER,
    session: ROWS[PLANNER],
    leads: [MAI],
    under: ROWS[MAI],
    leadIsBelow: false,
    underDepth: 0,
    branchHeight: 0,
    sessionProject: "p1",
    underProject: "p1",
    ...over,
  };
}

describe("decideArcAdopt", () => {
  it("adopts a top-level planner chat under a top-level chat with no division", () => {
    expect(decideArcAdopt(adoptFacts())).toEqual({
      ok: true,
      plan: {
        sessionKey: PLANNER,
        from: { manager: null, division: null },
        to: { manager: MAI, division: null },
        depth: 1,
      },
    });
  });

  it("refuses cross-project adoption by default, and allows it when allowCrossProject is true", () => {
    expect(decideArcAdopt(adoptFacts({ sessionProject: "p2", underProject: "p1" }))).toMatchObject({
      ok: false,
      status: "other_project",
    });
    expect(
      decideArcAdopt(adoptFacts({ sessionProject: "p2", underProject: "p1", allowCrossProject: true })),
    ).toMatchObject({
      ok: true,
      plan: { sessionKey: PLANNER, to: { manager: MAI, division: null }, depth: 1 },
    });
  });

  it("preserves structural and sandbox guards: unknown, has_manager, closed, cycle, too_deep", () => {
    expect(decideArcAdopt(adoptFacts({ session: undefined }))).toMatchObject({ ok: false, status: "unknown_session" });
    expect(decideArcAdopt(adoptFacts({ session: { spawnedBy: LEAD_A } }))).toMatchObject({
      ok: false,
      status: "has_manager",
    });
    expect(decideArcAdopt(adoptFacts({ closed: "sandboxed" }))).toMatchObject({ ok: false, status: "not_adoptable" });
    expect(decideArcAdopt(adoptFacts({ underClosed: "sandboxed lead" }))).toMatchObject({
      ok: false,
      status: "not_adoptable",
    });
    expect(decideArcAdopt(adoptFacts({ leads: [PLANNER], under: ROWS[PLANNER] }))).toMatchObject({
      ok: false,
      status: "cycle",
    });
    expect(decideArcAdopt(adoptFacts({ leadIsBelow: true }))).toMatchObject({ ok: false, status: "cycle" });
    expect(decideArcAdopt(adoptFacts({ underDepth: MAX_LINEAGE_DEPTH, branchHeight: 0 }))).toMatchObject({
      ok: false,
      status: "too_deep",
    });
  });
});
