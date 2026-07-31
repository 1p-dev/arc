/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { LatestTodoCallContext } from "@/components/assistant-ui/thread/contexts";
import { todoCallRenderKey } from "@/components/chat/todo-visibility";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
  threadIsRunning: true,
  listeners: new Set<() => void>(),
  emitMessageChange() {
    for (const listener of this.listeners) listener();
  },
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  },
}));

vi.mock("@assistant-ui/react", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    MessagePrimitive: {
      Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    },
    useMessage: () => useSyncExternalStore(
      testState.subscribe.bind(testState),
      () => testState.message,
    ),
  };
});

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: testState.threadIsRunning } }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main" }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mai" }],
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: () => "/mai.png",
  handleAvatarError: vi.fn(),
}));

vi.mock("@/lib/avatarPop", () => ({
  avatarPopClass: () => "",
}));

vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => null,
  extractTeammateReplyFromToolResult: () => null,
}));

vi.mock("@/components/chat/AudioMessagePart", () => ({
  AudioMessagePart: () => null,
}));

vi.mock("@/components/chat/TodoCard", async () => {
  const { useLayoutEffect } = await import("react");
  return {
    TodoCard: ({
      result,
      onConfirmedEmpty,
    }: {
      result?: { items?: unknown[] };
      onConfirmedEmpty?: () => void;
    }) => {
      const confirmedEmpty = Array.isArray(result?.items) && result.items.length === 0;
      useLayoutEffect(() => {
        if (confirmedEmpty) onConfirmedEmpty?.();
      }, [confirmedEmpty, onConfirmedEmpty]);
      return confirmedEmpty ? null : <div data-testid="todo-card" />;
    },
  };
});

vi.mock("@/components/assistant-ui/thread/activity", () => ({
  ActivityGroup: ({ isActive }: { isActive: boolean }) => (
    <div data-testid="activity-group" data-active={String(isActive)} />
  ),
  UserPromptCardWrapper: () => null,
}));

vi.mock("@/components/assistant-ui/thread/disclosure", () => ({
  ArtifactStreamingIndicator: () => null,
}));

vi.mock("@/components/assistant-ui/thread/message-parts", () => ({
  MessageCopyButton: ({ text, className }: { text: string; className?: string }) =>
    text ? <button type="button" aria-label="Copy message" className={className} /> : null,
  MessageOverflowMenu: () => <button type="button">Message actions</button>,
  MessageTime: () => null,
  UserFilePart: () => null,
  UserImagePart: () => null,
}));

vi.mock("@/components/assistant-ui/thread/smart-text", () => ({
  SmartText: ({ text }: { text: string }) => <span>{text}</span>,
}));

function renderRunningToolMessage(result?: unknown) {
  testState.message = {
    content: [{
      type: "tool-call",
      toolCallId: "tool-1",
      toolName: "context_search",
      args: { query: "status" },
      ...(result === undefined ? {} : { result }),
    }],
    createdAt: new Date("2026-07-14T15:42:05Z"),
    isLast: true,
    status: { type: "running" },
    metadata: { custom: { agentId: "main" } },
  };

  render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantMessage />
    </MemoryRouter>,
  );
}

