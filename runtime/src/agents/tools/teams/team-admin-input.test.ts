import { describe, expect, it } from "vitest";
import { TEAM_LIMITS } from "../../../teams/types.js";
import { ToolInputError } from "../common.js";
import { assertToolArguments } from "../tool-arguments.js";
import { readTeamAdminInput, TEAM_ADMIN_PARAMETERS } from "./team-admin-input.js";
import { createTeamAdminTool, TEAM_ADMIN_TOOL_DESCRIPTION } from "./team-admin.js";
import { TEAM_LIST_TOOL_DESCRIPTION } from "./team-list.js";

const TOOL = createTeamAdminTool({ agentId: "main", sessionKey: "agent:main:chat" });

describe("reading a team_admin call", () => {
  it("reads create's members from snake_case into what the store takes", () => {
    expect(
      readTeamAdminInput({
        action: "create",
        name: "Legal",
        summary: "Contracts",
        members: [{ agent_id: "lead", role: "manager", title: "Head" }, { agent_id: "scout" }],
      }),
    ).toEqual({
      action: "create",
      name: "Legal",
      summary: "Contracts",
      members: [{ agentId: "lead", role: "manager", title: "Head" }, { agentId: "scout" }],
    });
  });

  it("reads set_member's own fields as the member's", () => {
    expect(
      readTeamAdminInput({
        action: "set_member",
        team_id: " t1 ",
        agent_id: "nova",
        summary: "Drafts",
        description: "Long briefs",
      }),
    ).toEqual({
      action: "set_member",
      teamId: "t1",
      member: { agentId: "nova", summary: "Drafts", description: "Long briefs" },
    });
  });

  it.each([
    [
      "an unknown action",
      { action: "rename" },
      "action must be one of create, duplicate, update, delete, set_member, remove_member.",
    ],
    ["create without a name", { action: "create" }, "create needs name: the new team's name."],
    ["update without a team", { action: "update", name: "X" }, "update needs team_id. team_list shows each team's id."],
    ["update with nothing to change", { action: "update", team_id: "t1" }, "update needs name, summary or description"],
    ["set_member without an agent", { action: "set_member", team_id: "t1" }, "set_member needs agent_id"],
    [
      "a name meant for a member",
      { action: "set_member", team_id: "t1", agent_id: "x", name: "X" },
      "set_member does not take name",
    ],
    ["members outside create", { action: "update", team_id: "t1", members: [] }, "update does not take members"],
    ["a role on delete", { action: "delete", team_id: "t1", role: "manager" }, "delete does not take role"],
    [
      "a reporting line, which a team no longer has",
      { action: "set_member", team_id: "t1", agent_id: "x", reports_to: "lead" },
      "set_member does not take reports_to",
    ],
    [
      "a member's reporting line",
      { action: "create", name: "X", members: [{ agent_id: "a", reports_to: "b" }] },
      "members[0] does not take reports_to",
    ],
    ["text that is not text", { action: "create", name: 7 }, "name must be text."],
    ["members that are not a list", { action: "create", name: "X", members: "lead" }, "members must be a list"],
    [
      "a member with no agent",
      { action: "create", name: "X", members: [{ role: "manager" }] },
      "members[0] needs agent_id.",
    ],
    [
      "a member's misspelt field",
      { action: "create", name: "X", members: [{ agent_id: "a", reportsTo: "b" }] },
      "members[0] does not take reportsTo",
    ],
    [
      "a member's field that is not text",
      { action: "create", name: "X", members: [{ agent_id: "a", role: 1 }] },
      "members[0].role must be text.",
    ],
  ])("refuses %s with a sentence that says what to give", (_case, raw, sentence) => {
    expect(() => readTeamAdminInput(raw)).toThrow(ToolInputError);
    expect(() => readTeamAdminInput(raw)).toThrow(sentence);
  });
});

describe("team_admin's schema at the tool boundary", () => {
  it("is the schema the tool is built with", () => {
    expect(TOOL.parameters).toBe(TEAM_ADMIN_PARAMETERS);
  });

  it("refuses a parameter it does not declare, a project above all", () => {
    expect(() => assertToolArguments(TOOL, { action: "create", name: "Legal", project: "p1" })).toThrow(/project/);
    expect(() => assertToolArguments(TOOL, { action: "create", name: "Legal", project_id: "p1" })).toThrow(
      /project_id/,
    );
  });

  it("refuses a flood, and lets an over-long field through to the store's own sentence", () => {
    expect(() => assertToolArguments(TOOL, { action: "create", name: "n".repeat(20_001) })).toThrow();
    expect(() => assertToolArguments(TOOL, { action: "create", name: "n".repeat(TEAM_LIMITS.name + 1) })).not.toThrow();
    expect(() =>
      assertToolArguments(TOOL, {
        action: "create",
        name: "X",
        members: Array.from({ length: 201 }, () => ({ agent_id: "a" })),
      }),
    ).toThrow();
    expect(() =>
      assertToolArguments(TOOL, {
        action: "create",
        name: "X",
        members: Array.from({ length: TEAM_LIMITS.members + 1 }, (_, i) => ({ agent_id: `a${i}` })),
      }),
    ).not.toThrow();
  });

  it("refuses a misspelt field inside a member rather than dropping it", () => {
    expect(() =>
      assertToolArguments(TOOL, { action: "create", name: "X", members: [{ agent_id: "a", reportsTo: "b" }] }),
    ).toThrow();
  });
});

describe("what the team tools tell an agent about a description", () => {
  // The UI shows no team's or member's description: it is markdown, a team's on its remit and a member's on its role
  // in the team, and only agents read it, when they choose who does the work (team_list hands it to them with the
  // rest of the team).
  const members = TEAM_ADMIN_PARAMETERS.properties.members.items.properties;
  const TEAM_AND_MEMBER = [
    TEAM_ADMIN_TOOL_DESCRIPTION,
    TEAM_LIST_TOOL_DESCRIPTION,
    TEAM_ADMIN_PARAMETERS.properties.description.description,
  ];

  it("says it is markdown that agents read when choosing who does the work, in each tool and on each description field", () => {
    for (const text of [...TEAM_AND_MEMBER, members.description.description]) {
      expect(text).toMatch(/markdown/i);
      expect(text).toMatch(/(read by|agents read|you read)[^.;]*choosing who does the work/i);
    }
  });

  it("says a team's description is its remit and a member's is its role in the team", () => {
    for (const text of TEAM_AND_MEMBER) {
      expect(text).toMatch(/\bremit\b/i);
      expect(text).toMatch(/role in the team/i);
    }
    expect(members.description.description).toMatch(/role in the team: what it does here, what it owns/i);
    expect(members.description.description).not.toMatch(/\bremit\b/i);
  });
});
