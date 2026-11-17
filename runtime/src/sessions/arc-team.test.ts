import { describe, expect, it } from "vitest";
import {
  arcTeamSetOf,
  decideArcStartTeam,
  divisionIdTakenRefusal,
  parseArcStart,
  readArcTeamPlace,
  type ArcTeamFields,
} from "./arc-team.js";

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
 * The main chat leads nothing: it founded team-arc by starting arc1-lead, which
 * leads it. Each manager leads the division it was started for and is a member
 * of it (`arcTeam` equal to `arcTeamsLed`): arc1-lead team-arc, its manager
 * arc1-ui team-ui, and arc1-ui's manager arc1-api team-ui-api, whose worker is
 * arc1-api-w1. The shape a start gives (Frank, 2026-11-17: every division has a
 * manager, but not every manager has a division).
 */
const ROWS: Record<string, ArcTeamFields> = {
  [MAIN]: {},
  [LEAD]: { spawnedBy: MAIN, label: "arc1-lead", arcTeam: "team-arc", role: "manager", arcTeamsLed: ["team-arc"] },
  [UI]: { spawnedBy: LEAD, label: "arc1-ui", arcTeam: "team-ui", role: "manager", arcTeamsLed: ["team-ui"] },
  [API]: { spawnedBy: UI, label: "arc1-api", arcTeam: "team-ui-api", role: "manager", arcTeamsLed: ["team-ui-api"] },
  [WORKER]: { spawnedBy: API, label: "arc1-api-w1", arcTeam: "team-ui-api", role: "worker" },
};
const read = (key: string) => ROWS[key];

const placed = (value: object, founds = false) => ({ ok: true, value: { ...value, founds } });

