/** @vitest-environment jsdom */
// The tool-UI registration: a settled `ui_show` tool call in an assistant
// message reaches the ui-cards mount with the call's arguments and result,
// through AssistantMessage's segments, the way `user_prompt` reaches its form.
// Rendered through the assistant message itself, because a mount that draws in
// isolation and is never reached from a real message proves nothing.
import type { ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { resetSequencesForTest } from "@/lib/progress-line-motion";

const captured = vi.hoisted(() => ({ card: [] as Record<string, unknown>[], prompt: [] as Record<string, unknown>[] }));
const testState = vi.hoisted(() => ({ message: null as Record<string, unknown> | null, threadRunning: false }));

vi.mock("@/components/ui-cards/chat/UiCardEntry", async (importOriginal) => ({
  // The real reader of a result's uiId: the segment choice for user_prompt depends on it.
  readUiId: (await importOriginal<typeof import("@/components/ui-cards/chat/UiCardEntry")>()).readUiId,
  UiCardEntry: (props: Record<string, unknown>) => {
    captured.card.push(props);
    return <div data-testid="ui-card-mount" />;
  },
}));
vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: { Root: ({ children }: { children: ReactNode }) => <div>{children}</div> },
  useMessage: () => testState.message,
}));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) => selector({ thread: { isRunning: testState.threadRunning } }),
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
vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => null,
  extractTeammateReplyFromToolResult: () => null,
}));
vi.mock("@/contexts/SubagentInlineContext", () => ({ useSubagentInline: () => ({ showInline: false }) }));
vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));
vi.mock("@/components/assistant-ui/thread/activity", () => ({
  ClawConsole: () => null,
  UserPromptCardWrapper: (props: Record<string, unknown>) => {
    captured.prompt.push(props);
    return null;
  },
  ToolCallDetail: () => null,
  ReasoningDetail: () => null,
}));
vi.mock("@/components/assistant-ui/thread/message-parts", () => ({
  MessageCopyButton: () => null,
  MessageOverflowMenu: () => null,
  MessageTime: () => null,
  UserFilePart: () => null,
  UserImagePart: () => null,
}));
vi.mock("@/components/assistant-ui/thread/smart-text", () => ({
  SmartText: ({ text }: { text: string }) => <span>{text}</span>,
}));

const RESULT = JSON.stringify({ uiId: "ui_abcdefghijklmnopqrst", status: "waiting", actions: ["confirm"], final: ["confirm"], message: "shown" });

function renderToolMessage(toolName: string, args: Record<string, unknown>, result: unknown) {
  testState.message = {
    id: `assistant-${toolName}`,
    content: [
      { type: "tool-call", toolCallId: "call-1", toolName, args, result },
      { type: "text", text: "Here is the card." },
    ],
    createdAt: new Date("2026-10-07T16:00:00Z"),
    isLast: true,
    status: { type: testState.threadRunning ? "running" : "complete" },
    metadata: { custom: { agentId: "main" } },
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantMessage />
    </MemoryRouter>,
  );
}

describe("the ui_show registration in the assistant message", () => {
  afterEach(() => {
    cleanup();
    testState.threadRunning = false;
    captured.card.length = 0;
    captured.prompt.length = 0;
    resetSequencesForTest();
  });

  it("mounts the card entry for a settled ui_show call with the call's arguments and result", () => {
    const args = { template: "confirm", data: { title: "Delete the draft?" }, title: "Delete the draft?" };
    const { getByTestId } = renderToolMessage("ui_show", args, RESULT);
    expect(getByTestId("ui-card-mount")).toBeInTheDocument();
    expect(captured.card).toHaveLength(1);
    expect(captured.card[0]).toMatchObject({ args, toolCallId: "call-1", result: RESULT, isRunning: false });
    expect(captured.prompt).toHaveLength(0);
  });

  it("control: a user_prompt call still reaches its own form, not the card mount", () => {
    renderToolMessage("user_prompt", { fields: [] }, JSON.stringify({ promptId: "p1", status: "waiting" }));
    expect(captured.prompt).toHaveLength(1);
    expect(captured.card).toHaveLength(0);
  });

  it("mounts a user_prompt shown as a card (its result carries the uiId) on the card entry, with its arguments and result", () => {
    const args = { title: "Project setup", fields: [{ type: "text", id: "name", label: "Name" }], skippable: false };
    const result = JSON.stringify({
      promptId: "ui_abcdefghijklmnopqrst",
      status: "waiting",
      fieldCount: 1,
      fieldIds: ["name"],
      message: "Prompt displayed to user. Their response will arrive as the next message.",
      uiId: "ui_abcdefghijklmnopqrst",
    });
    renderToolMessage("user_prompt", args, result);
    expect(captured.card).toHaveLength(1);
    expect(captured.card[0]).toMatchObject({ args, toolCallId: "call-1", result, isRunning: false });
    expect(captured.prompt).toHaveLength(0);
  });

  it("history: an old user_prompt result, an object or a string without a uiId, keeps today's form", () => {
    renderToolMessage("user_prompt", { fields: [{ type: "confirm", id: "ok", label: "OK?" }] }, { promptId: "0f5e", status: "waiting" });
    expect(captured.prompt).toHaveLength(1);
    expect(captured.card).toHaveLength(0);
  });

  it("holds a running user_prompt's place with the card mount, so a form never turns into a card when the result lands", () => {
    testState.threadRunning = true;
    renderToolMessage("user_prompt", { fields: [{ type: "text", id: "name", label: "Name" }] }, undefined);
    expect(captured.card).toHaveLength(1);
    expect(captured.card[0]).toMatchObject({ isRunning: true, result: undefined });
    expect(captured.prompt).toHaveLength(0);
  });
});
