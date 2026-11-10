import { describe, expect, it } from "vitest";
import { arcTeamSetOf, decideArcStartTeam, parseArcStart, readArcTeamPlace, type ArcTeamFields } from "./arc-team.js";

/**
 * Arc's teams: a team is the sessions a manager adds below it, led by that
 * manager, which mints the id and starts each member into it; a new manager
 * is a member of its starter's team and leads one of its own (Frank,
 * 2026-11-10: "a manager creates the team it leads"). A session's place among
 * the teams is read off its own row and the rows above it.
 */

const MAIN = "agent:main:main";
const LEAD = "agent:main:subagent:lead";
const UI = "agent:main:subagent:ui";
const API = "agent:main:subagent:api";
const WORKER = "agent:main:subagent:api-w1";

/**
 * The main chat leads team-arc; its member arc1-lead leads team-ui; its member
 * arc1-ui leads team-ui-api; its member arc1-api leads team-api, whose worker
 * is arc1-api-w1. Every manager is a member of one team and leads another.
 */
const ROWS: Record<string, ArcTeamFields> = {
  [MAIN]: { arcTeamsLed: ["team-arc"] },
  [LEAD]: { spawnedBy: MAIN, label: "arc1-lead", arcTeam: "team-arc", arcRole: "manager", arcTeamsLed: ["team-ui"] },
  [UI]: { spawnedBy: LEAD, label: "arc1-ui", arcTeam: "team-ui", arcRole: "manager", arcTeamsLed: ["team-ui-api"] },
  [API]: { spawnedBy: UI, label: "arc1-api", arcTeam: "team-ui-api", arcRole: "manager", arcTeamsLed: ["team-api"] },
  [WORKER]: { spawnedBy: API, label: "arc1-api-w1", arcTeam: "team-api", arcRole: "worker" },
};
const read = (key: string) => ROWS[key];

const placed = (value: object, founds = false) => ({ ok: true, value: { ...value, founds } });

describe("the team and role a new session takes", () => {
  it("a session started with a team and role carries them", () => {
    expect(decideArcStartTeam({ team: "team-ui", role: "manager", manager: ROWS[LEAD] })).toEqual(
      placed({ team: "team-ui", role: "manager" }),
    );
  });

  it("a session a manager starts without a team joins the team that manager leads, as a worker", () => {
    expect(decideArcStartTeam({ manager: ROWS[UI] })).toEqual(placed({ team: "team-ui-api", role: "worker" }));
    // The main chat only leads.
    expect(decideArcStartTeam({ manager: ROWS[MAIN] })).toEqual(placed({ team: "team-arc", role: "worker" }));
  });

  it("a helper a worker starts joins the worker's own team, since a worker leads none", () => {
    expect(decideArcStartTeam({ manager: ROWS[WORKER] })).toEqual(placed({ team: "team-api", role: "worker" }));
  });

  it("a manager that leads no team yet puts an unnamed start in its own team, and its first named one founds its team", () => {
    const fresh = { arcTeam: "team-ui", arcRole: "manager" as const };
    expect(decideArcStartTeam({ manager: fresh })).toEqual(placed({ team: "team-ui", role: "worker" }));
    expect(decideArcStartTeam({ manager: fresh, team: "team-forms" })).toEqual(
      placed({ team: "team-forms", role: "worker" }, true),
    );
    // The operator's chat, before it founds the top team.
    expect(decideArcStartTeam({ manager: {}, team: "team-arc", role: "manager" })).toEqual(
      placed({ team: "team-arc", role: "manager" }, true),
    );
  });

  it("a session leads one team: a start naming a second is refused with the id it leads", () => {
    // Review of arc teams, M1: one mis-copied id founded a second team for good.
    expect(decideArcStartTeam({ manager: ROWS[UI], team: "team-ui-apl" })).toEqual({
      ok: false,
      message: expect.stringMatching(
        /^The session this one goes under leads team-ui-api, .*Leave team out to join team-ui-api, or name team-ui-api, or its own team team-ui\. No session was created\.$/,
      ),
    });
    // Its own team, or the one it leads, is still a start like any other.
    expect(decideArcStartTeam({ manager: ROWS[UI], team: "team-ui" })).toEqual(
      placed({ team: "team-ui", role: "worker" }),
    );
    expect(decideArcStartTeam({ manager: ROWS[UI], team: "team-ui-api" })).toEqual(
      placed({ team: "team-ui-api", role: "worker" }),
    );
  });

  it("stores no role outside an arc: a helper of a chat with no team and no role is just a helper", () => {
    expect(decideArcStartTeam({})).toEqual(placed({}));
    expect(decideArcStartTeam({ manager: {} })).toEqual(placed({}));
    expect(decideArcStartTeam({ manager: {}, role: "worker" })).toEqual(placed({ role: "worker" }));
  });

  it("a replacement keeps its position's team, role and the team it led, unless the start names its own", () => {
    const position = { arcTeam: "team-ui-api", arcRole: "manager" as const, arcTeamsLed: ["team-api"] };
    expect(decideArcStartTeam({ position, manager: ROWS[UI] })).toEqual(
      placed({ team: "team-ui-api", role: "manager", teamsLed: ["team-api"] }),
    );
    expect(decideArcStartTeam({ position, role: "worker", manager: ROWS[UI] })).toEqual(
      placed({ team: "team-ui-api", role: "worker", teamsLed: ["team-api"] }),
    );
  });

  it("a replacement whose position had no team takes the rule through the position's manager", () => {
    expect(decideArcStartTeam({ position: {}, manager: ROWS[UI] })).toEqual(
      placed({ team: "team-ui-api", role: "worker" }),
    );
  });
});