describe("the team and role a new session takes", () => {
  it("a session started with a team and role carries them", () => {
    expect(decideArcStartTeam({ team: "team-ui", role: "manager", manager: ROWS[UI] })).toEqual(
      placed({ team: "team-ui", role: "manager" }),
    );
  });

  it("a session a manager starts without a team joins the team that manager leads, as a worker", () => {
    expect(decideArcStartTeam({ manager: ROWS[UI] })).toEqual(placed({ team: "team-ui", role: "worker" }));
    // The main chat leads no division: what it starts without one is in none.
    expect(decideArcStartTeam({ manager: ROWS[MAIN] })).toEqual(placed({}));
  });

  it("a helper a worker starts joins the worker's own team, since a worker leads none", () => {
    expect(decideArcStartTeam({ manager: ROWS[WORKER] })).toEqual(placed({ team: "team-ui-api", role: "worker" }));
  });

  // The protocol (Frank, 2026-11-17, after test 5): the manager of a division
  // is the session started to lead it, not the session above that founded it.
  it("a start naming a new id founds a division that the new session leads, as its manager", () => {
    const fresh = { arcTeam: "team-ui", role: "manager" as const };
    expect(decideArcStartTeam({ manager: fresh })).toEqual(placed({ team: "team-ui", role: "worker" }));
    expect(decideArcStartTeam({ manager: fresh, team: "team-forms" })).toEqual(
      placed({ team: "team-forms", role: "manager", teamsLed: ["team-forms"] }, true),
    );
    // The operator's chat, founding the top division by starting its manager.
    expect(decideArcStartTeam({ manager: {}, team: "team-arc", role: "manager" })).toEqual(
      placed({ team: "team-arc", role: "manager", teamsLed: ["team-arc"] }, true),
    );
  });

  it("a session founds any number of divisions, each led by the session started for it", () => {
    // Test 5's split: the top chat started one division's manager, then could start no second.
    expect(decideArcStartTeam({ manager: {}, team: "festival-pack" })).toEqual(
      placed({ team: "festival-pack", role: "manager", teamsLed: ["festival-pack"] }, true),
    );
    expect(decideArcStartTeam({ manager: {}, team: "getting-there" })).toEqual(
      placed({ team: "getting-there", role: "manager", teamsLed: ["getting-there"] }, true),
    );
    // A manager that leads one already founds another below it the same way.
    expect(decideArcStartTeam({ manager: ROWS[UI], team: "team-ui-apl" })).toEqual(
      placed({ team: "team-ui-apl", role: "manager", teamsLed: ["team-ui-apl"] }, true),
    );
    // Its own division, which it leads, is still a start like any other.
    expect(decideArcStartTeam({ manager: ROWS[UI], team: "team-ui" })).toEqual(
      placed({ team: "team-ui", role: "worker" }),
    );
    expect(decideArcStartTeam({ manager: ROWS[API], team: "team-ui-api" })).toEqual(
      placed({ team: "team-ui-api", role: "worker" }),
    );
  });

  // Skills run B (2026-11-17): a division that existed was called "a new division".
  it("refuses to found a division with a session that is not its manager, saying whether the id is one", () => {
    const worker = { manager: ROWS[UI], team: "team-new1", role: "worker" };
    expect(decideArcStartTeam({ ...worker, leadOf: () => null })).toEqual({
      ok: false,
      message: expect.stringMatching(
        /^team-new1 is not a division yet: no session in this arc leads it\. A division is founded by the session that will lead it, with role manager, .*No session was created\.$/,
      ),
    });
    expect(decideArcStartTeam({ ...worker, leadOf: () => "agent:main:subagent:lead-new1" })).toEqual({
      ok: false,
      message: expect.stringMatching(
        /^team-new1 is led by agent:main:subagent:lead-new1, and the session this one goes under is not in it, .*teammate action=move with arcDivision\)\. No session was created\.$/,
      ),
    });
    const unknown = decideArcStartTeam(worker);
    expect(unknown).toMatchObject({ ok: false, message: expect.stringContaining("naming it founds a division") });
    expect(unknown).toMatchObject({ message: expect.not.stringContaining("new division") });
  });

  it("reads every division a manager leads as its own, not only the first", () => {
    const leadsTwo = { role: "manager", arcTeamsLed: ["team-x", "team-y"] };
    expect(decideArcStartTeam({ manager: leadsTwo, team: "team-y", role: "worker" })).toEqual(
      placed({ team: "team-y", role: "worker" }),
    );
  });

  it("gives no role outside an arc, and keeps one a start names there as written", () => {
    expect(decideArcStartTeam({})).toEqual(placed({}));
    expect(decideArcStartTeam({ manager: {} })).toEqual(placed({}));
    expect(decideArcStartTeam({ manager: {}, role: "worker" })).toEqual(placed({ role: "worker" }));
    // Role is core and free text: a role outside an arc gives the sessions it starts none.
    expect(decideArcStartTeam({ manager: { role: "specialist" } })).toEqual(placed({}));
    expect(decideArcStartTeam({ manager: ROWS[LEAD], role: "specialist" })).toEqual(
      placed({ team: "team-arc", role: "specialist" }),
    );
  });

  it("only a manager or the main chat founds a team: a worker naming a new id is refused with who may", () => {
    // The-tree-2 decision: "Only a manager or the main chat founds a team".
    const refused = decideArcStartTeam({ manager: ROWS[WORKER], team: "team-new1" });
    expect(refused).toEqual({
      ok: false,
      message: expect.stringMatching(
        /^Only a manager or the main chat founds a division, and the session this one goes under is a worker in team-ui-api, so team-new1 cannot be founded under it\. Leave arcDivision out to start into team-ui-api, .*No session was created\.$/,
      ),
    });
    // Any role but manager is a worker here, whatever its words.
    expect(
      decideArcStartTeam({ manager: { arcTeam: "team-api", role: "specialist" }, team: "team-new1" }),
    ).toMatchObject({
      ok: false,
    });
    // A manager's role is read whatever its case.
    expect(decideArcStartTeam({ manager: { arcTeam: "team-api", role: " Manager " }, team: "team-new1" })).toEqual(
      placed({ team: "team-new1", role: "manager", teamsLed: ["team-new1"] }, true),
    );
  });

  it("a helper with no row team inside a team is not taken for the main chat when it names a new id", () => {
    const decided = decideArcStartTeam({ manager: {}, team: "team-new1", managerInATeam: () => true });
    expect(decided).toMatchObject({ ok: false, message: expect.stringMatching(/^Only a manager or the main chat/) });
    // The main chat itself: in no team, with no role, before it founds the top team.
    expect(decideArcStartTeam({ manager: {}, team: "team-arc", managerInATeam: () => false })).toEqual(
      placed({ team: "team-arc", role: "manager", teamsLed: ["team-arc"] }, true),
    );
  });

  it("only a manager or the main chat adds a manager: a worker naming the manager's role is refused", () => {
    // Review of the unified role: a worker that could start a manager would found teams through it.
    expect(decideArcStartTeam({ manager: ROWS[WORKER], role: "manager" })).toEqual({
      ok: false,
      message: expect.stringMatching(
        /^Only a manager or the main chat adds a manager, and the session this one goes under is a worker in team-ui-api, so it cannot add a manager\. Leave role out, .*No session was created\.$/,
      ),
    });
    expect(decideArcStartTeam({ manager: ROWS[UI], role: "manager" })).toEqual(
      placed({ team: "team-ui", role: "manager" }),
    );
    // The main chat leads no division, so a manager it starts without one is placed in none.
    expect(decideArcStartTeam({ manager: ROWS[MAIN], role: "manager" })).toEqual(placed({ role: "manager" }));
    // Outside an arc "manager" is only a word: nothing is founded and nothing is refused.
    expect(decideArcStartTeam({ manager: { spawnedBy: MAIN }, role: "manager" })).toEqual(placed({ role: "manager" }));
  });

  it("a chat another session started is not the main chat, even with no team and no role", () => {
    expect(decideArcStartTeam({ manager: { spawnedBy: MAIN }, team: "team-new1" })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^Only a manager or the main chat founds a division/),
    });
    expect(decideArcStartTeam({ manager: { parentSessionKey: MAIN }, team: "team-new1" })).toMatchObject({ ok: false });
  });

  it("asks the rows above only when the start founds a team", () => {
    let asked = 0;
    const managerInATeam = () => {
      asked += 1;
      return true;
    };
    decideArcStartTeam({ manager: ROWS[UI], managerInATeam });
    decideArcStartTeam({ manager: ROWS[UI], team: "team-ui", managerInATeam });
    expect(asked).toBe(0);
  });

  it("a replacement keeps its position's team, role and the team it led, unless the start names its own", () => {
    const position = { arcTeam: "team-ui-api", role: "manager" as const, arcTeamsLed: ["team-ui-api"] };
    expect(decideArcStartTeam({ position, manager: ROWS[UI] })).toEqual(
      placed({ team: "team-ui-api", role: "manager", teamsLed: ["team-ui-api"] }),
    );
    expect(decideArcStartTeam({ position, role: "worker", manager: ROWS[UI] })).toEqual(
      placed({ team: "team-ui-api", role: "worker", teamsLed: ["team-ui-api"] }),
    );
  });

  // Review of the founding fix: a replaced manager's division was taken for a
  // new one under the replacement's manager, and refused as led by the holder.
  it("a replacement of a division's manager takes its division over, under any manager, founding nothing", () => {
    const position = { arcTeam: "team-e", role: "manager" as const, arcTeamsLed: ["team-e"] };
    expect(decideArcStartTeam({ position, manager: ROWS[UI] })).toEqual(
      placed({ team: "team-e", role: "manager", teamsLed: ["team-e"] }),
    );
    expect(decideArcStartTeam({ position, manager: {} })).toEqual(
      placed({ team: "team-e", role: "manager", teamsLed: ["team-e"] }),
    );
  });

  it("a replacement whose position had no team takes the rule through the position's manager", () => {
    expect(decideArcStartTeam({ position: {}, manager: ROWS[UI] })).toEqual(
      placed({ team: "team-ui", role: "worker" }),
    );
  });
});

