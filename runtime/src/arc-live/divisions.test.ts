import { describe, expect, it } from "vitest";
import {
  divisionDisplayName,
  humaniseDivisionId,
  placeRows,
  summariseDivisions,
  type DivisionRow,
} from "./divisions.js";

/**
 * A live arc's divisions, read from the tree's rows: each session's division
 * the way `readArcTeamPlace` places it, a readable name derived from the id
 * (no stored name exists), the managers and the counts.
 */

describe("humaniseDivisionId", () => {
  it.each([
    ["arc-ui-abcdef012345", "Arc UI"],
    ["leaflet-3f9a1c2e77b0", "Leaflet"],
    ["build_qa.9e8d7c6b5a", "Build QA"],
    ["research", "Research"],
    ["facade-team", "Facade Team"],
  ])("%s reads %j", (id, name) => {
    expect(humaniseDivisionId(id)).toBe(name);
  });

  it("gives the id back when nothing readable is left", () => {
    expect(humaniseDivisionId("0f868447db37")).toBe("0f868447db37");
  });

  it("prefers a stored display name over the id-derived name", () => {
    const stored = new Map([["example-division-0a1b2c3d4e5f", "Platform"]]);
    expect(divisionDisplayName("example-division-0a1b2c3d4e5f", stored)).toBe("Platform");
    expect(divisionDisplayName("arc-ui-abcdef012345", stored)).toBe("Arc UI");
    expect(
      divisionDisplayName("example-division-0a1b2c3d4e5f", new Map([["example-division-0a1b2c3d4e5f", "   "]])),
    ).toBe("Example Division");
  });
});

const row = (key: string, parentKey: string | null, fields: Partial<DivisionRow> = {}): DivisionRow => ({
  key,
  parentKey,
  role: null,
  arcTeam: null,
  arcTeamsLed: [],
  state: null,
  ...fields,
});

// main founds arc-ui, led by mgr; mgr has a co-manager, a specialist,
// a worker, and an unplaced helper below the worker.
const ROWS = [
  row("main", null),
  row("mgr", "main", { role: "manager", arcTeam: "arc-ui-1a2b3c4d5e6f", arcTeamsLed: ["arc-ui-1a2b3c4d5e6f"] }),
  row("co", "main", { role: "manager", arcTeam: "arc-ui-1a2b3c4d5e6f", state: "running" }),
  row("rk", "mgr", { role: "specialist", arcTeam: "arc-ui-1a2b3c4d5e6f" }),
  row("w1", "mgr", { role: "worker", arcTeam: "arc-ui-1a2b3c4d5e6f", state: "running" }),
  row("helper", "w1"),
  row("helper2", "helper"),
  row("plain", "main"),
];

describe("placeRows", () => {
  it("places each session in its own division, else in the one its nearest placed session above is in or leads", () => {
    const placed = placeRows(ROWS);
    expect(Object.fromEntries(placed)).toEqual({
      main: null,
      mgr: "arc-ui-1a2b3c4d5e6f",
      co: "arc-ui-1a2b3c4d5e6f",
      rk: "arc-ui-1a2b3c4d5e6f",
      w1: "arc-ui-1a2b3c4d5e6f",
      helper: "arc-ui-1a2b3c4d5e6f",
      helper2: "arc-ui-1a2b3c4d5e6f",
      plain: null,
    });
  });

  it("puts a helper of a lead in the division it leads, not the lead's own", () => {
    const placed = placeRows([
      row("mgr", null, { role: "manager", arcTeam: "outer-aaaaaa1", arcTeamsLed: ["inner-bbbbbb2"] }),
      row("helper", "mgr"),
    ]);
    expect(placed.get("helper")).toBe("inner-bbbbbb2");
  });
});

describe("summariseDivisions", () => {
  it("names the lead, the co-managers and the counts", () => {
    const [ui, ...others] = summariseDivisions(ROWS, placeRows(ROWS));
    expect(others).toEqual([]);
    expect(ui).toEqual({
      id: "arc-ui-1a2b3c4d5e6f",
      name: "Arc UI",
      leadKey: "mgr",
      managerKeys: ["mgr", "co"],
      counts: { sessions: 6, managers: 2, workers: 4, running: 2 },
    });
  });

  it("lists a division a session leads before anyone is placed in it", () => {
    const rows = [row("main", null, { arcTeamsLed: ["empty-c0ffee12"] })];
    expect(summariseDivisions(rows, placeRows(rows))).toEqual([
      {
        id: "empty-c0ffee12",
        name: "Empty",
        leadKey: "main",
        managerKeys: ["main"],
        counts: { sessions: 0, managers: 0, workers: 0, running: 0 },
      },
    ]);
  });

  it("uses stored division display names in summaries while keeping division ids intact", () => {
    const stored = new Map([["arc-ui-1a2b3c4d5e6f", "Platform"]]);
    const [ui] = summariseDivisions(ROWS, placeRows(ROWS), stored);
    expect(ui).toMatchObject({ id: "arc-ui-1a2b3c4d5e6f", name: "Platform" });
  });
});
