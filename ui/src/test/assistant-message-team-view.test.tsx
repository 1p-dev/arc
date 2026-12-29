/** @vitest-environment jsdom */
// A `team_list` call whose result says `shown: "chat"` draws the live team view under the call (private-repo/1p/
// tasks/teams-without-reporting-lines.md); every other `team_list` call draws as it did. Rendered through the
// assistant message, with the team view's mount captured and the real result reader.
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { readShownTeamId } from "@/components/team-view/team-show-result";
import { resetSequencesForTest } from "@/lib/progress-line-motion";

const captured = vi.hoisted(() => ({ teams: [] as string[] }));
const testState = vi.hoisted(() => ({ message: null as Record<string, unknown> | null, threadRunning: false }));

vi.mock("@/components/team-view/TeamChatSegment", () => ({
  TeamChatSegment: ({ teamId }: { teamId: string }) => {
    captured.teams.push(teamId);
    return <div data-testid="team-view-mount">{teamId}</div>;
  },
}));
vi.mock("@/components/ui-cards/chat/UiCardEntry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui-cards/chat/UiCardEntry")>()),
  UiCardEntry: () => <div data-testid="ui-card-mount" />,
}));
vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: { Root: ({ children }: { children: ReactNode }) => <div>{children}</div> },
  useMessage: () => testState.message,
}));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) => selector({ thread: { isRunning: testState.threadRunning }, message: testState.message }),
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:aa:test" }),
  useChatIsCompacting: () => false,
}));
vi.mock("@/gateway/hooks", () => ({ useGatewayStatus: () => ({ status: "connected", error: null }) }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Mai" }] }));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: () => "/mai.png", handleAvatarError: vi.fn() }));
vi.mock("@/lib/avatarPop", () => ({ avatarPopClass: () => "" }));
vi.mock("@/components/chat/AudioMessagePart", () => ({ AudioMessagePart: () => null }));
vi.mock("@/components/chat/TeamChatMessageCard", () => ({ TeamChatMessageCard: () => null, extractTeammateReplyFromToolResult: () => null }));
vi.mock("@/contexts/SubagentInlineContext", () => ({ useSubagentInline: () => ({ showInline: false }) }));
vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));
vi.mock("@/components/assistant-ui/thread/activity", () => ({ CliConsole: () => null, UserPromptCardWrapper: () => null, ToolCallDetail: () => null, ReasoningDetail: () => null }));
vi.mock("@/components/assistant-ui/thread/message-parts", () => ({
  MessageCopyButton: () => null,
  MessageOverflowMenu: () => null,
  MessageTime: () => null,
  UserFilePart: () => null,
  UserImagePart: () => null,
}));
vi.mock("@/components/assistant-ui/thread/smart-text", () => ({ SmartText: ({ text }: { text: string }) => <span>{text}</span> }));

const TEAM = { id: "11111111-2222-4333-8444-555555555555", name: "Research", members: [] };
const shown = (extra: Record<string, unknown> = {}) => JSON.stringify({ team: TEAM, shown: "chat", note: "The person sees the team under this call.", ...extra });
// A result history cut short: the runtime's own layout (`shown`, then the team with its id first, pretty-printed), cut
// as `chat-history-policy.ts` cuts a text past 100,000 characters, mid-member.
const cut = (answer: Record<string, unknown>) => `${JSON.stringify(answer, null, 2).slice(0, 160)}\n...(truncated)...`;
const FULL_TEAM = { ...TEAM, members: Array.from({ length: 50 }, (_, index) => ({ agentId: `crew-${index}`, role: "worker", description: "m".repeat(400) })) };
const teamList = (id: string, result: unknown, extra: Record<string, unknown> = {}) => ({
  type: "tool-call",
  toolCallId: id,
  toolName: "team_list",
  args: { team_id: TEAM.id, show: "chat" },
  result,
  ...extra,
});

function renderParts(parts: Record<string, unknown>[], id: string) {
  testState.message = {
    id,
    content: parts,
    createdAt: new Date("2026-11-17T08:00:00Z"),
    isLast: true,
    status: testState.threadRunning ? { type: "running" } : { type: "complete", reason: "stop" },
    metadata: { custom: { agentId: "main" } },
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantMessage />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  testState.threadRunning = false;
  captured.teams.length = 0;
  resetSequencesForTest();
});

