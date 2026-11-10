import { describe, expect, it } from "vitest";
import { arcTeamSetOf, decideArcStartTeam, parseArcStart, readArcTeamPlace, type ArcTeamFields } from "./arc-team.js";

/**
 * Arc's teams: a team id is a slug the founding manager makes, named once on
 * `teammate` start; a session's place among the teams is read off its own row
 * and the rows above it (Frank, 2026-11-10).
 */

const MAIN = "agent:main:main";
const LEAD = "agent:main:subagent:lead";
const UI = "agent:main:subagent:ui";
const API = "agent:main:subagent:api";
const WORKER = "agent:main:subagent:api-w1";

/** main leads team-arc; its lead manages it and founded team-ui; the UI manager founded team-ui-api. */
const ROWS: Record<string, ArcTeamFields> = {
  [MAIN]: { arcTeamsLed: ["team-arc"] },
  [LEAD]: { spawnedBy: MAIN, label: "arc1-lead", arcTeam: "team-arc", arcRole: "manager", arcTeamsLed: ["team-ui"] },
  [UI]: { spawnedBy: LEAD, label: "arc1-ui", arcTeam: "team-ui", arcRole: "manager", arcTeamsLed: ["team-ui-api"] },
  [API]: { spawnedBy: UI, label: "arc1-api", arcTeam: "team-ui-api", arcRole: "manager" },
  [WORKER]: { spawnedBy: API, label: "arc1-api-w1", arcTeam: "team-ui-api", arcRole: "worker" },
};
const read = (key: string) => ROWS[key];

describe("the team and role a new session takes", () => {
  it("a session started with a team and role carries them", () => {
    expect(decideArcStartTeam({ team: "team-ui", role: "manager", managerTeam: "team-arc" })).toEqual({
      team: "team-ui",
      role: "manager",
    });
  });

  it("a session started without a team inherits its starter's, as a worker", () => {
    expect(decideArcStartTeam({ managerTeam: "team-ui" })).toEqual({ team: "team-ui", role: "worker" });
    expect(decideArcStartTeam({})).toEqual({ role: "worker" });
  });

  it("a replacement keeps its position's team and role, unless the start names its own", () => {
    const position = { arcTeam: "team-ui-api", arcRole: "manager" as const };
    expect(decideArcStartTeam({ position, managerTeam: "team-ui" })).toEqual({ team: "team-ui-api", role: "manager" });
    expect(decideArcStartTeam({ position, role: "worker" })).toEqual({ team: "team-ui-api", role: "worker" });
  });
});

describe("teammate's team and role parameters", () => {
  it("take any short slug and the two roles, on start", () => {
    expect(parseArcStart("start", { team: " team-a1b2 ", role: "manager" })).toEqual({
      ok: true,
      value: { team: "team-a1b2", role: "manager" },
    });
    expect(parseArcStart("start", {})).toEqual({ ok: true, value: {} });
  });

  it.each([
    ["an empty team", { team: "" }],
    ["a team with a space", { team: "team a" }],
    ["a path for a team", { team: "../team" }],
    ["a team past 64 characters", { team: "t".repeat(65) }],
    ["a role that is neither", { role: "specialist" }],
  ])("refuse %s", (_case, args) => {
    expect(parseArcStart("start", args)).toMatchObject({ ok: false });
  });

  it("are refused on any action but start, which is the only one that creates a session", () => {
    expect(parseArcStart("send", { team: "team-ui" })).toMatchObject({
      ok: false,
      message: expect.stringContaining("send"),
    });
    expect(parseArcStart("send", {})).toEqual({ ok: true, value: {} });
  });
});

describe("a session's place among the teams", () => {
  it("is its own team and role, the team its team sits in, and the teams it leads", () => {
    expect(readArcTeamPlace(UI, read)).toEqual({
      sessionKey: UI,
      label: "arc1-ui",
      role: "manager",
      team: "team-ui",
      teamsLed: ["team-ui-api"],
      teamsAbove: ["team-arc"],
      parentTeam: "team-arc",
    });
  });

  it("a worker's parent team is the team above its own team, not its own manager's", () => {
    expect(readArcTeamPlace(WORKER, read)).toMatchObject({ team: "team-ui-api", parentTeam: "team-ui" });
  });

  it("is null for a session the store does not hold", () => {
    expect(readArcTeamPlace("agent:main:subagent:gone", read)).toBeNull();
  });

  it("stops at a cycle in the stored links rather than looping", () => {
    const [a, b] = ["agent:main:subagent:a", "agent:main:subagent:b"];
    const looped: Record<string, ArcTeamFields> = {
      [a]: { spawnedBy: b, arcTeam: "t-a" },
      [b]: { spawnedBy: a, arcTeam: "t-b" },
    };
    expect(readArcTeamPlace(a, (key) => looped[key])?.teamsAbove).toEqual(["t-b"]);
  });
});

describe("the set of team ids an entry belongs to", () => {
  it("is the writer's team, every team it leads and the team of every session above it", () => {
    const setOf = (key: string) => {
      const place = readArcTeamPlace(key, read);
      return place ? arcTeamSetOf(place) : null;
    };
    expect(setOf(WORKER)).toEqual(["team-ui-api", "team-ui", "team-arc"]);
    expect(setOf(UI)).toEqual(["team-ui", "team-ui-api", "team-arc"]);
    expect(setOf(MAIN)).toEqual(["team-arc"]);
  });
});
