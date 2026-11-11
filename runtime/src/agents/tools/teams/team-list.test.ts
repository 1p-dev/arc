import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID, createProject, linkEntity, setSessionProjectId } from "../../../projects/store.js";
import { createTeam } from "../../../teams/write.js";
import { ToolInputError } from "../common.js";
import { TOOL_REFUSAL_RESULT_FIELD } from "../tool-refusal.js";
import { createTeamListTool } from "./team-list.js";
import { chatOf, payloadOf, setUpTeamTools, type TeamToolsFixture } from "./team-tools.test-helpers.js";

let fixture: TeamToolsFixture;
let salesId = "";
let opsId = "";
let legalId = "";
let supportId = "";

/**
 * Sales holds Legal (lead manages, scout reports to lead, nova is not in Sales)
 * and Ops holds Support (pip alone). Every chat starts in Sales.
 */
beforeEach(async () => {
  fixture = await setUpTeamTools();
  salesId = createProject({ name: "Sales" }).id;
  opsId = createProject({ name: "Ops" }).id;
  // main is in every project from its creation; it cannot be linked by hand.
  for (const agentId of ["scout", "lead"]) {
    linkEntity("agent", agentId, salesId);
  }
  linkEntity("agent", "pip", opsId);
  for (const agentId of ["main", "scout", "lead", "nova", "pip"]) {
    setSessionProjectId(chatOf(agentId), salesId);
  }
  const legal = await createTeam({
    name: "Legal",
    summary: "Contracts",
    projectIds: [salesId],
    members: [
      { agentId: "lead", role: "manager", title: "Head of legal" },
      { agentId: "scout", reportsTo: "lead", description: "Give it every contract over ten pages." },
      { agentId: "nova", role: "specialist" },
    ],
  });
  const support = await createTeam({ name: "Support", projectIds: [opsId], members: [{ agentId: "pip" }] });
  if (!legal.ok || !support.ok) {
    throw new Error("fixture teams were refused");
  }
  legalId = legal.team.id;
  supportId = support.team.id;
});

afterEach(() => {
  fixture.teardown();
});

async function list(agentId: string, params: Record<string, unknown> = {}) {
  const result = await createTeamListTool({ agentId, sessionKey: chatOf(agentId) }).execute("call-1", params);
  return { result, payload: payloadOf(result) };
}

