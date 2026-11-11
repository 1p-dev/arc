import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  deleteProject,
  getProject,
  linkEntity,
  listLinksForProject,
  purgeAbsentProjectEntityLinks,
  setSystemAgentIds,
  unlinkEntity,
} from "../projects/store.js";
import type { TeamAgentFacts } from "./eligibility.js";
import { onTeamsChanged } from "./events.js";
import { registerTeamProjectEntityPresenceCheck } from "./project-links.js";
import { getTeam, listTeams } from "./read.js";
import { TEAM_LIMITS, type Team, type TeamAnswer } from "./types.js";
import { createTeam, deleteTeam, removeTeamMember, setTeamMember, updateTeam, type TeamWriteDeps } from "./write.js";

let directory = "";
let announced: string[][] = [];
let stopListening: () => void = () => {};
let ids = 0;

const REGISTERED = ["main", "lead", "scout", "nova", "kiosk", "helpdesk", "engram", "passthrough", "peer-bot"];

function deps(registered = REGISTERED, jailed = ["kiosk"], customerFacing = ["helpdesk"]): TeamWriteDeps {
  const facts: TeamAgentFacts = {
    isRegistered: (agentId) => registered.includes(agentId),
    jailStatus: (agentId) => (jailed.includes(agentId) ? "jailed" : "not_jailed"),
    profile: (agentId) => (customerFacing.includes(agentId) ? "public" : "worker"),
  };
  return {
    now: () => "2026-11-11T12:00:00.000Z",
    agents: () => facts,
    newId: () => `team-${(ids += 1)}`,
  };
}