describe("teammate's arcDivision and role parameters", () => {
  it("take any short slug, and a role as free text", () => {
    expect(parseArcStart({ arcDivision: " div-a1b2 ", role: "manager" })).toEqual({
      ok: true,
      value: { team: "div-a1b2", role: "manager" },
    });
    expect(parseArcStart({ role: " specialist " })).toEqual({ ok: true, value: { role: "specialist" } });
    expect(parseArcStart({})).toEqual({ ok: true, value: {} });
  });

  it("read no division from team, which is core Teams'", () => {
    expect(parseArcStart({ team: "team-a1b2" })).toEqual({ ok: true, value: {} });
  });

  it("still read arcTeam, the old name, so an arc built before divisions keeps starting into its team- ids", () => {
    expect(parseArcStart({ arcTeam: " team-a1b2 " })).toEqual({ ok: true, value: { team: "team-a1b2" } });
    expect(parseArcStart({ arcDivision: "team-a1b2", arcTeam: "team-a1b2" })).toEqual({
      ok: true,
      value: { team: "team-a1b2" },
    });
  });

  it("refuse arcDivision and arcTeam naming different divisions", () => {
    expect(parseArcStart({ arcDivision: "div-a1b2", arcTeam: "team-a1b2" })).toMatchObject({
      ok: false,
      message: expect.stringContaining("arcTeam is the old name of arcDivision"),
    });
  });

  it.each([
    ["an empty arcDivision", { arcDivision: "" }],
    ["an empty arcTeam", { arcTeam: "" }],
    ["an arcTeam with a space", { arcTeam: "team a" }],
    ["a path for an arcTeam", { arcTeam: "../team" }],
    ["an arcTeam past 64 characters", { arcTeam: "t".repeat(65) }],
    ["an empty role", { role: " " }],
    ["a role past 64 characters", { role: "r".repeat(65) }],
    ["a role that is not text", { role: 3 }],
  ])("refuse %s", (_case, args) => {
    expect(parseArcStart(args)).toMatchObject({ ok: false });
  });

  it("refuse a malformed id naming the field given, with an example in the form a meaningful prefix and twelve hex characters", () => {
    for (const field of ["arcDivision", "arcTeam"]) {
      const refused = parseArcStart({ [field]: "div a" });
      const message = refused.ok ? "" : refused.message;
      expect(message.startsWith(`${field} must be`)).toBe(true);
      const example = /"([^"]+)"/.exec(message)?.[1] ?? "";
      expect(example).toMatch(/^[a-z]+-[0-9a-f]{12}$/);
      // The example is an id the start takes, so the message never teaches one it would refuse.
      expect(parseArcStart({ [field]: example })).toEqual({ ok: true, value: { team: example } });
    }
  });
});