describe("team_list", () => {
  it("lists the teams in the chat's project with each member's role, title, notes and who it reports to", async () => {
    const { payload } = await list("scout");
    expect(payload.project).toEqual({ id: salesId, name: "Sales" });
    expect(payload.teams).toEqual([
      {
        id: legalId,
        name: "Legal",
        summary: "Contracts",
        projects: [{ id: salesId, name: "Sales" }],
        members: [
          { agentId: "lead", role: "manager", title: "Head of legal", inProject: true },
          {
            agentId: "scout",
            role: "worker",
            description: "Give it every contract over ten pages.",
            reportsTo: "lead",
            inProject: true,
          },
          expect.objectContaining({ agentId: "nova", role: "specialist", inProject: false }),
        ],
      },
    ]);
  });

  it("warns on a member that is not in the project and names project_membership with entity type agent", async () => {
    const warningOf = (payload: Record<string, unknown>) =>
      (payload.teams as Array<{ members: Array<{ agentId: string; warning?: string }> }>)[0]?.members.find(
        (member) => member.agentId === "nova",
      )?.warning;
    expect(warningOf((await list("scout")).payload)).toBe(
      `nova is not in project Sales (${salesId}), where this team is. Ask the main agent to add it with project_membership (action add, entity_type agent, entity_id nova, project ${salesId}).`,
    );
    expect(warningOf((await list("main")).payload)).toContain(
      "Add it with project_membership (action add, entity_type agent",
    );
  });

  it("leaves out empty fields, timestamps and positions", async () => {
    const { payload } = await list("scout");
    const text = JSON.stringify(payload);
    for (const key of ["createdAt", "updatedAt", "position", "projectIds", '"title":""', '"reportsTo":null']) {
      expect(text).not.toContain(key);
    }
  });

  it("does not list another project's team, and refuses it by id without naming it", async () => {
    const { payload } = await list("scout");
    expect((payload.teams as Array<{ id: string }>).map((team) => team.id)).toEqual([legalId]);
    const byId = await list("scout", { team_id: supportId });
    expect(byId.payload).toMatchObject({ status: "error", error: "team_not_in_project" });
    expect(byId.result.details).toMatchObject({ [TOOL_REFUSAL_RESULT_FIELD]: true });
    expect(byId.payload.message).not.toContain("Support");
  });

  it("reads a team by id for one of its members from a chat in another project", async () => {
    const { payload } = await list("pip", { team_id: supportId });
    expect(payload.team).toMatchObject({
      id: supportId,
      name: "Support",
      members: [{ agentId: "pip", inProject: true }],
    });
  });

  it("reads any team by id for the main agent", async () => {
    const { payload } = await list("main", { team_id: supportId });
    expect(payload.team).toMatchObject({ id: supportId, projects: [{ id: opsId, name: "Ops" }] });
  });

  it("refuses an unknown team id with the store's sentence", async () => {
    const { result, payload } = await list("main", { team_id: "no-such-team" });
    expect(payload).toEqual({
      status: "error",
      error: "team_not_found",
      message: "There is no team no-such-team. List the teams to find its id.",
    });
    expect(result.details).toMatchObject({ [TOOL_REFUSAL_RESULT_FIELD]: true });
  });

  it("mine lists the caller's teams in every project", async () => {
    await createTeam({ name: "Review", projectIds: [opsId], members: [{ agentId: "scout" }] });
    const { payload } = await list("scout", { mine: true });
    expect(payload.agentId).toBe("scout");
    expect((payload.teams as Array<{ name: string }>).map((team) => team.name).toSorted()).toEqual(["Legal", "Review"]);
    const review = (payload.teams as Array<{ name: string; members: Array<{ inProject: boolean }> }>).find(
      (team) => team.name === "Review",
    );
    // Review is not in the chat's project, so scout is checked against Review's own project.
    expect(review?.members).toEqual([expect.objectContaining({ agentId: "scout", inProject: false })]);
  });

  it("mine says so when the caller is in no team, and an empty project says who makes teams", async () => {
    expect((await list("main", { mine: true })).payload).toMatchObject({
      teams: [],
      note: "main is not a member of any team.",
    });
    setSessionProjectId(chatOf("pip"), DEFAULT_PROJECT_ID);
    setSessionProjectId(chatOf("main"), DEFAULT_PROJECT_ID);
    expect((await list("pip")).payload).toMatchObject({
      teams: [],
      note: expect.stringContaining("The main agent makes teams"),
    });
    expect((await list("main")).payload).toMatchObject({ note: expect.stringContaining("team_admin (action create)") });
  });

  it("refuses team_id and mine together", async () => {
    await expect(
      createTeamListTool({ agentId: "scout", sessionKey: chatOf("scout") }).execute("call-1", {
        team_id: legalId,
        mine: true,
      }),
    ).rejects.toThrow(ToolInputError);
  });

  it("refuses a sandboxed run", async () => {
    const result = await createTeamListTool({ agentId: "kiosk", sessionKey: chatOf("kiosk"), sandboxed: true }).execute(
      "call-1",
      {},
    );
    expect(payloadOf(result)).toMatchObject({ status: "error", error: "access_denied" });
  });

  it("follows the chat when it moves to another project", async () => {
    const tool = createTeamListTool({ agentId: "pip", sessionKey: chatOf("pip") });
    expect((payloadOf(await tool.execute("call-1", {})).teams as Array<{ id: string }>).map((t) => t.id)).toEqual([
      legalId,
    ]);
    setSessionProjectId(chatOf("pip"), opsId);
    expect((payloadOf(await tool.execute("call-2", {})).teams as Array<{ id: string }>).map((t) => t.id)).toEqual([
      supportId,
    ]);
  });
});
