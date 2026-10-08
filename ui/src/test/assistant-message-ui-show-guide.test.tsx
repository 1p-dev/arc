/** @vitest-environment jsdom */
// A `ui_show` call that names no card is no part of the reply (lane
// cards-chat-jerk, 2026-10-08). The operator's chat
// (agent:main:aa:27907325-...) asked Wanda for hotels with a team-chat send,
// then called `ui_show` three times with a template and no data, which the
// runtime answers with the template's guide (DECISIONS 49), then wrote "Wanda
// is checking...". Each guide call was a card segment: running, it held a
// 96 px placeholder that vanished when the guide came back (the chat stepped
// up and back); settled, it drew nothing but still counted as content, so the
// next message of the reply drew a rule under it: three rules over nothing,
// "three empty spaces". Rendered through the assistant message, with the card
// mount captured and the real `readUiId`.
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { resetSequencesForTest } from "@/lib/progress-line-motion";

const captured = vi.hoisted(() => ({ card: [] as Record<string, unknown>[] }));
const testState = vi.hoisted(() => ({ message: null as Record<string, unknown> | null, threadRunning: false }));

vi.mock("@/components/ui-cards/chat/UiCardEntry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui-cards/chat/UiCardEntry")>()),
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
  UserPromptCardWrapper: () => null,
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

const UI_ID = "ui_uy36m2jsvhupgeculoal";
const CARD_RESULT = JSON.stringify({ uiId: UI_ID, status: "waiting", actions: [], final: ["choose"], message: "Card shown." });
const guideResult = (template: string) =>
  JSON.stringify({ status: "guide", template, version: 2, purpose: "Stays: stay total large, nightly small", message: "Fill the template and call ui_show again." });

const teammate = {
  type: "tool-call",
  toolCallId: "call-teammate",
  toolName: "teammate",
  args: { action: "start", agentId: "wanda", message: "Find 4 to 6 hotels" },
  result: JSON.stringify({ status: "accepted", replyId: "r1" }),
};
const guideCall = (id: string, template: string, extra: Record<string, unknown> = {}) => ({
  type: "tool-call",
  toolCallId: id,
  toolName: "ui_show",
  args: { title: "Hotel ideas", template },
  result: guideResult(template),
  ...extra,
});

function renderParts(parts: Record<string, unknown>[], id: string) {
  testState.message = {
    id,
    content: parts,
    createdAt: new Date("2026-10-08T08:26:57Z"),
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

describe("a ui_show call that names no card", () => {
  afterEach(() => {
    cleanup();
    testState.threadRunning = false;
    captured.card.length = 0;
    resetSequencesForTest();
  });

  it("the operator's reply: three guide calls after a team-chat send draw no mount and no rule", () => {
    renderParts(
      [
        teammate,
        guideCall("call-g1", "hotels", { messageStart: true }),
        guideCall("call-g2", "choice-cards", { messageStart: true }),
        guideCall("call-g3", "items", { messageStart: true }),
        { type: "text", text: "Wanda is checking a mix of easy escapes and more adventurous stays.", messageStart: true },
      ],
      "assistant-guides",
    );
    expect(screen.getByText(/Wanda is checking/)).toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    expect(screen.queryByTestId("ui-card-mount")).not.toBeInTheDocument();
    expect(captured.card).toHaveLength(0);
  });

  it("a guide call between two messages that read leaves the one rule a further message draws", () => {
    renderParts(
      [
        { type: "text", text: "Let me find the right card." },
        guideCall("call-g1", "items", { messageStart: true }),
        { type: "text", text: "Here is what I found.", messageStart: true },
      ],
      "assistant-guide-between",
    );
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    expect(captured.card).toHaveLength(0);
  });

  it("a reply of guide calls alone settles as its footer line, with no body", () => {
    const { container } = renderParts([guideCall("call-g1", "hotels"), guideCall("call-g2", "items", { messageStart: true })], "assistant-guides-only");
    expect(container.querySelector('[data-reply-steps-only="true"]')).not.toBeNull();
    expect(captured.card).toHaveLength(0);
  });

  it("a call still running holds no place: no placeholder until its result names the card", () => {
    testState.threadRunning = true;
    const { container } = renderParts(
      [{ type: "tool-call", toolCallId: "call-live", toolName: "ui_show", args: { title: "Hotel ideas", template: "items" } }],
      "assistant-running-call",
    );
    expect(captured.card).toHaveLength(0);
    expect(container.querySelector('[data-ui-cards="skeleton"]')).toBeNull();
    // The reply is still starting: the avatar and its line, no empty body.
    expect(container.querySelector('[data-reply-starting="true"]')).not.toBeNull();
  });

  it("a refused call draws nothing and asks for no rule", () => {
    renderParts(
      [
        { type: "text", text: "Showing it now." },
        {
          type: "tool-call",
          toolCallId: "call-refused",
          toolName: "ui_show",
          args: { title: "Hotel ideas", template: "items", data: { items: "six" } },
          result: JSON.stringify({ error: "ui_invalid", errors: [{ path: "/items", message: "must be array" }] }),
          isError: true,
          messageStart: true,
        },
      ],
      "assistant-refused",
    );
    expect(captured.card).toHaveLength(0);
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
  });

  it("control: a call whose result names the card is mounted, with its rule when it starts a further message", () => {
    renderParts(
      [
        { type: "text", text: "Here are six." },
        guideCall("call-g1", "items", { messageStart: true }),
        {
          type: "tool-call",
          toolCallId: "call-card",
          toolName: "ui_show",
          args: { title: "Pick a travel mood", template: "items", data: { title: "Six hotel-led escapes", items: [] } },
          result: CARD_RESULT,
          messageStart: true,
        },
      ],
      "assistant-card",
    );
    expect(screen.getAllByTestId("ui-card-mount")).toHaveLength(1);
    expect(captured.card).toHaveLength(1);
    expect(captured.card[0]).toMatchObject({ toolCallId: "call-card", result: CARD_RESULT, isRunning: false });
    expect(screen.getAllByRole("separator")).toHaveLength(1);
  });

  it("control: a card id behind the runtime's note before the result still mounts the card", () => {
    const noted = `Tool succeeded after an earlier failure.\n---\n${CARD_RESULT}`;
    renderParts(
      [{ type: "tool-call", toolCallId: "call-noted", toolName: "ui_show", args: { title: "Hotels", template: "items" }, result: noted }],
      "assistant-noted",
    );
    expect(captured.card).toHaveLength(1);
  });
});
