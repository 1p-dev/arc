import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID, createProject, linkEntity, setSessionProjectId } from "../../../projects/store.js";
import { getTeam } from "../../../teams/read.js";
import { TEAM_LIMITS } from "../../../teams/types.js";
import { ToolInputError } from "../common.js";
import { TOOL_REFUSAL_RESULT_FIELD } from "../tool-refusal.js";
import { createTeamAdminTool } from "./team-admin.js";
import { chatOf, everyTeam, payloadOf, setUpTeamTools, type TeamToolsFixture } from "./team-tools.test-helpers.js";

let fixture: TeamToolsFixture;
let salesId = "";

beforeEach(async () => {
  fixture = await setUpTeamTools();
  salesId = createProject({ name: "Sales" }).id;
  // main is in every project from its creation; it cannot be linked by hand.
  for (const agentId of ["scout", "lead", "pip"]) {
    linkEntity("agent", agentId, salesId);
  }
  for (const agentId of ["main", "scout", "lead", "nova", "pip"]) {
    setSessionProjectId(chatOf(agentId), salesId);
  }
});

afterEach(() => {
  fixture.teardown();
});

/** team_admin as the core install builds it for a chat of this agent. */
function adminFor(agentId: string, sessionKey = chatOf(agentId)) {
  return createTeamAdminTool({ agentId, sessionKey });
}

async function call(agentId: string, params: Record<string, unknown>) {
  const result = await adminFor(agentId).execute("call-1", params);
  return { result, payload: payloadOf(result) };
}

type Member = { agentId: string; role: string; inProject: boolean; warning?: string; reportsTo?: string };
type TeamPayload = { team: { id: string; name: string; projects: Array<{ id: string }>; members: Member[] } };

/** Legal in Sales: lead manages it, scout reports to lead. Made by the main agent. */
async function legal(): Promise<string> {
  const { payload } = await call("main", {
    action: "create",
    name: "Legal",
    summary: "Contracts",
    members: [
      { agent_id: "lead", role: "manager", title: "Head of legal" },
      { agent_id: "scout", reports_to: "lead", summary: "Reviews contracts" },
    ],
  });
  fixture.announced.length = 0;
  return (payload as TeamPayload).team.id;
}

function expectRefused(result: { details?: unknown }, payload: Record<string, unknown>, code: string) {
  expect(payload).toMatchObject({ status: "error", error: code, message: expect.any(String) });
  expect(result.details).toMatchObject({ [TOOL_REFUSAL_RESULT_FIELD]: true });
}

describe("team_admin create", () => {
  it("makes the team in the chat's project with its members, and announces it", async () => {
    const { payload } = await call("main", {
      action: "create",
      name: "Legal",
      members: [
        { agent_id: "lead", role: "manager", title: "Head of legal" },
        { agent_id: "scout", reports_to: "lead" },
      ],
    });
    const { team } = payload as TeamPayload;
    expect(team.projects).toEqual([{ id: salesId, name: "Sales" }]);
    expect(team.members).toEqual([
      { agentId: "lead", role: "manager", title: "Head of legal", inProject: true },
      { agentId: "scout", role: "worker", reportsTo: "lead", inProject: true },
    ]);
    expect(getTeam({ id: team.id, projectId: salesId })).toMatchObject({ ok: true });
    expect(fixture.announced).toEqual([[team.id]]);
  });

  it("adds a member that is not in the project, with a warning naming project_membership for an agent", async () => {
    const { payload } = await call("main", { action: "create", name: "Legal", members: [{ agent_id: "nova" }] });
    const [member] = (payload as TeamPayload).team.members;
    expect(member).toMatchObject({ agentId: "nova", inProject: false });
    expect(member?.warning).toBe(
      `nova is not in project Sales (${salesId}), where this team is. Add it with project_membership (action add, entity_type agent, entity_id nova, project ${salesId}).`,
    );
  });

  it("refuses a second team of the same name in the project, giving the first one's id and the way to change it", async () => {
    const id = await legal();
    const before = everyTeam();
    for (const name of ["Legal", "  legal ", "LEGAL"]) {
      const { result, payload } = await call("main", { action: "create", name });
      expectRefused(result, payload, "team_name_taken");
      expect(payload.message).toContain(id);
      expect(payload.message).toContain("update or set_member");
    }
    expect(everyTeam()).toEqual(before);
    expect(fixture.announced).toEqual([]);
  });

  it("makes a team of a name another project already has", async () => {
    await legal();
    setSessionProjectId(chatOf("main"), DEFAULT_PROJECT_ID);
    const { payload } = await call("main", { action: "create", name: "Legal" });
    expect((payload as TeamPayload).team.projects).toEqual([{ id: DEFAULT_PROJECT_ID, name: expect.any(String) }]);
  });

  it("is the main agent's alone: any other agent is refused with who can, and nothing is written", async () => {
    await legal();
    const before = everyTeam();
    for (const agentId of ["lead", "pip"]) {
      const { result, payload } = await call(agentId, { action: "create", name: "Ops" });
      expectRefused(result, payload, "team_change_not_allowed");
      expect(payload.message).toContain("Only the main agent can create a team");
    }
    expect(everyTeam()).toEqual(before);
  });

  it("takes no project: a team is made only in the chat's project", async () => {
    await expect(
      adminFor("main").execute("call-1", { action: "create", name: "Ops", project: salesId }),
    ).rejects.toThrow(ToolInputError);
  });
});

