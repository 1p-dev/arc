import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { DEFAULT_PROJECT_ID, createProject, getProject, setSystemAgentIds } from "../projects/store.js";
import type { TeamAgentFacts } from "./eligibility.js";
import { onTeamsChanged } from "./events.js";
import { registerTeamProjectEntityPresenceCheck } from "./project-links.js";
import { getTeam } from "./read.js";
import type { Team, TeamAnswer } from "./types.js";
import {
  createTeam,
  deleteTeam,
  duplicateTeam,
  removeTeamMember,
  setTeamMember,
  updateTeam,
  type TeamWriteDeps,
} from "./write.js";

/**
 * Duplicating a team (private-repo 1p/plans/arc/decisions/2026-nov/general.md, "A division or a team clones in
 * one step"): the copy has the same agents in the same roles, titles, notes and chart, in the same projects, and
 * nothing links it back, so a change to either leaves the other as it is.
 */

let directory = "";
let announced: string[][] = [];
let stopListening: () => void = () => {};
let ids = 0;

const REGISTERED = new Set(["main", "lead", "scout", "nova", "pip"]);

function deps(): TeamWriteDeps {
  const facts: TeamAgentFacts = {
    isRegistered: (agentId) => REGISTERED.has(agentId),
    jailStatus: () => "not_jailed",
    profile: () => "worker",
  };
  return { now: () => "2026-11-13T12:00:00.000Z", agents: () => facts, newId: () => `team-${(ids += 1)}` };
}

