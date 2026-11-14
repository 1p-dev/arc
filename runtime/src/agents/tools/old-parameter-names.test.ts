import { describe, expect, it } from "vitest";
import { readOldParameterNames } from "./old-parameter-names.js";

/**
 * A parameter sent under its name before a rename is read as the new one
 * (arc divisions, 2026-11-13: `arcTeam` became `arcDivision`, the journal's
 * `team` became `division`), so an agent on an older skill keeps working.
 */

const RENAMED = { arcTeam: "arcDivision" } as const;

describe("reading a parameter's old name", () => {
  it("moves the old name onto the new one", () => {
    expect(readOldParameterNames({ action: "start", arcTeam: "team-a1b2" }, RENAMED)).toEqual({
      action: "start",
      arcDivision: "team-a1b2",
    });
  });

  it("drops the old name when both say the same", () => {
    expect(readOldParameterNames({ arcTeam: "div-a1b2", arcDivision: "div-a1b2" }, RENAMED)).toEqual({
      arcDivision: "div-a1b2",
    });
  });

  it("leaves both as sent when they differ, for the argument check to refuse the old one", () => {
    const sent = { arcTeam: "team-a1b2", arcDivision: "div-a1b2" };
    expect(readOldParameterNames(sent, RENAMED)).toBe(sent);
  });

  it("returns the same arguments when no old name is in them, and anything that is not an object as it is", () => {
    const sent = { action: "start", arcDivision: "div-a1b2" };
    expect(readOldParameterNames(sent, RENAMED)).toBe(sent);
    expect(readOldParameterNames("text", RENAMED)).toBe("text");
    expect(readOldParameterNames(null, RENAMED)).toBeNull();
    expect(readOldParameterNames(["arcTeam"], RENAMED)).toEqual(["arcTeam"]);
  });
});
