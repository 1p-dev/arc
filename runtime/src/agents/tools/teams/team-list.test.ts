import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexOnStart } from "../../../chat-catalog/session-index.js";
import {
  CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
  CHAT_HISTORY_TEXT_MAX_CHARS,
  sanitizeChatHistoryMessages,
} from "../../../gateway/chat-history-policy.js";
import type { PanelNotices } from "../../../panels/notices.js";
import { createPanelsService, type PanelsService } from "../../../panels/service.js";
import { DEFAULT_PROJECT_ID, createProject, linkEntity, setSessionProjectId } from "../../../projects/store.js";
import { TEAM_LIMITS } from "../../../teams/types.js";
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

/** Ordinary agents enough to fill a team to its limit. */
const CREW = Array.from({ length: TEAM_LIMITS.members }, (_, index) => `crew-${String(index).padStart(2, "0")}`);

/**
 * Sales holds Legal (lead manages, scout works in it, nova is not in Sales)
 * and Ops holds Support (pip alone). Every chat starts in Sales.
 */
beforeEach(async () => {
  fixture = await setUpTeamTools(CREW);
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
      { agentId: "scout", description: "Give it every contract over ten pages." },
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
  it("lists the teams in the chat's project with each member's role, title and notes, and no reporting line", async () => {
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
    for (const key of ["createdAt", "updatedAt", "position", "projectIds", '"title":""', "reportsTo"]) {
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

describe("team_list shows a team to the person", () => {
  const quiet: PanelNotices = {
    record: () => undefined,
    flushAll: async () => undefined,
    recordSaved: () => undefined,
  };
  let panels: PanelsService;

  beforeEach(() => {
    panels = createPanelsService({ now: () => 1000, notices: quiet });
    sessionIndexOnStart({ sessionKey: chatOf("scout"), sessionId: "s-scout", agentId: "scout" });
  });

  async function show(params: Record<string, unknown>, ctx: { messageChannel?: string } = {}) {
    const tool = createTeamListTool({ agentId: "scout", sessionKey: chatOf("scout"), ...ctx }, () => panels);
    return payloadOf(await tool.execute("call-1", params));
  }

  it("chat: answers the team with shown chat, for the web chat to draw under the call, and opens no tab", async () => {
    const payload = await show({ team_id: legalId, show: "chat" });
    expect(payload).toMatchObject({ team: { id: legalId, name: "Legal" }, shown: "chat" });
    expect(panels.get(chatOf("scout")).state.tabs).toEqual([]);
  });

  it("chat: a full team at every limit leads with shown and its id, and reaches a reload whole", async () => {
    // Four-byte characters, the most bytes a limit (counted in characters) allows; every member is outside the
    // chat's project, so each carries a warning too.
    const wide = (limit: number) => "\u{1F600}".repeat(limit);
    const memberNote = `member note ${wide(TEAM_LIMITS.description - 12)}`;
    const made = await createTeam({
      name: wide(TEAM_LIMITS.name),
      summary: wide(TEAM_LIMITS.summary),
      description: wide(TEAM_LIMITS.description),
      projectIds: [salesId],
      members: CREW.map((agentId) => ({
        agentId,
        role: wide(TEAM_LIMITS.role),
        title: wide(TEAM_LIMITS.title),
        summary: wide(TEAM_LIMITS.summary),
        description: memberNote,
      })),
    });
    if (!made.ok) {
      throw new Error(`the full team was refused: ${made.message}`);
    }
    const tool = createTeamListTool({ agentId: "scout", sessionKey: chatOf("scout") }, () => panels);
    const result = await tool.execute("call-1", { team_id: made.team.id, show: "chat" });
    const [block] = result.content;
    const text = block?.type === "text" ? block.text : "";
    // Any cut that keeps the head keeps what the chat reads to draw the team.
    expect(text.slice(0, 96)).toMatch(new RegExp(`^\\{\\s*"shown": "chat",\\s*"team": \\{\\s*"id": "${made.team.id}"`));
    // The chat reads no member's description, so none is sent, and the 50 members fit the history whole.
    const payload = payloadOf(result) as { team: { members: Array<Record<string, unknown>> } };
    expect(payload.team.members).toHaveLength(TEAM_LIMITS.members);
    expect(text).not.toContain("member note");
    expect(result.details).toEqual({ shown: "chat", teamId: made.team.id });
    const row = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "team_list",
      content: result.content,
      details: result.details,
    };
    expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES);
    expect(text.length).toBeLessThan(CHAT_HISTORY_TEXT_MAX_CHARS);
    const [reloaded] = sanitizeChatHistoryMessages([row]) as Array<{ content: Array<{ text: string }> }>;
    expect(reloaded?.content[0]?.text).toBe(text);
  });

  it("tab: leads with shown and the tab, then the team, and keeps the members' descriptions", async () => {
    const payload = await show({ team_id: legalId, show: "tab" });
    expect(Object.keys(payload)).toEqual(["shown", "tabId", "team", "note"]);
    expect(JSON.stringify(payload.team)).toContain("Give it every contract over ten pages.");
  });

  it("tab: opens a live team tab named for the team, and a second call brings the same tab forward", async () => {
    const first = await show({ team_id: legalId, show: "tab" });
    expect(first).toMatchObject({ team: { id: legalId }, shown: "tab", tabId: "t1" });
    expect(panels.get(chatOf("scout")).state.tabs).toEqual([
      expect.objectContaining({
        id: "t1",
        kind: "team",
        title: "Legal",
        source: { teamId: legalId },
        openedBy: "agent",
      }),
    ]);
    expect(await show({ team_id: legalId, show: "tab" })).toMatchObject({ shown: "tab", tabId: "t1" });
    expect(panels.get(chatOf("scout")).state.tabs).toHaveLength(1);
  });

  it("on a channel: draws nothing and says to put the team in words", async () => {
    const payload = await show({ team_id: legalId, show: "tab" }, { messageChannel: "telegram" });
    expect(payload).toMatchObject({ team: { id: legalId } });
    expect(payload.shown).toBeUndefined();
    expect(payload.note).toContain("in words");
    expect(panels.get(chatOf("scout")).state.tabs).toEqual([]);
  });

  it("shows only a team the caller may read: another project's is refused and nothing opens", async () => {
    const payload = await show({ team_id: supportId, show: "tab" });
    expect(payload).toMatchObject({ status: "error", error: "team_not_in_project" });
    expect(panels.get(chatOf("scout")).state.tabs).toEqual([]);
  });

  it("a team tab opened through panels by an agent follows the same rule as team_list", async () => {
    const agent = { actor: "agent" as const, workspace: { agentId: "scout", sessionKey: chatOf("scout") } };
    const refused = await panels.open({
      sessionKey: chatOf("scout"),
      kind: "team",
      title: "Support",
      source: { teamId: supportId },
      opener: agent,
    });
    expect(refused).toMatchObject({ ok: false, code: "team_not_in_project" });
    const missing = await panels.open({
      sessionKey: chatOf("scout"),
      kind: "team",
      title: "Gone",
      source: { teamId: "00000000-0000-4000-8000-000000000000" },
      opener: { actor: "operator" },
    });
    expect(missing).toMatchObject({ ok: false, code: "team_not_found" });
    for (const teamId of ["../etc", "LEGAL", ""]) {
      expect(
        await panels.open({ sessionKey: chatOf("scout"), kind: "team", title: "X", source: { teamId }, opener: agent }),
      ).toMatchObject({ ok: false, code: "invalid_source" });
    }
    const sandboxed = {
      actor: "agent" as const,
      workspace: { agentId: "main", sessionKey: chatOf("scout"), sandboxed: true },
    };
    expect(
      await panels.open({
        sessionKey: chatOf("scout"),
        kind: "team",
        title: "Legal",
        source: { teamId: legalId },
        opener: sandboxed,
      }),
    ).toMatchObject({ ok: false, code: "access_denied" });
    // The operator reads every team, as on the Teams page.
    expect(
      await panels.open({
        sessionKey: chatOf("scout"),
        kind: "team",
        title: "Support",
        source: { teamId: supportId },
        opener: { actor: "operator" },
      }),
    ).toMatchObject({ ok: true, change: { type: "opened" } });
  });

  it("refuses show without a team, or with a place it does not know", async () => {
    const tool = createTeamListTool({ agentId: "scout", sessionKey: chatOf("scout") }, () => panels);
    await expect(tool.execute("call-1", { show: "chat" })).rejects.toThrow(ToolInputError);
    await expect(tool.execute("call-1", { team_id: legalId, show: "page" })).rejects.toThrow(ToolInputError);
  });
});