describe("team_admin refuses what the store refuses, with the store's sentence", () => {
  it.each([
    ["an agent that is not registered", { agent_id: "ghost" }, "team_agent_not_registered", "There is no agent ghost"],
    ["a sandboxed agent", { agent_id: "kiosk" }, "team_agent_not_eligible", "kiosk is a sandboxed agent"],
    ["a public-profile agent", { agent_id: "helpdesk" }, "team_agent_not_eligible", "its profile is public"],
    ["the memory agent", { agent_id: "engram" }, "team_agent_not_eligible", "engram is a system agent"],
    ["the relay agent", { agent_id: "passthrough" }, "team_agent_not_eligible", "passthrough is a system agent"],
    [
      "an over-long title",
      { agent_id: "nova", title: "t".repeat(TEAM_LIMITS.title + 1) },
      "team_text_invalid",
      "The title is too long",
    ],
    ["a member reporting to itself", { agent_id: "scout", reports_to: "scout" }, "team_reports_to_invalid", "itself"],
  ])("set_member with %s", async (_case, member, code, sentence) => {
    const id = await legal();
    const before = everyTeam();
    const { result, payload } = await call("main", { action: "set_member", team_id: id, ...member });
    expectRefused(result, payload, code);
    expect(payload.message).toContain(sentence);
    expect(everyTeam()).toEqual(before);
    expect(fixture.announced).toEqual([]);
  });

  it("refuses a reporting loop and says it cannot be drawn", async () => {
    const id = await legal();
    const { result, payload } = await call("main", {
      action: "set_member",
      team_id: id,
      agent_id: "lead",
      reports_to: "scout",
    });
    expectRefused(result, payload, "team_reports_to_loop");
    expect(payload.message).toContain("cannot be drawn");
  });

  it("refuses an over-long name on create and on update", async () => {
    const id = await legal();
    const name = "n".repeat(TEAM_LIMITS.name + 1);
    for (const params of [
      { action: "create", name },
      { action: "update", team_id: id, name },
    ]) {
      const { result, payload } = await call("main", params);
      expectRefused(result, payload, "team_text_invalid");
      expect(payload.message).toContain(`at most ${TEAM_LIMITS.name} characters`);
    }
  });

  it("refuses an unknown team id for every action that takes one", async () => {
    for (const params of [
      { action: "update", team_id: "no-such-team", name: "X" },
      { action: "set_member", team_id: "no-such-team", agent_id: "scout" },
      { action: "remove_member", team_id: "no-such-team", agent_id: "scout" },
      { action: "delete", team_id: "no-such-team" },
    ]) {
      const { result, payload } = await call("main", params);
      expectRefused(result, payload, "team_not_found");
      expect(payload.message).toBe("There is no team no-such-team. List the teams to find its id.");
    }
  });

  it("refuses removing an agent that is not a member", async () => {
    const id = await legal();
    const { result, payload } = await call("main", { action: "remove_member", team_id: id, agent_id: "nova" });
    expectRefused(result, payload, "team_member_not_found");
  });
});