/**
 * A division is founded with a meaningful prefix and twelve hex characters, so
 * that two repos of divisions can be put together without a clash (Frank,
 * 2026-11-17). The runtime treats the id as opaque, so the new form needs no
 * code of its own; these pin that, and that an arc already running keeps its
 * `div-` and `team-` ids with no migration.
 */
describe("a division id of a meaningful prefix and twelve hex characters", () => {
  const FRESH = "leaflet-3f9a1c2e77b0";
  const OLD = ["div-a1b2", "team-a1b2"];

  it.each([FRESH, ...OLD])("%s is accepted as arcDivision and as arcTeam", (id) => {
    expect(parseArcStart({ arcDivision: id, role: "manager" })).toEqual({
      ok: true,
      value: { team: id, role: "manager" },
    });
    expect(parseArcStart({ arcTeam: ` ${id} ` })).toEqual({ ok: true, value: { team: id } });
  });

  it("the main chat founds a division under it, and a start into it joins it as any id does", () => {
    expect(decideArcStartTeam({ manager: {}, team: FRESH, role: "manager" })).toEqual(
      placed({ team: FRESH, role: "manager", teamsLed: [FRESH] }, true),
    );
    expect(decideArcStartTeam({ manager: { arcTeam: FRESH, role: "manager" } })).toEqual(
      placed({ team: FRESH, role: "worker" }),
    );
    // A manager that leads it puts an unnamed start there, and a second id founds one below it.
    const lead = { arcTeam: FRESH, role: "manager" as const, arcTeamsLed: [FRESH] };
    expect(decideArcStartTeam({ manager: lead })).toEqual(placed({ team: FRESH, role: "worker" }));
    expect(decideArcStartTeam({ manager: lead, team: "leaflet-000000000000" })).toEqual(
      placed({ team: "leaflet-000000000000", role: "manager", teamsLed: ["leaflet-000000000000"] }, true),
    );
  });

  it("a division of the new form sits inside one of the old form, and the set of ids reads through both", () => {
    const rows: Record<string, ArcTeamFields> = {
      [MAIN]: {},
      [LEAD]: { spawnedBy: MAIN, arcTeam: "div-a1b2", role: "manager", arcTeamsLed: ["div-a1b2"] },
      [UI]: { spawnedBy: LEAD, arcTeam: FRESH, role: "manager", arcTeamsLed: [FRESH] },
      [WORKER]: { spawnedBy: UI, arcTeam: FRESH, role: "worker" },
    };
    const place = readArcTeamPlace(WORKER, (key) => rows[key]);
    expect(place).toMatchObject({ team: FRESH, teamsAbove: [FRESH, "div-a1b2"], parentTeam: "div-a1b2" });
    expect(place && arcTeamSetOf(place)).toEqual([FRESH, "div-a1b2"]);
  });
});