function team(answer: TeamAnswer): Team {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}: ${answer.message}`);
  }
  return answer.team;
}

function read(id: string): Team {
  return team(getTeam({ id }));
}

function rowCounts() {
  const db = getPlayerOneDb();
  return {
    teams: (db.prepare("SELECT COUNT(*) AS n FROM teams").get() as { n: number }).n,
    members: (db.prepare("SELECT COUNT(*) AS n FROM team_members").get() as { n: number }).n,
    links: (db.prepare("SELECT COUNT(*) AS n FROM project_links WHERE entity_type = 'team'").get() as { n: number }).n,
  };
}

/** Research: lead manages it, scout reports to lead and nova to scout, with every field set and a gap in positions. */
async function research(projectIds?: string[]): Promise<Team> {
  const made = team(
    await createTeam(
      {
        name: "Research",
        summary: "Finds things out",
        description: "## The work it takes on\n\n- Briefs that need sources",
        ...(projectIds ? { projectIds } : {}),
        members: [
          {
            agentId: "lead",
            role: "manager",
            title: "Head of research",
            summary: "Places briefs",
            description: "Ask first",
          },
          { agentId: "scout", title: "Source finder", summary: "Finds sources", reportsTo: "lead" },
          {
            agentId: "nova",
            role: "specialist",
            title: "Fact checker",
            description: "Checks claims",
            reportsTo: "scout",
          },
        ],
      },
      deps(),
    ),
  );
  team(await setTeamMember({ teamId: made.id, agentId: "nova", position: 7 }, deps()));
  announced = [];
  return read(made.id);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-teams-duplicate-"));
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

describe("duplicating a team", () => {
  it("makes a new team with the name given, the source's summary and description, and every member as it is", async () => {
    const source = await research();
    const copy = team(await duplicateTeam({ teamId: source.id, name: "  Research copy  " }, deps()));
    expect(copy.id).not.toBe(source.id);
    expect(copy).toMatchObject({ name: "Research copy", summary: source.summary, description: source.description });
    // Agent, role, title, summary, description, reports to and position, row for row, the gap in positions kept.
    expect(copy.members).toEqual(source.members);
    expect(copy.members.map((member) => member.position)).toEqual([0, 1, 7]);
    expect(read(source.id)).toEqual(source);
  });

  it("puts the copy in exactly the source's projects", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    createProject({ name: "Gamma" });
    const source = await research([alpha.id, beta.id]);
    const copy = team(await duplicateTeam({ teamId: source.id, name: "Research copy" }, deps()));
    expect(copy.projectIds).toEqual(source.projectIds);
    expect(copy.projectIds).toEqual([alpha.id, beta.id]);
    expect(getProject(alpha.id)?.counts.team).toBe(2);
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.team).toBe(0);
  });

  it("announces the copy once, and only the copy", async () => {
    const source = await research();
    const copy = team(await duplicateTeam({ teamId: source.id, name: "Research copy" }, deps()));
    expect(announced).toEqual([[copy.id]]);
  });

  it("a duplicate sent again with the caller's own id makes one copy, announced once", async () => {
    const source = await research();
    const id = "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d";
    const first = team(await duplicateTeam({ teamId: source.id, name: "Research copy", id }, deps()));
    expect(first.id).toBe(id);
    expect(team(await duplicateTeam({ teamId: source.id, name: "Research copy", id }, deps()))).toEqual(first);
    expect(rowCounts()).toEqual({ teams: 2, members: 6, links: 2 });
    expect(announced).toEqual([[id]]);
  });
});

describe("a copy and its source are independent", () => {
  it("changing the copy's members, roles, titles, chart and name leaves the source as it was", async () => {
    const source = await research();
    const copy = team(await duplicateTeam({ teamId: source.id, name: "Research copy" }, deps()));
    team(await setTeamMember({ teamId: copy.id, agentId: "scout", title: "Lead reviewer", role: "manager" }, deps()));
    team(await setTeamMember({ teamId: copy.id, agentId: "nova", reportsTo: "lead" }, deps()));
    team(await setTeamMember({ teamId: copy.id, agentId: "pip", reportsTo: "scout" }, deps()));
    team(await removeTeamMember({ teamId: copy.id, agentId: "lead" }, deps()));
    team(await updateTeam({ id: copy.id, summary: "Checks things", description: "Its own notes" }, deps()));
    expect(read(source.id)).toEqual(source);
    expect(read(copy.id).members.map((member) => member.agentId)).toEqual(["scout", "nova", "pip"]);
  });

  it("changing the source leaves the copy as it was", async () => {
    const source = await research();
    const copy = team(await duplicateTeam({ teamId: source.id, name: "Research copy" }, deps()));
    team(await setTeamMember({ teamId: source.id, agentId: "nova", title: "Editor", reportsTo: "lead" }, deps()));
    team(await removeTeamMember({ teamId: source.id, agentId: "scout" }, deps()));
    team(await updateTeam({ id: source.id, name: "Research and review", summary: "More" }, deps()));
    expect(read(copy.id)).toEqual(copy);
  });

  it("deleting the source leaves the copy with all its members", async () => {
    const source = await research();
    const copy = team(await duplicateTeam({ teamId: source.id, name: "Research copy" }, deps()));
    expect(await deleteTeam({ id: source.id })).toEqual({ ok: true });
    expect(read(copy.id)).toEqual(copy);
  });
});

describe("what a duplicate refuses", () => {
  it("a name a team in any of the source's projects has, as the name field, and writes and announces nothing", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    const source = await research([alpha.id, beta.id]);
    team(await createTeam({ name: "Ops", projectIds: [beta.id] }, deps()));
    announced = [];
    const before = rowCounts();
    for (const name of ["Research", " research ", "OPS"]) {
      const answer = await duplicateTeam({ teamId: source.id, name }, deps());
      expect(answer, name).toMatchObject({ ok: false, code: "team_name_taken", field: "name" });
    }
    expect(await duplicateTeam({ teamId: source.id, name: "ops" }, deps())).toEqual({
      ok: false,
      code: "team_name_taken",
      message: "Beta already has a team named Ops. Give the copy another name.",
      field: "name",
    });
    expect(rowCounts()).toEqual(before);
    expect(announced).toEqual([]);
  });

  it("allows a name only a team in another project has", async () => {
    const alpha = createProject({ name: "Alpha" });
    const gamma = createProject({ name: "Gamma" });
    const source = await research([alpha.id]);
    team(await createTeam({ name: "Ops", projectIds: [gamma.id] }, deps()));
    expect(team(await duplicateTeam({ teamId: source.id, name: "Ops" }, deps())).projectIds).toEqual([alpha.id]);
  });

  it("an unknown or blank source, and a blank or over-long name, and writes nothing", async () => {
    const source = await research();
    const before = rowCounts();
    expect(await duplicateTeam({ teamId: "no-such-team", name: "Copy" }, deps())).toMatchObject({
      ok: false,
      code: "team_not_found",
    });
    expect(await duplicateTeam({ teamId: " ", name: "Copy" }, deps())).toMatchObject({
      ok: false,
      code: "team_not_found",
      message: "A team id cannot be blank. List the teams to find its id.",
    });
    for (const name of ["   ", "n".repeat(81)]) {
      expect(await duplicateTeam({ teamId: source.id, name }, deps())).toMatchObject({
        ok: false,
        code: "team_text_invalid",
        field: "name",
      });
    }
    expect(rowCounts()).toEqual(before);
    expect(announced).toEqual([]);
  });
});
