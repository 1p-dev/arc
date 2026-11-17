/**
 * Teams through a full restore's rows, end to end at the row level: the
 * instance part dumps the census's `instance` tables of 1p.db in census order
 * (`dumpTableRows`), and the target's boot inserts each dump in that order,
 * one transaction each, with `INSERT OR REPLACE` (`insertRowDump`).
 *
 * What this pins: the rows come back whole; a member's team must be in before
 * the member, which is why the census lists `teams` first; a team row that
 * replaces one already on the target takes that team's members with it
 * (`ON DELETE CASCADE`) before the backup's members come in; and a team's
 * project links do not travel, so the boot's teams step files a restored team
 * with no link in the Default Project and leaves the links a team already
 * had on the target where they are.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { DEFAULT_PROJECT_ID, createProject, setSystemAgentIds } from "../projects/store.js";
import type { TeamAgentFacts } from "../teams/eligibility.js";
import { reconcileTeamProjectLinks, registerTeamProjectEntityPresenceCheck } from "../teams/project-links.js";
import { getTeam, listTeams } from "../teams/read.js";
import { clearRetiredReportingLines } from "../teams/store.js";
import type { Team, TeamAnswer } from "../teams/types.js";
import { createTeam, type TeamWriteDeps } from "../teams/write.js";
import { insertRowDump } from "./boot-restore.js";
import { CENSUS } from "./census.js";
import { dumpTableRows } from "./instance-databases.js";

const LEGAL = "1a2b3c4d-0000-4000-8000-00000000000a";
const SALES = "1a2b3c4d-0000-4000-8000-00000000000b";

let directory = "";

function deps(id: string): TeamWriteDeps {
  return {
    now: () => "2026-11-11T12:00:00.000Z",
    agents: (): TeamAgentFacts => ({
      isRegistered: () => true,
      jailStatus: () => "not_jailed",
      profile: () => "worker",
    }),
    newId: () => id,
  };
}

function team(answer: TeamAnswer): Team {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}`);
  }
  return answer.team;
}

function open(name: string): void {
  setPlayerOneDbPathForTests(join(directory, name));
  registerTeamProjectEntityPresenceCheck();
}

/** The census's own entries for the two tables, in the order the census lists them. */
function teamTablesInCensusOrder() {
  return CENSUS.flatMap((entry) =>
    entry.owner === "instance" &&
    entry.store.kind === "table" &&
    entry.store.database === "1p.db" &&
    (entry.store.table === "teams" || entry.store.table === "team_members")
      ? [{ table: entry.store.table, filter: entry.filter ?? null }]
      : [],
  );
}

/** What the instance part carries: each table's rows, dumped from the open database as a backup without secrets does. */
async function dumpTeamTables(): Promise<Array<{ table: string; path: string }>> {
  const dumps: Array<{ table: string; path: string }> = [];
  for (const { table, filter } of teamTablesInCensusOrder()) {
    const path = join(directory, `${table}.jsonl`);
    await dumpTableRows({ db: getPlayerOneDb(), table, filter, destinationPath: path, redact: true });
    dumps.push({ table, path });
  }
  return dumps;
}

/** What the target's boot does with them, in the order given. */
async function insertDumps(dumps: Array<{ table: string; path: string }>): Promise<void> {
  for (const [index, dump] of dumps.entries()) {
    await insertRowDump(getPlayerOneDb(), "imp-teams", index, dump.table, dump.path);
  }
}

/** The source instance: two teams, one in a project of its own with a manager and a worker. */
async function sourceTeams(): Promise<{ legal: Team; sales: Team }> {
  open("source.db");
  const alpha = createProject({ name: "Alpha" });
  const legal = team(
    await createTeam(
      {
        name: "Legal",
        summary: "Contracts",
        projectIds: [alpha.id],
        members: [
          { agentId: "lead", role: "manager", title: "Lead reviewer" },
          { agentId: "scout", description: "Reads every\nclause." },
        ],
      },
      deps(LEGAL),
    ),
  );
  const sales = team(await createTeam({ name: "Sales", members: [{ agentId: "nova" }] }, deps(SALES)));
  return { legal, sales };
}