describe("a session's place among the teams", () => {
  it("is its own team and role, the team its team sits in, and the teams it leads", () => {
    expect(readArcTeamPlace(UI, read)).toEqual({
      sessionKey: UI,
      label: "arc1-ui",
      role: "manager",
      team: "team-ui",
      teamsLed: ["team-ui"],
      teamsAbove: ["team-arc"],
      parentTeam: "team-arc",
    });
  });

  it("a worker's parent team is the team above its own team, which its own manager also belongs to", () => {
    expect(readArcTeamPlace(WORKER, read)).toMatchObject({ team: "team-ui-api", parentTeam: "team-ui" });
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
      team: "team-ui",
      parentTeam: "team-arc",
    });
    // Under a worker, which leads none, it is in the worker's own team.
    const underWorker: Record<string, ArcTeamFields> = { ...ROWS, [helper]: { spawnedBy: WORKER } };
    expect(readArcTeamPlace(helper, (key) => underWorker[key])?.team).toBe("team-ui-api");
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
    expect(place?.team).toBe("team-ui");
    expect(place ? arcTeamSetOf(place) : null).toEqual(["team-ui", "team-arc"]);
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
    expect(setOf(UI)).toEqual(["team-ui", "team-arc"]);
    // The main chat is in no division and leads none.
    expect(setOf(MAIN)).toEqual([]);
  });
});

/**
 * A division may have several managers (Frank, 2026-11-17: "the parent division
 * was the main manager"). The manager above a division adds one with a start
 * that names the division and the manager role: a co-manager is in the division
 * as a manager and leads nothing, and the division's id stays its first
 * manager's. Any other session naming an id the tree already has is founding it,
 * which the caller refuses as taken.
 */