function team(answer: TeamAnswer): Team {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}: ${answer.message}`);
  }
  return answer.team;
}

function rowCounts() {
  const db = getPlayerOneDb();
  return {
    teams: (db.prepare("SELECT COUNT(*) AS n FROM teams").get() as { n: number }).n,
    members: (db.prepare("SELECT COUNT(*) AS n FROM team_members").get() as { n: number }).n,
    links: (db.prepare("SELECT COUNT(*) AS n FROM project_links WHERE entity_type = 'team'").get() as { n: number }).n,
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-teams-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  registerTeamProjectEntityPresenceCheck();
  announced = [];
  ids = 0;
  stopListening = onTeamsChanged((change) => announced.push(change.teamIds));
});

afterEach(() => {
  stopListening();
  clearProjectEntityPresenceChecks();
  setSystemAgentIds([]);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("making a team", () => {
  it("a team named with no project is in the Default Project, and one naming projects is in exactly those", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    const unfiled = team(await createTeam({ name: "  Legal  " }, deps()));
    expect(unfiled).toMatchObject({ id: "team-1", name: "Legal", summary: "", description: "", members: [] });
    expect(unfiled.projectIds).toEqual([DEFAULT_PROJECT_ID]);
    const filed = team(await createTeam({ name: "Sales", projectIds: [beta.id, alpha.id, beta.id] }, deps()));
    expect(filed.projectIds).toEqual([alpha.id, beta.id]);
    expect(getProject(alpha.id)?.counts.team).toBe(1);
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.team).toBe(1);
    expect(announced).toEqual([["team-1"], ["team-2"]]);
  });

  it("a create sent again with the caller's own id makes one team, announces it once, and answers it as it is", async () => {
    const id = "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d";
    const first = team(await createTeam({ id, name: "Legal", members: [{ agentId: "scout" }] }, deps()));
    expect(first.id).toBe(id);
    expect(team(await createTeam({ id, name: "Legal", members: [{ agentId: "scout" }] }, deps()))).toEqual(first);
    // A resend that differs changes nothing either: the id is what makes it the same request.
    expect(team(await createTeam({ id, name: "Other", projectIds: ["no-such-project"] }, deps()))).toEqual(first);
    expect(rowCounts()).toEqual({ teams: 1, members: 1, links: 1 });
    expect(announced).toEqual([[id]]);
  });

  it("a project removed while the team is checked refuses the whole write: no team, no member, no link, no event", async () => {
    const alpha = createProject({ name: "Alpha" });
    const live = deps();
    // The registration is read after the projects were checked and before the team is written.
    const racing: TeamWriteDeps = {
      ...live,
      agents: () => {
        deleteProject(alpha.id);
        return live.agents();
      },
    };
    const answer = await createTeam({ name: "Legal", projectIds: [alpha.id], members: [{ agentId: "scout" }] }, racing);
    expect(answer).toMatchObject({ ok: false, code: "project_not_found", message: expect.stringContaining(alpha.id) });
    expect(rowCounts()).toEqual({ teams: 0, members: 0, links: 0 });
    expect(announced).toEqual([]);
  });

  it("a team, its members and its links are written together: a link that cannot be written leaves none of them", async () => {
    const alpha = createProject({ name: "Alpha" });
    getPlayerOneDb().exec(
      `CREATE TRIGGER refuse_team_links BEFORE INSERT ON project_links WHEN NEW.entity_type = 'team'
       BEGIN SELECT RAISE(ABORT, 'team links are refused'); END`,
    );
    await expect(
      createTeam({ name: "Legal", projectIds: [alpha.id], members: [{ agentId: "scout" }] }, deps()),
    ).rejects.toThrow("team links are refused");
    expect(rowCounts()).toEqual({ teams: 0, members: 0, links: 0 });
    expect(announced).toEqual([]);
  });

  it("a blank project id is refused, never read as no project named", async () => {
    const alpha = createProject({ name: "Alpha" });
    for (const projectIds of [[" "], [""], [alpha.id, "  "]]) {
      expect(await createTeam({ name: "Legal", projectIds }, deps())).toMatchObject({
        ok: false,
        code: "project_not_found",
        message: expect.stringMatching(/blank/),
      });
    }
    expect(rowCounts()).toEqual({ teams: 0, members: 0, links: 0 });
    const made = team(await createTeam({ name: "Legal" }, deps()));
    expect(listTeams({ projectId: "  " })).toMatchObject({ ok: false, code: "project_not_found" });
    expect(getTeam({ id: made.id, projectId: "\t" })).toMatchObject({ ok: false, code: "project_not_found" });
    expect(announced).toEqual([[made.id]]);
  });

  it("naming a project that does not exist is refused and writes nothing", async () => {
    expect(await createTeam({ name: "Legal", projectIds: ["no-such-project"] }, deps())).toMatchObject({
      ok: false,
      code: "project_not_found",
    });
    expect(rowCounts()).toEqual({ teams: 0, members: 0, links: 0 });
    expect(announced).toEqual([]);
  });

  it("takes its members in one call, ordered as given, and a member may report to one listed after it", async () => {
    const made = team(
      await createTeam(
        {
          name: "Legal",
          members: [
            { agentId: "scout", reportsTo: "lead", title: "Legal reviewer" },
            { agentId: "Lead", role: "manager" },
            { agentId: "peer-bot", reportsTo: "lead" },
          ],
        },
        deps(),
      ),
    );
    expect(
      made.members.map(({ agentId, role, reportsTo, position }) => ({ agentId, role, reportsTo, position })),
    ).toEqual([
      { agentId: "scout", role: "worker", reportsTo: "lead", position: 0 },
      { agentId: "lead", role: "manager", reportsTo: null, position: 1 },
      { agentId: "peer-bot", role: "worker", reportsTo: "lead", position: 2 },
    ]);
  });

  it.each([
    ["an over-long name", { name: "n".repeat(TEAM_LIMITS.name + 1) }, "team_text_invalid"],
    ["no name", { name: "   " }, "team_text_invalid"],
    ["an agent that is not registered", { name: "T", members: [{ agentId: "ghost" }] }, "team_agent_not_registered"],
    ["a sandboxed agent", { name: "T", members: [{ agentId: "kiosk" }] }, "team_agent_not_eligible"],
    ["a customer-facing agent", { name: "T", members: [{ agentId: "helpdesk" }] }, "team_agent_not_eligible"],
    ["the memory agent", { name: "T", members: [{ agentId: "engram" }] }, "team_agent_not_eligible"],
    ["one agent twice", { name: "T", members: [{ agentId: "scout" }, { agentId: "SCOUT" }] }, "team_member_duplicate"],
    [
      "a reporting loop",
      {
        name: "T",
        members: [
          { agentId: "scout", reportsTo: "nova" },
          { agentId: "nova", reportsTo: "scout" },
        ],
      },
      "team_reports_to_loop",
    ],
    [
      "too many members",
      { name: "T", members: Array.from({ length: TEAM_LIMITS.members + 1 }, (_, i) => ({ agentId: `m${i}` })) },
      "team_too_many_members",
    ],
  ])("%s is refused with a sentence and writes nothing", async (_label, input, code) => {
    const answer = await createTeam(input, deps([...REGISTERED, ...Array.from({ length: 60 }, (_, i) => `m${i}`)]));
    expect(answer).toMatchObject({ ok: false, code });
    expect(answer.ok ? "" : answer.message.length).toBeGreaterThan(10);
    expect(rowCounts()).toEqual({ teams: 0, members: 0, links: 0 });
    expect(announced).toEqual([]);
  });
});

describe("changing a team", () => {
  it("update changes only the fields given and announces the team; the same values again announce nothing", async () => {
    const made = team(await createTeam({ name: "Legal", summary: "Contracts" }, deps()));
    announced = [];
    const updated = team(await updateTeam({ id: made.id, description: "Reviews every contract." }, deps()));
    expect(updated).toMatchObject({ name: "Legal", summary: "Contracts", description: "Reviews every contract." });
    team(await updateTeam({ id: made.id, description: "Reviews every contract." }, deps()));
    expect(announced).toEqual([[made.id]]);
  });

  it("an unknown team id is refused on every write", async () => {
    for (const answer of [
      await updateTeam({ id: "no-such-team", name: "X" }, deps()),
      await setTeamMember({ teamId: "no-such-team", agentId: "scout" }, deps()),
      await removeTeamMember({ teamId: "no-such-team", agentId: "scout" }, deps()),
      await deleteTeam({ id: "no-such-team" }),
    ]) {
      expect(answer).toMatchObject({ ok: false, code: "team_not_found" });
    }
    expect(announced).toEqual([]);
  });

  it("member.set adds a member or changes the fields given, and refuses a loop it would close", async () => {
    const made = team(await createTeam({ name: "Legal", members: [{ agentId: "lead" }] }, deps()));
    team(await setTeamMember({ teamId: made.id, agentId: "scout", reportsTo: "lead", title: "Reviewer" }, deps()));
    const changed = team(await setTeamMember({ teamId: made.id, agentId: "scout", role: "specialist" }, deps()));
    expect(changed.members[1]).toMatchObject({
      agentId: "scout",
      role: "specialist",
      title: "Reviewer",
      reportsTo: "lead",
    });
    expect(announced).toHaveLength(3);
    announced = [];
    const loop = await setTeamMember({ teamId: made.id, agentId: "lead", reportsTo: "scout" }, deps());
    expect(loop).toMatchObject({ ok: false, code: "team_reports_to_loop" });
    expect(team(getTeam({ id: made.id })).members[0]?.reportsTo).toBeNull();
    expect(await setTeamMember({ teamId: made.id, agentId: "nova", reportsTo: "ghost" }, deps())).toMatchObject({
      code: "team_reports_to_invalid",
    });
    expect(await setTeamMember({ teamId: made.id, agentId: "passthrough" }, deps())).toMatchObject({
      code: "team_agent_not_eligible",
    });
    expect(await setTeamMember({ teamId: made.id, agentId: "ghost" }, deps())).toMatchObject({
      code: "team_agent_not_registered",
    });
    // A refusal is announced to nobody.
    expect(announced).toEqual([]);
  });

  it.each([
    ["a blank name", { name: " \t " }, "name"],
    ["an over-long name", { name: "n".repeat(TEAM_LIMITS.name + 1) }, "name"],
    ["an over-long description", { description: "d".repeat(TEAM_LIMITS.description + 1) }, "description"],
    ["a line break in the summary", { summary: "one\ntwo" }, "summary"],
    ["a bidi isolate in the name", { name: "Le\u2066gal" }, "name"],
    ["a paragraph separator in the description", { description: "one\u2029two" }, "description"],
  ])(
    "update refuses %s with a sentence naming the field, and changes and announces nothing",
    async (_label, fields, field) => {
      const made = team(await createTeam({ name: "Legal", summary: "Contracts", description: "All of them." }, deps()));
      announced = [];
      expect(await updateTeam({ id: made.id, ...fields }, deps())).toMatchObject({
        ok: false,
        code: "team_text_invalid",
        field,
      });
      expect(team(getTeam({ id: made.id }))).toEqual(made);
      expect(announced).toEqual([]);
    },
  );

  // A team is advisory: the rule is checked when an agent joins, and nothing is swept when it later changes.
  it.each([
    ["sandboxed", deps(REGISTERED, ["kiosk", "scout"])],
    ["customer-facing", deps(REGISTERED, ["kiosk"], ["helpdesk", "scout"])],
  ])(
    "an existing member can still be changed after its agent became %s; a new one cannot be added so",
    async (_label, after) => {
      const made = team(await createTeam({ name: "Legal", members: [{ agentId: "scout" }] }, deps()));
      expect(
        team(await setTeamMember({ teamId: made.id, agentId: "scout", title: "Kept" }, after)).members[0]?.title,
      ).toBe("Kept");
      for (const agentId of ["kiosk", "helpdesk"]) {
        expect(await setTeamMember({ teamId: made.id, agentId }, after)).toMatchObject({
          code: "team_agent_not_eligible",
        });
      }
    },
  );

  it(`refuses the member after the ${TEAM_LIMITS.members}th`, async () => {
    const many = Array.from({ length: TEAM_LIMITS.members }, (_, i) => `m${i}`);
    const roomy = deps([...REGISTERED, ...many]);
    const made = team(await createTeam({ name: "Big", members: many.map((agentId) => ({ agentId })) }, roomy));
    expect(await setTeamMember({ teamId: made.id, agentId: "scout" }, roomy)).toMatchObject({
      code: "team_too_many_members",
    });
    expect(team(getTeam({ id: made.id })).members).toHaveLength(TEAM_LIMITS.members);
  });

  it("removing a member clears reportsTo on those who reported to it", async () => {
    const made = team(
      await createTeam(
        {
          name: "Legal",
          members: [
            { agentId: "lead" },
            { agentId: "scout", reportsTo: "lead" },
            { agentId: "nova", reportsTo: "lead" },
          ],
        },
        deps(),
      ),
    );
    const after = team(await removeTeamMember({ teamId: made.id, agentId: "LEAD" }, deps()));
    expect(after.members.map(({ agentId, reportsTo }) => ({ agentId, reportsTo }))).toEqual([
      { agentId: "scout", reportsTo: null },
      { agentId: "nova", reportsTo: null },
    ]);
    expect(await removeTeamMember({ teamId: made.id, agentId: "lead" }, deps())).toMatchObject({
      code: "team_member_not_found",
    });
  });

  it("deleting a team removes its members and its project links, and announces it once", async () => {
    const alpha = createProject({ name: "Alpha" });
    const made = team(
      await createTeam(
        { name: "Legal", projectIds: [alpha.id, DEFAULT_PROJECT_ID], members: [{ agentId: "scout" }] },
        deps(),
      ),
    );
    announced = [];
    expect(await deleteTeam({ id: made.id })).toEqual({ ok: true });
    expect(rowCounts()).toEqual({ teams: 0, members: 0, links: 0 });
    expect(announced).toEqual([[made.id]]);
    expect(await deleteTeam({ id: made.id })).toMatchObject({ code: "team_not_found" });
  });

  it("a team whose links cannot be removed is still deleted and announced, and the orphan purge takes its links", async () => {
    const alpha = createProject({ name: "Alpha" });
    const made = team(
      await createTeam({ name: "Legal", projectIds: [alpha.id], members: [{ agentId: "scout" }] }, deps()),
    );
    const db = getPlayerOneDb();
    db.exec(
      `CREATE TRIGGER keep_team_links BEFORE DELETE ON project_links WHEN OLD.entity_type = 'team'
       BEGIN SELECT RAISE(ABORT, 'team links are kept'); END`,
    );
    announced = [];
    expect(await deleteTeam({ id: made.id })).toEqual({ ok: true });
    expect(announced).toEqual([[made.id]]);
    expect(rowCounts()).toEqual({ teams: 0, members: 0, links: 1 });
    expect(listTeams({ projectId: alpha.id })).toEqual({ ok: true, teams: [] });
    db.exec("DROP TRIGGER keep_team_links");
    expect(purgeAbsentProjectEntityLinks()).toBe(1);
    expect(rowCounts().links).toBe(0);
  });
});

describe("deleting a project its teams are in", () => {
  it("keeps the teams: one in no other project lands in the Default Project, one in another stays there", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    const onlyAlpha = team(await createTeam({ name: "Legal", projectIds: [alpha.id] }, deps()));
    const both = team(await createTeam({ name: "Sales", projectIds: [alpha.id, beta.id] }, deps()));
    deleteProject(alpha.id);
    expect(team(getTeam({ id: onlyAlpha.id })).projectIds).toEqual([DEFAULT_PROJECT_ID]);
    expect(team(getTeam({ id: both.id })).projectIds).toEqual([beta.id]);
    expect(listTeams({ projectId: alpha.id })).toMatchObject({ ok: false, code: "project_not_found" });
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.team).toBe(1);
  });
});

describe("reading teams in a project", () => {
  it("lists only the project's teams, each member saying whether its agent is in the project", async () => {
    const alpha = createProject({ name: "Alpha" });
    linkEntity("agent", "scout", alpha.id);
    team(
      await createTeam(
        { name: "Legal", projectIds: [alpha.id], members: [{ agentId: "scout" }, { agentId: "nova" }] },
        deps(),
      ),
    );
    team(await createTeam({ name: "Elsewhere" }, deps()));
    const listed = listTeams({ projectId: alpha.id });
    expect(listed.ok && listed.teams.map((row) => row.name)).toEqual(["Legal"]);
    expect(listed.ok && listed.teams[0]?.members.map(({ agentId, inProject }) => ({ agentId, inProject }))).toEqual([
      { agentId: "scout", inProject: true },
      { agentId: "nova", inProject: false },
    ]);
    const all = listTeams({});
    expect(all.ok && all.teams.map((row) => row.name)).toEqual(["Elsewhere", "Legal"]);
    expect(all.ok && all.teams.every((row) => row.members.every((m) => !("inProject" in m)))).toBe(true);
  });

  it("another project's team is refused by id, and an unknown project is refused", async () => {
    const alpha = createProject({ name: "Alpha" });
    const made = team(await createTeam({ name: "Legal" }, deps()));
    expect(getTeam({ id: made.id, projectId: alpha.id })).toMatchObject({ ok: false, code: "team_not_in_project" });
    expect(getTeam({ id: made.id, projectId: "no-such-project" })).toMatchObject({ code: "project_not_found" });
    expect(listTeams({ projectId: "no-such-project" })).toMatchObject({ code: "project_not_found" });
    expect(getTeam({ id: "no-such-team" })).toMatchObject({ code: "team_not_found" });
    expect(team(getTeam({ id: made.id, projectId: DEFAULT_PROJECT_ID })).members).toEqual([]);
  });
});

describe("a team belongs to projects through project_links", () => {
  it("project.link refuses a team that does not exist, and a team's last unlink lands it in the Default Project", async () => {
    const alpha = createProject({ name: "Alpha" });
    expect(() => linkEntity("team", "no-such-team", alpha.id)).toThrow("project_entity_not_found:team:no-such-team");
    const made = team(await createTeam({ name: "Legal", projectIds: [alpha.id] }, deps()));
    unlinkEntity("team", made.id, alpha.id);
    expect(listLinksForProject(DEFAULT_PROJECT_ID, "team").map((link) => link.entityId)).toEqual([made.id]);
    expect(team(getTeam({ id: made.id })).projectIds).toEqual([DEFAULT_PROJECT_ID]);
  });
});