describe("who may change a team", () => {
  it("a manager changes its own team: its name, a member, and its own row", async () => {
    const id = await legal();
    expect((await call("lead", { action: "update", team_id: id, name: "Legal and compliance" })).payload).toMatchObject(
      {
        team: { name: "Legal and compliance" },
      },
    );
    const added = (await call("lead", { action: "set_member", team_id: id, agent_id: "pip", reports_to: "lead" }))
      .payload as TeamPayload;
    expect(added.team.members.map((member) => member.agentId)).toEqual(["lead", "scout", "pip"]);
    const own = (await call("lead", { action: "set_member", team_id: id, agent_id: "lead", title: "Counsel" }))
      .payload as TeamPayload;
    expect(own.team.members[0]).toMatchObject({ agentId: "lead", role: "manager", title: "Counsel" });
    const removed = (await call("lead", { action: "remove_member", team_id: id, agent_id: "scout" }))
      .payload as TeamPayload;
    expect(removed.team.members.map((member) => member.agentId)).toEqual(["lead", "pip"]);
    expect(fixture.announced).toEqual([[id], [id], [id], [id]]);
  });

  it("a manager cannot delete its team", async () => {
    const id = await legal();
    const { result, payload } = await call("lead", { action: "delete", team_id: id });
    expectRefused(result, payload, "team_change_not_allowed");
    expect(payload.message).toContain("Only the main agent can delete a team");
    expect(getTeam({ id })).toMatchObject({ ok: true });
  });

  it("a member that is not a manager cannot change the team, and is told its role and who can", async () => {
    const id = await legal();
    const before = everyTeam();
    const { result, payload } = await call("scout", { action: "update", team_id: id, summary: "Mine now" });
    expectRefused(result, payload, "team_change_not_allowed");
    expect(payload.message).toBe(
      "Your role in team Legal is worker, not manager, so you cannot change the team. Only the main agent and this team's manager (lead) can change it. Ask one of them, or the operator on the Teams page.",
    );
    expect(everyTeam()).toEqual(before);
  });

  it("a manager of a different team cannot change this one", async () => {
    const id = await legal();
    const ops = (
      (await call("main", { action: "create", name: "Ops", members: [{ agent_id: "pip", role: "manager" }] }))
        .payload as TeamPayload
    ).team.id;
    const { result, payload } = await call("pip", {
      action: "set_member",
      team_id: id,
      agent_id: "pip",
      role: "manager",
    });
    expectRefused(result, payload, "team_change_not_allowed");
    expect(payload.message).toContain("You are not a member of team Legal");
    expect((await call("pip", { action: "update", team_id: ops, summary: "Runs things" })).payload).toMatchObject({
      team: { summary: "Runs things" },
    });
  });

  it("reads the role as the store keeps it: Manager is not manager", async () => {
    const id = await legal();
    await call("main", { action: "set_member", team_id: id, agent_id: "pip", role: "Manager" });
    const { result, payload } = await call("pip", { action: "update", team_id: id, summary: "x" });
    expectRefused(result, payload, "team_change_not_allowed");
    expect(payload.message).toContain("Your role in team Legal is Manager, not manager");
  });

  it("a team with no manager can be changed by the main agent alone, and the refusal says so", async () => {
    const { payload: made } = await call("main", { action: "create", name: "Ops", members: [{ agent_id: "pip" }] });
    const { payload } = await call("pip", { action: "update", team_id: (made as TeamPayload).team.id, name: "Mine" });
    expect(payload.message).toContain(
      "Only the main agent can change it, since it has no member whose role is manager",
    );
  });

  it("the main agent changes and deletes any team, from a chat in another project, member or not", async () => {
    const id = await legal();
    setSessionProjectId(chatOf("main"), DEFAULT_PROJECT_ID);
    expect((await call("main", { action: "update", team_id: id, description: "All contracts" })).payload).toMatchObject(
      {
        team: { description: "All contracts" },
      },
    );
    expect(
      (await call("main", { action: "set_member", team_id: id, agent_id: "main", role: "specialist" })).payload,
    ).toMatchObject({ team: { members: expect.arrayContaining([expect.objectContaining({ agentId: "main" })]) } });
    expect((await call("main", { action: "delete", team_id: id })).payload).toEqual({ deleted: { id, name: "Legal" } });
    expect(getTeam({ id })).toMatchObject({ ok: false, code: "team_not_found" });
    expect(fixture.announced).toEqual([[id], [id], [id]]);
  });

  it("a manager changes its team from a chat in a project the team is not in, warned against the team's own project", async () => {
    const id = await legal();
    setSessionProjectId(chatOf("lead"), DEFAULT_PROJECT_ID);
    const { payload } = await call("lead", { action: "set_member", team_id: id, agent_id: "nova" });
    const nova = (payload as TeamPayload).team.members.find((member) => member.agentId === "nova");
    expect(nova).toMatchObject({ inProject: false, warning: expect.stringContaining(`project Sales (${salesId})`) });
    expect(nova?.warning).toContain("Ask the main agent to add it with project_membership");
  });

  it("a sandboxed run is refused before anything is read or written", async () => {
    const id = await legal();
    const tool = createTeamAdminTool({ agentId: "main", sessionKey: chatOf("main"), sandboxed: true });
    const result = await tool.execute("call-1", { action: "delete", team_id: id });
    expectRefused(result, payloadOf(result), "access_denied");
    expect(getTeam({ id })).toMatchObject({ ok: true });
  });

  it("a run that names no agent is a fault, and is never taken for the main agent", async () => {
    const tool = createTeamAdminTool({ sessionKey: "" });
    const result = await tool.execute("call-1", { action: "create", name: "Ops" });
    expect(payloadOf(result)).toMatchObject({ status: "error", error: "no_agent_id" });
    expect(everyTeam()).toEqual({ ok: true, teams: [] });
  });

  it("takes the caller from the session key when the context names no agent id", async () => {
    const id = await legal();
    const tool = createTeamAdminTool({ sessionKey: chatOf("lead") });
    expect(
      payloadOf(await tool.execute("call-1", { action: "update", team_id: id, summary: "By lead" })),
    ).toMatchObject({
      team: { summary: "By lead" },
    });
  });
});