describe("a manager added to a division that has one", () => {
  // UI leads team-ui and reports to LEAD, which is above it; API sits below UI.
  const leadOf = (team: string) => (team === "team-ui" ? UI : null);
  const reachesUi = (lead: string) => lead === UI;
  const coManager = placed({ team: "team-ui", role: "manager" });

  it("is a manager that leads nothing when the session above the division's lead starts it", () => {
    expect(
      decideArcStartTeam({ manager: ROWS[LEAD], team: "team-ui", role: "manager", leadOf, reaches: reachesUi }),
    ).toEqual(coManager);
    // The role is named: a start with none is a founding's default, and an agent that meant a worker
    // is not handed a second manager. It is a founding, which the caller refuses as a taken id.
    expect(decideArcStartTeam({ manager: ROWS[LEAD], team: "team-ui", leadOf, reaches: reachesUi })).toEqual(
      placed({ team: "team-ui", role: "manager", teamsLed: ["team-ui"] }, true),
    );
    // The main chat is above every division.
    expect(
      decideArcStartTeam({ manager: ROWS[MAIN], team: "team-ui", role: "manager", leadOf, reaches: reachesUi }),
    ).toEqual(coManager);
  });

  it("founds nothing: the result has no teamsLed, so the division's id stays its first manager's", () => {
    const decided = decideArcStartTeam({
      manager: ROWS[LEAD],
      team: "team-ui",
      role: "manager",
      leadOf,
      reaches: reachesUi,
    });
    expect(decided.ok && decided.value).toEqual({ team: "team-ui", role: "manager", founds: false });
  });

  it("is a founding, and so refused as a taken id by the caller, from a session that does not reach the lead", () => {
    // A manager beside the lead, or below it, has no reach over the division.
    const sibling = decideArcStartTeam({
      manager: ROWS[API],
      team: "team-ui",
      role: "manager",
      leadOf,
      reaches: () => false,
    });
    expect(sibling).toEqual(placed({ team: "team-ui", role: "manager", teamsLed: ["team-ui"] }, true));
    // Left out, no start adds a manager.
    expect(decideArcStartTeam({ manager: ROWS[LEAD], team: "team-ui", role: "manager", leadOf })).toEqual(
      placed({ team: "team-ui", role: "manager", teamsLed: ["team-ui"] }, true),
    );
    // A division no session leads is a new id: founded, whoever starts it.
    expect(decideArcStartTeam({ manager: ROWS[LEAD], team: "team-new1", leadOf, reaches: reachesUi })).toEqual(
      placed({ team: "team-new1", role: "manager", teamsLed: ["team-new1"] }, true),
    );
  });

  it("is never a worker: a worker named into the division from above is still refused, saying to move it", () => {
    const refused = decideArcStartTeam({
      manager: ROWS[LEAD],
      team: "team-ui",
      role: "worker",
      leadOf,
      reaches: reachesUi,
    });
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringContaining(`team-ui is led by ${UI}, and the session this one goes under is not in it`),
    });
  });

  it("is added only by a manager or the main chat: a worker above nothing is refused like any manager start", () => {
    expect(
      decideArcStartTeam({ manager: ROWS[WORKER], team: "team-ui", role: "manager", leadOf, reaches: () => true }),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/^Only a manager or the main chat adds a manager/) });
  });

  it("still lets a manager in the division add one under itself, as before", () => {
    expect(decideArcStartTeam({ manager: ROWS[UI], role: "manager" })).toEqual(coManager);
    expect(
      decideArcStartTeam({ manager: ROWS[UI], team: "team-ui", role: "manager", leadOf, reaches: () => false }),
    ).toEqual(coManager);
  });

  it("a replacement of a co-manager takes its place back, with no leading and no founding", () => {
    const position = { arcTeam: "team-ui", role: "manager" as const };
    expect(decideArcStartTeam({ position, manager: ROWS[LEAD], leadOf, reaches: reachesUi })).toEqual(coManager);
  });
});

describe("the refusal of an id the tree already has", () => {
  const text = divisionIdTakenRefusal("team-ui", UI);

  it("names the two ways forward and never advises minting another id to a caller who meant to add a manager", () => {
    expect(text).toContain("team-ui is already a division in this tree, led by " + UI);
    expect(text).toContain(
      `To add a manager to team-ui, start or move a session into it with role manager, from a manager above ${UI}`,
    );
    expect(text).toContain("To found a new division instead, use an id that no division here has.");
    expect(text).not.toMatch(/Mint another id/i);
  });
});
