import { describe, expect, it } from "vitest";
import type { DivisionRow } from "../divisions.js";
import { BELOW, divisionRanksFor, OTHER, OWN } from "./own-divisions.js";

/** The asking arc's own division first, then those below it, then the rest (A-1125-60). */

const row = (key: string, fields: Partial<DivisionRow> = {}): DivisionRow => ({
  key,
  parentKey: null,
  role: null,
  arcTeam: null,
  arcTeamsLed: [],
  state: null,
  ...fields,
});

// main ─ lead (leads arc) ─ ui-mgr (in arc, leads ui) ─ ui-worker (in ui)
//                        └ rt-mgr (in arc, leads rt) ─ deep-mgr (in rt, leads deep)
const ROWS: DivisionRow[] = [
  row("main"),
  row("lead", { parentKey: "main", arcTeamsLed: ["arc"] }),
  row("ui-mgr", { parentKey: "lead", arcTeam: "arc", arcTeamsLed: ["ui"] }),
  row("ui-worker", { parentKey: "ui-mgr", arcTeam: "ui" }),
  row("rt-mgr", { parentKey: "lead", arcTeam: "arc", arcTeamsLed: ["rt"] }),
  row("deep-mgr", { parentKey: "rt-mgr", arcTeam: "rt", arcTeamsLed: ["deep"] }),
];

describe("the asking arc's own divisions", () => {
  it("for the lead: its division first, every division below it next, one the tree does not hold last", () => {
    const rank = divisionRanksFor("lead", ROWS);
    expect(["arc", "ui", "rt", "deep", "elsewhere"].map(rank)).toEqual([OWN, BELOW, BELOW, BELOW, OTHER]);
  });

  it("for a worker: its own division first, and its parent's and siblings' with the rest", () => {
    const rank = divisionRanksFor("ui-worker", ROWS);
    expect(["ui", "arc", "rt", "deep"].map(rank)).toEqual([OWN, OTHER, OTHER, OTHER]);
  });

  it("for a manager: the division it leads and the one it sits in, then what is below them", () => {
    const rank = divisionRanksFor("rt-mgr", ROWS);
    expect(["rt", "arc", "deep", "ui"].map(rank)).toEqual([OWN, OWN, BELOW, BELOW]);
  });

  it("for the main chat, in no division: the arc's top division is its own", () => {
    const rank = divisionRanksFor("main", ROWS);
    expect(["arc", "ui", "deep"].map(rank)).toEqual([OWN, BELOW, BELOW]);
  });

  it("the repo's top decisions/, with no division, is the arc's own", () => {
    expect(divisionRanksFor("ui-worker", ROWS)("")).toBe(OWN);
  });

  it("stops on a cycle in the stored links", () => {
    const cyclic = [
      row("a", { arcTeam: "y", arcTeamsLed: ["x"] }),
      row("b", { parentKey: "a", arcTeam: "x", arcTeamsLed: ["y"] }),
    ];
    const rank = divisionRanksFor("a", cyclic);
    expect(["x", "y", "z"].map(rank)).toEqual([OWN, OWN, OTHER]);
  });

  it("ranks every division alike for a chat the tree does not hold", () => {
    const rank = divisionRanksFor("stranger", ROWS);
    expect(rank("arc")).toBe(OWN);
    expect(rank("ui")).toBe(BELOW);
  });
});
