/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { STOPPED_BODY } from "@/components/assistant-ui/thread/stopped-words";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";
import { resetSequencesForTest } from "@/lib/progress-line-motion";

// A reply, or part of one, with nothing in its body used to be drawn as a
// whole card: the avatar and the name over an empty body, with only the
// footer ("1 step · gpt 6 sol · 519 in · 116 out") to say what it was. The
// commonest source is a teammate send: the step that sent the message stands
// between the teammate's card and the card of what was sent, and the
// operator read it as a blank message splitting the two (mai, 2026-10-02).
// It is now its footer line alone; anything visible keeps the card.

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
  threadIsRunning: false,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
  useMessage: () => testState.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) =>
    selector({ thread: { isRunning: testState.threadIsRunning }, message: testState.message }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:main" }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mai" }, { id: "general", name: "General" }],
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: () => "/mai.png",
  handleAvatarError: vi.fn(),
}));

vi.mock("@/lib/avatarPop", () => ({
  avatarPopClass: () => "",
}));

vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => <div data-testid="team-card" />,
  extractTeammateReplyFromToolResult: () => null,
}));

vi.mock("@/components/assistant-ui/thread/message-parts", () => ({
  MessageCopyButton: () => null,
  MessageOverflowMenu: () => <button type="button">Message actions</button>,
  MessageTime: () => null,
  UserFilePart: () => null,
  UserImagePart: () => null,
}));

vi.mock("@/components/assistant-ui/thread/smart-text", () => ({
  SmartText: ({ text }: { text: string }) => <span>{text}</span>,
}));

const usage = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
/** The footer shows tokens only beside the ledger the runtime stamps on each row. */
const ledger = (input: number, output: number) => ({
  version: 1,
  epoch: 0,
  sinceCompaction: { input, output, cacheRead: 0, cacheWrite: 0 },
});

function team(direction: "incoming" | "outgoing", seq: number) {
  const fromGeneral = direction === "incoming";
  return {
    role: "user",
    content: fromGeneral ? "Here is what I found." : "Thanks, please go ahead.",
    provenance: { kind: "inter_session", sourceSessionKey: fromGeneral ? "agent:general:main" : "agent:main:main" },
    teamChat: {
      threadId: "thread-1",
      fromAgentId: fromGeneral ? "general" : "main",
      fromSessionKey: fromGeneral ? "agent:general:main" : "agent:main:main",
      toAgentId: fromGeneral ? "main" : "general",
      toSessionKey: fromGeneral ? "agent:main:main" : "agent:general:main",
      deliveryMode: "wake",
      direction,
    },
    __playerOne: { seq },
  };
}

/** What chat.history returns when Mai answers General with a teammate send. */
function teammateExchange() {
  return [
    {
      role: "assistant",
      content: [{ type: "text", text: "I've started a short conversation with General." }],
      model: "gpt-6-sol",
      provider: "openai",
      usage: usage(400, 30),
      __playerOne: { seq: 1, usageLedger: ledger(400, 30) },
    },
    team("incoming", 2),
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Reply to General." },
        {
          type: "toolCall",
          id: "call-send",
          name: "teammate",
          arguments: { action: "send", to: "general", message: "Thanks, please go ahead." },
        },
      ],
      model: "gpt-6-sol",
      provider: "openai",
      usage: usage(519, 116),
      __playerOne: { seq: 3, usageLedger: ledger(919, 146) },
    },
    {
      role: "toolResult",
      toolCallId: "call-send",
      toolName: "teammate",
      content: [{ type: "text", text: '{"status":"accepted"}' }],
      __playerOne: { seq: 4 },
    },
    team("outgoing", 5),
  ];
}

function renderRow(message: Record<string, unknown>) {
  testState.message = { isLast: false, status: { type: "complete", reason: "stop" }, ...message };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantMessage />
    </MemoryRouter>,
  );
}

describe("an assistant row with nothing in its body", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = false;
    resetSequencesForTest();
  });

  it("between two teammate cards is drawn as its footer line, not as a blank message", () => {
    const thread = convertToThreadMessages(mapRawChatMessages(teammateExchange()));
    const shape = thread.map((row) => {
      const custom = row.metadata?.custom as { teamChat?: { direction: string } } | undefined;
      return custom?.teamChat ? `team:${custom.teamChat.direction}` : row.role;
    });
    // The converter keeps the send step as a row of its own between the cards.
    expect(shape).toEqual(["assistant", "team:incoming", "assistant", "team:outgoing"]);

    const { container } = renderRow(thread[2] as unknown as Record<string, unknown>);

    // No avatar and no name row over an empty body...
    expect(screen.queryByRole("button", { name: "Open Mai's page" })).not.toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(container.querySelector('[data-reply-steps-only="true"]')).not.toBeNull();
    // ...but everything the footer said is still there.
    expect(screen.getByRole("button", { name: /Show what happened \(\d+ steps?\)/ })).toBeInTheDocument();
    expect(screen.getByText("519 in")).toBeInTheDocument();
    expect(screen.getByText("116 out")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Message actions" })).toBeInTheDocument();
    // A screen reader still hears whose row it is.
    expect(screen.getByText("Mai")).toHaveClass("sr-only");
  });

  it("marks the body of a stopped reply, and of no other, for the reader's place to be found in", () => {
    // Each at a position of its own: the converter keeps what it made of a row by its position.
    const row = (stopReason: string, seq: number) =>
      convertToThreadMessages(
        mapRawChatMessages([
          { role: "assistant", content: [{ type: "text", text: "Half an answer" }], stopReason, __playerOne: { seq } },
        ]),
      )[0] as unknown as Record<string, unknown>;
    for (const [stopReason, seq, marked] of [["aborted", 11, 1], ["error", 12, 0], ["stop", 13, 0]] as const) {
      const { container, unmount } = renderRow(row(stopReason, seq));
      expect(screen.getByText("Half an answer")).toBeInTheDocument();
      expect(container.querySelectorAll(`[${STOPPED_BODY}]`)).toHaveLength(marked);
      unmount();
    }
  });

  it("keeps the whole card when the row has text, whatever steps it also took", () => {
    const thread = convertToThreadMessages(mapRawChatMessages(teammateExchange()));

    const { container } = renderRow(thread[0] as unknown as Record<string, unknown>);

    expect(container.querySelector("[data-reply-steps-only]")).toBeNull();
    expect(screen.getByText("I've started a short conversation with General.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Open Mai's page" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("img", { name: "Mai" }).length).toBeGreaterThan(0);
  });

  it("keeps the starting layout while the reply is still running", () => {
    testState.threadIsRunning = true;
    const { container } = renderRow({
      id: "assistant-running-steps",
      content: [{ type: "tool-call", toolCallId: "t1", toolName: "context_search", args: { query: "x" } }],
      createdAt: new Date("2026-10-02T07:35:30Z"),
      isLast: true,
      status: { type: "running" },
      metadata: { custom: { agentId: "main" } },
    });

    expect(container.querySelector("[data-reply-steps-only]")).toBeNull();
    expect(container.querySelector('[data-reply-starting="true"]')).not.toBeNull();
  });
});
