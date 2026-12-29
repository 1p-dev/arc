/** @vitest-environment jsdom */

// An answer a scheduled task posted into the chat that created it (delivery
// "chat"): still the agent's message, with the task named beside the agent and
// linked to its page, and never folded into the reply before it. Mocks follow
// `imported-chat-rows.test.tsx`.

import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
  useMessage: () => testState.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) =>
    selector({ thread: { isRunning: false }, message: testState.message }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:aa:chat-1" }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mai" }],
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: () => "/mai.png",
  handleAvatarError: vi.fn(),
}));

vi.mock("@/lib/avatarPop", () => ({ avatarPopClass: () => "" }));

vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => null,
  extractTeammateReplyFromToolResult: () => null,
}));

vi.mock("@/components/chat/AudioMessagePart", () => ({ AudioMessagePart: () => null }));

vi.mock("@/components/assistant-ui/thread/activity", () => ({
  CliConsole: () => null,
  UserPromptCardWrapper: () => null,
  ToolCallDetail: () => null,
  ReasoningDetail: () => null,
}));

vi.mock("@/contexts/SubagentInlineContext", () => ({
  useSubagentInline: () => ({ showInline: false }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));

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

import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

afterEach(() => cleanup());

function renderReply(text: string, custom: Record<string, unknown>) {
  testState.message = {
    id: "reply-1",
    content: [{ type: "text", text }],
    createdAt: new Date("2026-03-01T10:00:05Z"),
    isLast: true,
    status: { type: "complete" },
    metadata: { custom },
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantMessage />
    </MemoryRouter>,
  );
}

const POSTED = { agentId: "main", provider: "player-one", model: "gateway-injected" };

describe("a scheduled task's post in its chat", () => {
  it("is the agent's message, with the task named and linked beside the agent", () => {
    const { container } = renderReply("Three things need you today.", {
      ...POSTED,
      scheduledTask: { jobId: "job-1", jobName: "Morning triage", status: "ok" },
    });

    expect(screen.getByText("Three things need you today.")).toBeTruthy();
    expect(screen.getAllByText("Mai").length).toBeGreaterThan(0);
    expect(container.querySelector("img[src='/mai.png']")).not.toBeNull();
    const tags = screen.getAllByTestId("scheduled-task-tag");
    expect(tags[0]?.textContent).toBe("Scheduled task·Morning triage");
    expect(tags[0]?.getAttribute("href")).toBe("/cron/job-1");
    // The row has no model of its own: the footer does not name the writer.
    expect(screen.queryByText(/gateway-injected/)).toBeNull();
  });

  it("marks a failed run's line as the task's failure", () => {
    renderReply('"Morning triage" did not finish: it ran out of time at its 600s limit.', {
      ...POSTED,
      scheduledTask: { jobId: "job-1", jobName: "Morning triage", status: "error" },
    });
    expect(screen.getAllByTestId("scheduled-task-tag")[0]?.getAttribute("title")).toBe(
      'Scheduled task "Morning triage" did not finish',
    );
  });

  it("stays its own message after the agent's reply, carrying the task, through the converter", () => {
    const assistants = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Every morning, triage my inbox.", __playerOne: { id: "r1", seq: 1 } },
        {
          role: "assistant",
          content: [{ type: "text", text: "Done: every morning at 8." }],
          provider: "anthropic",
          model: "claude-opus-5-5",
          __playerOne: { id: "r2", seq: 2 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Three things need you today." }],
          ...POSTED,
          playerOneScheduledTask: { jobId: "job-1", jobName: "Morning triage", runAtMs: 1, status: "ok" },
          __playerOne: { id: "r3", seq: 3 },
        },
      ]),
    ).filter((message) => message.role === "assistant");

    expect(assistants).toHaveLength(2);
    expect(assistants[0]?.metadata?.custom?.scheduledTask).toBeUndefined();
    expect(assistants[1]?.metadata?.custom?.scheduledTask).toEqual({
      jobId: "job-1",
      jobName: "Morning triage",
      status: "ok",
    });
  });
});