describe("assistant tool activity hand-off", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
  });

  it("settles a completed tool and moves progress to the reserved footer", () => {
    renderRunningToolMessage({ ok: true });

    expect(screen.getByTestId("activity-group")).toHaveAttribute("data-active", "false");
    expect(screen.getByRole("status", { name: "Thinking" })).toBeInTheDocument();
    expect(screen.queryByText(/waiting for model/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/waiting for model/i)).not.toBeInTheDocument();
  });

  it("keeps a genuinely running tool active and the footer loader hidden", () => {
    renderRunningToolMessage();

    expect(screen.getByTestId("activity-group")).toHaveAttribute("data-active", "true");
    expect(screen.queryByRole("status", { name: "Thinking" })).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Thinking", hidden: true })).toBeInTheDocument();
    expect(screen.queryByText(/waiting for model/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/waiting for model/i)).not.toBeInTheDocument();
  });

  it("keeps voice transcript and activity nodes mounted when the player is inserted", () => {
    const spokenText = "A short spoken answer.";
    testState.message = {
      content: [
        { type: "text", text: spokenText },
        {
          type: "tool-call",
          toolCallId: "audio-say-1",
          toolName: "audio_say",
          args: { text: spokenText },
        },
      ],
      createdAt: new Date("2026-07-15T10:00:00Z"),
      isLast: true,
      status: { type: "running" },
      metadata: { custom: { agentId: "main" } },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );

    const transcript = screen.getByText(spokenText);
    const activity = screen.getByTestId("activity-group");

    act(() => {
      testState.message = {
        ...testState.message,
        content: [
          {
            type: "tool-call",
            toolCallId: "audio-say-1",
            toolName: "audio_say",
            args: { text: spokenText },
            result: "ok",
          },
          {
            type: "text",
            text: '<audio data-audio-say-result="1" src="workspace://voice/audio/reply.mp3"></audio>',
          },
          { type: "text", text: spokenText },
        ],
      };
      testState.emitMessageChange();
    });

    expect(screen.getByText(spokenText)).toBe(transcript);
    expect(screen.getByTestId("activity-group")).toBe(activity);
  });

  it("places the mobile sender identity above the message body", () => {
    testState.message = {
      content: [{ type: "text", text: "A compact mobile reply." }],
      createdAt: new Date("2026-07-15T12:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );

    const [desktopAvatar, mobileAvatar] = screen.getAllByAltText("Mai");
    expect(desktopAvatar.parentElement).toHaveClass("hidden", "md:block");
    expect(mobileAvatar.parentElement?.parentElement).toHaveClass("md:hidden");
    expect(screen.getByText("A compact mobile reply.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy message" })).toHaveClass(
      "absolute",
      "right-0",
      "top-[10px]",
      "bg-transparent",
      "shadow-none",
    );
  });

  it("places message actions after cache and usage metadata", () => {
    testState.message = {
      content: [{ type: "text", text: "A measured reply." }],
      createdAt: new Date("2026-08-01T12:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: {
        custom: {
          agentId: "main",
          model: "anthropic/claude-opus-4-8",
          provider: "anthropic",
          usage: { input: 100, output: 50, cacheRead: 900 },
          usageAccounting: {
            version: 1,
            epoch: 0,
            sinceCompaction: { input: 100, output: 50, cacheRead: 900 },
          },
        },
      },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );

    const usage = screen.getByLabelText(/token usage:/i);
    const actions = screen.getByRole("button", { name: "Message actions" });
    expect(usage.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("unmounts an older todo card when a newer todo call becomes visible", () => {
    testState.message = {
      id: "assistant-old",
      content: [{
        type: "tool-call",
        toolCallId: "todo-old",
        toolName: "todo",
        args: { action: "view" },
        result: {
          status: "ok",
          revision: 1,
          items: [{ id: "task-1", text: "Keep this visible", status: "pending" }],
        },
      }],
      createdAt: new Date("2026-07-30T21:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };

    const oldKey = todoCallRenderKey("assistant-old", "todo-old", 0);
    const newerKey = todoCallRenderKey("assistant-new", "todo-new", 0);
    const { rerender } = render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LatestTodoCallContext.Provider value={oldKey}>
          <AssistantMessage />
        </LatestTodoCallContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("todo-card")).toBeInTheDocument();

    rerender(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LatestTodoCallContext.Provider value={newerKey}>
          <AssistantMessage />
        </LatestTodoCallContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("todo-card")).not.toBeInTheDocument();
    expect(screen.queryByAltText("Mai")).not.toBeInTheDocument();
  });

  it("hides the whole assistant message when the latest todo is confirmed empty", () => {
    testState.message = {
      id: "assistant-empty",
      content: [{
        type: "tool-call",
        toolCallId: "todo-empty",
        toolName: "todo",
        args: { action: "view" },
        result: { status: "ok", revision: 1, items: [] },
      }],
      createdAt: new Date("2026-07-30T21:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };

    const emptyKey = todoCallRenderKey("assistant-empty", "todo-empty", 0);
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LatestTodoCallContext.Provider value={emptyKey}>
          <AssistantMessage />
        </LatestTodoCallContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("todo-card")).not.toBeInTheDocument();
    expect(screen.queryByAltText("Mai")).not.toBeInTheDocument();
  });
});