describe("teammate's team and role parameters", () => {
  it("take any short slug and the two roles", () => {
    expect(parseArcStart({ team: " team-a1b2 ", role: "manager" })).toEqual({
      ok: true,
      value: { team: "team-a1b2", role: "manager" },
    });
    expect(parseArcStart({})).toEqual({ ok: true, value: {} });
  });

  it.each([
    ["an empty team", { team: "" }],
    ["a team with a space", { team: "team a" }],
    ["a path for a team", { team: "../team" }],
    ["a team past 64 characters", { team: "t".repeat(65) }],
    ["a role that is neither", { role: "specialist" }],
  ])("refuse %s", (_case, args) => {
    expect(parseArcStart(args)).toMatchObject({ ok: false });
  });

  it("refuse a malformed team with an example in the contract's form: team- and four hex characters", () => {
    const refused = parseArcStart({ team: "team a" });
    const example = refused.ok ? undefined : /"([^"]+)"/.exec(refused.message)?.[1];
    expect(example).toMatch(/^team-[0-9a-f]{4}$/);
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
    expect(readArcTeamPlace(WORKER, read)).toMatchObject({ team: "team-api", parentTeam: "team-ui-api" });
  });

  it("is null for a session the store does not hold", () => {
    expect(readArcTeamPlace("agent:main:subagent:gone", read)).toBeNull();
  });

  it("a session no teammate start placed (a sessions_spawn helper, a harness) is in the team its lead leads", () => {
    // Review of arc teams, S1: such a helper was stamped with its lead's own
    // team, the lead's manager's, so a read of the team the lead leads missed it.
    const helper = "agent:main:subagent:helper";
    const withHelper: Record<string, ArcTeamFields> = { ...ROWS, [helper]: { spawnedBy: UI } };
    expect(readArcTeamPlace(helper, (key) => withHelper[key])).toMatchObject({
      team: "team-ui-api",
      parentTeam: "team-ui",
    });
    // Under a worker, which leads none, it is in the worker's own team.
    const underWorker: Record<string, ArcTeamFields> = { ...ROWS, [helper]: { spawnedBy: WORKER } };
    expect(readArcTeamPlace(helper, (key) => underWorker[key])?.team).toBe("team-api");
    // Under a chat in no team, it is in none.
    expect(readArcTeamPlace(helper, (key) => ({ [helper]: { spawnedBy: "agent:main:x" } })[key])?.team).toBeUndefined();
  });

  it("a helper's own helper, two levels below the lead, is still in the team the lead leads", () => {
    // Re-check of arc teams, N2: only the parent row was read, so a second
    // unplaced level lost the team, and a read of team-ui-api missed its entries.
    const [first, second] = ["agent:main:subagent:helper", "agent:main:subagent:helper-2"];
    const chain: Record<string, ArcTeamFields> = {
      ...ROWS,
      [first]: { spawnedBy: UI },
      [second]: { spawnedBy: first },
    };
    const place = readArcTeamPlace(second, (key) => chain[key]);
    expect(place?.team).toBe("team-ui-api");
    expect(place ? arcTeamSetOf(place) : null).toEqual(["team-ui-api", "team-ui", "team-arc"]);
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
    expect(setOf(WORKER)).toEqual(["team-api", "team-ui-api", "team-ui", "team-arc"]);
    expect(setOf(UI)).toEqual(["team-ui", "team-ui-api", "team-arc"]);
    expect(setOf(MAIN)).toEqual(["team-arc"]);
  });
});
