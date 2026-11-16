import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProjectMembershipTool } from "../agents/tools/project-membership.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { DEFAULT_PROJECT_ID, createProject, setSystemAgentIds } from "../projects/store.js";
import type { TeamAgentFacts } from "./eligibility.js";
import { registerTeamProjectEntityPresenceCheck } from "./project-links.js";
import { getTeam } from "./read.js";
import type { Team, TeamAnswer } from "./types.js";
import { createTeam, type TeamWriteDeps } from "./write.js";

/**
 * A team's projects through the agents' generic membership tool,
 * `project_membership` with `entity_type: "team"`: the same links
 * `project.link` writes, held to the same presence check. The tool's own
 * description is the tools lane's; this pins only what the store does for it.
 */

let directory = "";

const deps: TeamWriteDeps = {
  now: () => "2026-11-11T12:00:00.000Z",
  agents: (): TeamAgentFacts => ({ isRegistered: () => true, jailStatus: () => "not_jailed", profile: () => "worker" }),
  newId: () => "6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b",
};

function team(answer: TeamAnswer): Team {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}`);
  }
  return answer.team;
}

async function run(params: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, unknown> }> {
  const result = await createProjectMembershipTool().execute("call-1", params);
  return {
    isError: "isError" in result && result.isError === true,
    body: JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>,
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-teams-links-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  registerTeamProjectEntityPresenceCheck();
});

afterEach(() => {
  clearProjectEntityPresenceChecks();
  setSystemAgentIds([]);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("project_membership with entity_type team", () => {
  it("adds a team to a project, sets its projects, and an empty set lands it in the Default Project", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    const made = team(await createTeam({ name: "Legal" }, deps));

    const added = await run({ action: "add", entity_type: "team", entity_id: made.id, project: "Alpha" });
    expect(added.isError).toBe(false);
    expect(team(getTeam({ id: made.id })).projectIds).toEqual([DEFAULT_PROJECT_ID, alpha.id]);

    await run({ action: "set", entity_type: "team", entity_id: made.id, projects: [beta.id] });
    expect(team(getTeam({ id: made.id })).projectIds).toEqual([beta.id]);

    const listed = await run({ action: "list", entity_type: "team", entity_id: made.id });
    expect(listed.body).toMatchObject({ entity_type: "team", projects: [{ id: beta.id }] });

    await run({ action: "set", entity_type: "team", entity_id: made.id, projects: [] });
    expect(team(getTeam({ id: made.id })).projectIds).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("refuses a team that does not exist, as project.link does, and links nothing", async () => {
    const alpha = createProject({ name: "Alpha" });
    const refused = await run({ action: "add", entity_type: "team", entity_id: "no-such-team", project: alpha.id });
    expect(refused.isError).toBe(true);
    expect(refused.body).toMatchObject({ ok: false, error: "project_entity_not_found:team:no-such-team" });
    expect((await run({ action: "list", entity_type: "team", entity_id: "no-such-team" })).body).toMatchObject({
      projects: [],
    });
  });
});
