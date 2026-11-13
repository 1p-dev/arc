import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, linkEntity, setSessionProjectId } from "../../../projects/store.js";
import { getTeam } from "../../../teams/read.js";
import { ToolInputError } from "../common.js";
import { TOOL_REFUSAL_RESULT_FIELD } from "../tool-refusal.js";
import { readTeamAdminInput } from "./team-admin-input.js";
import { createTeamAdminTool } from "./team-admin.js";
import { chatOf, everyTeam, payloadOf, setUpTeamTools, type TeamToolsFixture } from "./team-tools.test-helpers.js";

/**
 * `team_admin` duplicate: what Arc's main chat, or a team's manager, calls to clone a division's teams
 * (private-repo 1p/plans/arc/decisions/2026-nov/general.md, "A division or a team clones in one step"). The copy
 * is the store's (`teams/duplicate.test.ts`); here, who may make it and what the model is told.
 */

let fixture: TeamToolsFixture;
let salesId = "";

beforeEach(async () => {
  fixture = await setUpTeamTools();
  salesId = createProject({ name: "Sales" }).id;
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

async function call(agentId: string, params: Record<string, unknown>) {
  const result = await createTeamAdminTool({ agentId, sessionKey: chatOf(agentId) }).execute("call-1", params);
  return { result, payload: payloadOf(result) };
}

type Member = { agentId: string; role: string; title?: string; reportsTo?: string };
type TeamPayload = { team: { id: string; name: string; projects: Array<{ id: string }>; members: Member[] } };

/** Legal in Sales: lead manages it, scout reports to lead. Made by the main agent. */
async function legal(): Promise<string> {
  const { payload } = await call("main", {
    action: "create",
    name: "Legal",
    summary: "Contracts",
    members: [
      { agent_id: "lead", role: "manager", title: "Head of legal" },
      { agent_id: "scout", reports_to: "lead", title: "Reviewer" },
    ],
  });
  fixture.announced.length = 0;
  return (payload as TeamPayload).team.id;
}

function expectRefused(result: { details?: unknown }, payload: Record<string, unknown>, code: string) {
  expect(payload).toMatchObject({ status: "error", error: code, message: expect.any(String) });
  expect(result.details).toMatchObject({ [TOOL_REFUSAL_RESULT_FIELD]: true });
}

describe("team_admin duplicate", () => {
  it("the main agent copies a team with its agents, roles, titles and chart into its project", async () => {
    const id = await legal();
    const { payload } = await call("main", { action: "duplicate", team_id: id, name: "Legal Paris" });
    const { team } = payload as TeamPayload;
    expect(team.id).not.toBe(id);
    expect(team).toMatchObject({ name: "Legal Paris", projects: [{ id: salesId }] });
    expect(team.members).toEqual([
      expect.objectContaining({ agentId: "lead", role: "manager", title: "Head of legal" }),
      expect.objectContaining({ agentId: "scout", role: "worker", title: "Reviewer", reportsTo: "lead" }),
    ]);
    expect(getTeam({ id })).toMatchObject({ ok: true, team: { name: "Legal" } });
    expect(fixture.announced).toEqual([[team.id]]);
  });

  it("the team's manager copies the team it runs", async () => {
    const id = await legal();
    const { payload } = await call("lead", { action: "duplicate", team_id: id, name: "Legal Berlin" });
    expect((payload as TeamPayload).team).toMatchObject({ name: "Legal Berlin", members: [{ agentId: "lead" }, {}] });
  });

  it("a member that is not a manager is refused, told its role and who can, and nothing is written", async () => {
    const id = await legal();
    const before = everyTeam();
    const { result, payload } = await call("scout", { action: "duplicate", team_id: id, name: "Mine" });
    expectRefused(result, payload, "team_change_not_allowed");
    expect(payload.message).toBe(
      "Your role in team Legal is worker, not manager, so you cannot duplicate the team. Only the main agent and this team's manager (lead) can duplicate it. Ask one of them, or the operator on the Teams page.",
    );
    expect(everyTeam()).toEqual(before);
    expect(fixture.announced).toEqual([]);
  });

  it("an agent that is not a member, a manager of another team included, is refused with who can", async () => {
    const id = await legal();
    await call("main", { action: "create", name: "Ops", members: [{ agent_id: "pip", role: "manager" }] });
    const before = everyTeam();
    const { result, payload } = await call("pip", { action: "duplicate", team_id: id, name: "Mine" });
    expectRefused(result, payload, "team_change_not_allowed");
    expect(payload.message).toBe(
      "You are not a member of team Legal, so you cannot duplicate it. Only the main agent and this team's manager (lead) can duplicate it. Ask one of them, or the operator on the Teams page.",
    );
    expect(everyTeam()).toEqual(before);
  });

  it("a name a team in the copy's projects has is refused with the store's sentence", async () => {
    const id = await legal();
    const { result, payload } = await call("main", { action: "duplicate", team_id: id, name: "LEGAL" });
    expectRefused(result, payload, "team_name_taken");
    expect(payload.message).toBe("Sales already has a team named Legal. Give the copy another name.");
  });

  it("an unknown team is refused before anything else", async () => {
    const { result, payload } = await call("pip", { action: "duplicate", team_id: "no-such-team", name: "Copy" });
    expectRefused(result, payload, "team_not_found");
  });

  it("takes team_id and name, and nothing else", () => {
    expect(readTeamAdminInput({ action: "duplicate", team_id: " t1 ", name: "Legal copy" })).toEqual({
      action: "duplicate",
      teamId: "t1",
      name: "Legal copy",
    });
    expect(() => readTeamAdminInput({ action: "duplicate", team_id: "t1" })).toThrow(
      new ToolInputError("duplicate needs name: the copy's name."),
    );
    expect(() => readTeamAdminInput({ action: "duplicate", team_id: "t1", name: "X", members: [] })).toThrow(
      "duplicate does not take members; it takes team_id, name.",
    );
  });
});