function withoutProjects(made: Team): Omit<Team, "projectIds"> {
  const { projectIds: _projectIds, ...rest } = made;
  return rest;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-teams-restore-"));
  setSystemAgentIds([]);
});

afterEach(() => {
  clearProjectEntityPresenceChecks();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("teams through a full restore's rows", () => {
  it("are dumped and inserted teams first, as the census lists them", () => {
    expect(teamTablesInCensusOrder().map((entry) => entry.table)).toEqual(["teams", "team_members"]);
  });

  it("come back whole on a fresh target, and the boot files each in the Default Project", async () => {
    const { legal, sales } = await sourceTeams();
    const dumps = await dumpTeamTables();
    closePlayerOneDb();

    open("target.db");
    await insertDumps(dumps);
    expect(team(getTeam({ id: LEGAL })).projectIds).toEqual([]);
    expect(reconcileTeamProjectLinks()).toBe(2);

    expect(withoutProjects(team(getTeam({ id: LEGAL })))).toEqual(withoutProjects(legal));
    expect(withoutProjects(team(getTeam({ id: SALES })))).toEqual(withoutProjects(sales));
    const listed = listTeams({});
    expect(listed.ok && listed.teams.map((row) => [row.name, row.projectIds])).toEqual([
      ["Legal", [DEFAULT_PROJECT_ID]],
      ["Sales", [DEFAULT_PROJECT_ID]],
    ]);
  });

  it("refuse a member whose team is not in yet: members inserted first fail and leave nothing", async () => {
    await sourceTeams();
    const dumps = await dumpTeamTables();
    closePlayerOneDb();

    open("target.db");
    await expect(insertDumps(dumps.toReversed())).rejects.toThrow(/FOREIGN KEY/);
    const db = getPlayerOneDb();
    expect(db.prepare("SELECT COUNT(*) AS n FROM team_members").get()).toEqual({ n: 0 });
  });

  it("replace a team already on the target by id: its own members go with it, the backup's come in, and its links stay", async () => {
    const { legal } = await sourceTeams();
    const dumps = await dumpTeamTables();
    closePlayerOneDb();

    // The target already holds Legal under the same id (the instance the backup came from), with a member the backup does not have.
    open("target.db");
    const beta = createProject({ name: "Beta" });
    team(
      await createTeam(
        { name: "Legal, as it is here", projectIds: [beta.id], members: [{ agentId: "kiosk-helper" }] },
        deps(LEGAL),
      ),
    );
    await insertDumps(dumps);
    expect(reconcileTeamProjectLinks()).toBe(1);

    const restored = team(getTeam({ id: LEGAL }));
    expect(withoutProjects(restored)).toEqual(withoutProjects(legal));
    expect(restored.members.map((member) => member.agentId)).toEqual(["lead", "scout"]);
    // Its links on the target were never touched, so it is not filed in the Default Project.
    expect(restored.projectIds).toEqual([beta.id]);
    expect(team(getTeam({ id: SALES })).projectIds).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("bring an older image's reporting lines back into the retired column, and the boot's teams step clears them", async () => {
    const { legal } = await sourceTeams();
    // What an image from before the lines were retired dumps: scout reporting to lead.
    getPlayerOneDb().prepare("UPDATE team_members SET reports_to = 'lead' WHERE agent_id = 'scout'").run();
    const dumps = await dumpTeamTables();
    closePlayerOneDb();

    open("target.db");
    await insertDumps(dumps);
    const column = () =>
      getPlayerOneDb().prepare("SELECT agent_id, reports_to FROM team_members ORDER BY agent_id").all();
    expect(column()).toContainEqual({ agent_id: "scout", reports_to: "lead" });
    // Never read in the meantime: the team reads as it was made.
    expect(withoutProjects(team(getTeam({ id: LEGAL })))).toEqual(withoutProjects(legal));
    // The pending restore runs before the gateway; the teams boot step that follows clears the lines.
    expect(await clearRetiredReportingLines()).toBe(1);
    expect(column().every((row) => (row as { reports_to: unknown }).reports_to === null)).toBe(true);
    expect(withoutProjects(team(getTeam({ id: LEGAL })))).toEqual(withoutProjects(legal));
  });
});