describe("a team_list call that showed a team in the chat", () => {
  it("draws the team view under the call, in the reply's flow, with the words that follow it", () => {
    renderParts([{ type: "text", text: "Here is the team." }, teamList("call-t1", shown()), { type: "text", text: "Two managers, as asked.", messageStart: true }], "reply-shown");
    expect(captured.teams).toEqual([TEAM.id]);
    expect(screen.getByTestId("team-view-mount")).toBeInTheDocument();
    // After a team, as after a card, the words run on with no rule.
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
  });

  it("reads the result however the runtime hands it over: a string, a note then the JSON, or content blocks", () => {
    expect(readShownTeamId(shown())).toBe(TEAM.id);
    expect(readShownTeamId(`Note for the model.\n${shown()}`)).toBe(TEAM.id);
    expect(readShownTeamId([{ type: "text", text: shown() }])).toBe(TEAM.id);
    expect(readShownTeamId(JSON.parse(shown()))).toBe(TEAM.id);
  });

  it("still draws the team from a result history cut short, by the shown and team id it opens with", () => {
    const result = cut({ shown: "chat", team: FULL_TEAM, note: "The person sees the team under this call." });
    expect(() => JSON.parse(result)).toThrow();
    expect(readShownTeamId(result)).toBe(TEAM.id);
    expect(readShownTeamId([{ type: "text", text: result }])).toBe(TEAM.id);
    renderParts([teamList("call-cut", result)], "reply-cut");
    expect(captured.teams).toEqual([TEAM.id]);
  });

  it("draws one view for each call that showed a team", () => {
    renderParts([teamList("call-a", shown()), teamList("call-b", shown({ team: { ...TEAM, id: "other" } }), { messageStart: true })], "reply-two");
    expect(captured.teams).toEqual([TEAM.id, "other"]);
  });
});

describe("every other team_list call draws as it did", () => {
  it.each([
    ["a list of the project's teams", JSON.stringify({ teams: [TEAM] })],
    ["the agent's own teams", JSON.stringify({ agentId: "main", teams: [TEAM] })],
    ["a team shown in a tab", JSON.stringify({ team: TEAM, shown: "tab", tabId: "tab-1" })],
    ["a team read with no show", JSON.stringify({ team: TEAM })],
    ["a turn on a channel, which could not draw it", JSON.stringify({ team: TEAM, note: "This channel cannot draw a team. Put the team in words in your reply." })],
    ["a refusal", JSON.stringify({ error: "team_not_in_project", message: "Team is not in this chat's project." })],
    ["a result that names a team but no id", JSON.stringify({ team: { name: "Research" }, shown: "chat" })],
    ["a result that is not JSON", "The team is on screen."],
    ["a cut result for a team shown in a tab", cut({ shown: "tab", tabId: "tab-1", team: FULL_TEAM })],
    ["a cut result that does not open with shown", cut({ team: FULL_TEAM, shown: "chat" })],
  ])("draws no view for %s", (_name, result) => {
    renderParts([{ type: "text", text: "Looking." }, teamList("call-x", result)], "reply-other");
    expect(captured.teams).toHaveLength(0);
    expect(screen.queryByTestId("team-view-mount")).not.toBeInTheDocument();
  });

  it("draws nothing while the call is still running, and nothing extra for a call that errored", () => {
    testState.threadRunning = true;
    renderParts([teamList("call-live", undefined)], "reply-running");
    expect(captured.teams).toHaveLength(0);
    cleanup();
    testState.threadRunning = false;
    renderParts([{ type: "text", text: "Tried." }, teamList("call-err", JSON.stringify({ error: "refused" }), { isError: true })], "reply-error");
    expect(captured.teams).toHaveLength(0);
  });

  it("draws the rule between messages around a call that showed nothing, as it does around any other call", () => {
    renderParts(
      [
        { type: "text", text: "First." },
        teamList("call-list", JSON.stringify({ teams: [TEAM] }), { args: {}, messageStart: true }),
        { type: "text", text: "Second.", messageStart: true },
      ],
      "reply-rule",
    );
    expect(captured.teams).toHaveLength(0);
    expect(screen.getAllByRole("separator")).toHaveLength(1);
  });

  it("does not read the result of a call that did not ask to show a team in the chat", () => {
    // `show` is in the call's arguments: a call without it is never parsed for a shown team.
    renderParts([teamList("call-noshow", shown(), { args: { team_id: TEAM.id } })], "reply-noshow");
    expect(captured.teams).toHaveLength(0);
  });

  it("draws no view for another tool's result that happens to say shown chat", () => {
    renderParts([{ type: "text", text: "Hmm." }, { type: "tool-call", toolCallId: "c", toolName: "other_tool", args: {}, result: shown() }], "reply-foreign");
    expect(captured.teams).toHaveLength(0);
  });
});
