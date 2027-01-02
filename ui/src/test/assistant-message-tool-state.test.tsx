/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { resetSequencesForTest } from "@/lib/progress-line-motion";
import { PROGRESS_IN_PROGRESS_GRACE_MS } from "@/lib/progress-queue";
import { CurrentReplyContext, LatestTodoCallsContext, OutboardAvatarsContext } from "@/components/assistant-ui/thread/contexts";
import { ReplyWaitingLabelContext } from "@/components/assistant-ui/thread/reply-waiting-label";
import { todoCallRenderKey } from "@/components/chat/todo-visibility";
import { ChatItemsProvider } from "@/components/chat-items/ChatItemsProvider";
import type { PanelsApi } from "@/components/panels/usePanels";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
  threadIsRunning: true,
  gatewayStatus: "connected",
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

vi.mock("@assistant-ui/store", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = testState.subscribe.bind(testState);
  return {
    useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) => {
      const message = useSyncExternalStore(subscribe, () => testState.message);
      return selector({ thread: { isRunning: testState.threadIsRunning }, message });
    },
  };
});

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:aa:test" }),
  // The progress line stands down while a compaction runs; nothing here compacts.
  useChatIsCompacting: () => false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: testState.gatewayStatus, error: null }),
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

vi.mock("@/components/ui-cards/chat/UiCardEntry", () => ({
  UiCardEntry: () => <div data-testid="ui-card" />,
  readUiId: (result: unknown) => (result as { uiId?: string } | null)?.uiId ?? null,
}));

vi.mock("@/components/chat/AudioMessagePart", () => ({
  AudioMessagePart: () => null,
}));

vi.mock("@/components/chat/TodoCard", async () => {
  const { useLayoutEffect } = await import("react");
  let emptyReports = 0;
  return {
    TodoCard: ({
      result,
      live,
      list,
      onConfirmedEmpty,
      action,
    }: {
      result?: { items?: unknown[] };
      live?: boolean;
      list?: string;
      onConfirmedEmpty?: () => void;
      action?: ReactNode;
    }) => {
      const confirmedEmpty = Array.isArray(result?.items) && result.items.length === 0;
      useLayoutEffect(() => {
        if (!confirmedEmpty) return;
        // Lists that bring each other back would report for ever: fail rather than hang.
        emptyReports += 1;
        if (emptyReports > 50) throw new Error("empty to-do lists keep coming back");
        onConfirmedEmpty?.();
      }, [confirmedEmpty, onConfirmedEmpty]);
      return confirmedEmpty ? null : <div data-testid="todo-card" data-live={String(live)} data-list={list}>{action}</div>;
    },
  };
});

vi.mock("@/components/assistant-ui/thread/activity", () => ({
  CliConsole: () => <div data-testid="cli-console" />,
  UserPromptCardWrapper: () => null,
  ToolCallDetail: ({ label }: { label?: string }) => <div data-testid="tool-detail">{label}</div>,
  ReasoningDetail: ({ text }: { text: string }) => <div data-testid="reasoning-detail">{text}</div>,
}));

vi.mock("@/components/assistant-ui/thread/disclosure", async () => {
  const actual = await vi.importActual<typeof import("@/components/assistant-ui/thread/disclosure")>(
    "@/components/assistant-ui/thread/disclosure",
  );
  return { ...actual, ArtifactStreamingIndicator: () => null };
});

vi.mock("@/contexts/SubagentInlineContext", () => ({
  useSubagentInline: () => ({ showInline: false }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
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
    // Distinct per test: the log's open state is remembered by message id.
    id: `assistant-running-${result === undefined ? "live" : "done"}`,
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

function currentProgressLabel(): string | null {
  const line = screen.queryByTestId("progress-line");
  const words = line?.querySelector(".progress-line__words");
  if (!words) return null;
  // The words without the open-the-log mark appended after them.
  return Array.from(words.childNodes)
    .filter((node) => !(node instanceof HTMLElement && node.classList.contains("progress-line__mark")))
    .map((node) => node.textContent ?? "")
    .join("");
}

describe("assistant tool activity hand-off", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    resetSequencesForTest();
  });

  it("says Thinking on the progress line once a tool has completed and the run goes on", () => {
    renderRunningToolMessage({ ok: true });

    expect(currentProgressLabel()).toBe("Thinking");
    expect(screen.queryByRole("region", { name: "What's happening" })).not.toBeInTheDocument();
    expect(screen.queryByText(/waiting for model/i)).not.toBeInTheDocument();
  });

  it("names a genuinely running tool on the progress line, and the line opens the log", () => {
    renderRunningToolMessage();

    expect(currentProgressLabel()).toBe("Searching memory · status");
    expect(screen.queryByRole("region", { name: "What's happening" })).not.toBeInTheDocument();
    act(() => {
      screen.getByRole("button", { name: "Show what's happening" }).click();
    });
    expect(screen.getByRole("region", { name: "What's happening" })).toHaveTextContent("Searching memory · status");
    // With the log open the line is hidden (the log is live and ahead of it)
    // and its slot folds away, so the log sits where the line was.
    expect(screen.getByTestId("progress-line")).toHaveClass("invisible");
    expect(document.querySelector('[data-progress-slot="folded"]')).not.toBeNull();
    act(() => {
      screen.getByRole("button", { name: "Hide what's happening" }).click();
    });
    expect(screen.getByTestId("progress-line")).not.toHaveClass("invisible");
    expect(document.querySelector('[data-progress-slot="open"]')).not.toBeNull();
  });

  it("closes the progress line the moment the answer starts streaming", () => {
    testState.message = {
      id: "assistant-streaming",
      content: [
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "context_search",
          args: { query: "status" },
          result: { ok: true },
        },
        {
          type: "text",
          text: "Here is what I found: the status page lists three open incidents, two of them from this morning, and the third one has been quiet since last week.",
        },
      ],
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

    expect(screen.getByText(/Here is what I found/)).toBeInTheDocument();
    expect(screen.queryByTestId("progress-line")).not.toBeInTheDocument();
    // The footer settles at the same moment: the steps toggle is there,
    // the actions menu waits for the run to end.
    expect(screen.getByRole("button", { name: "Show what happened (1 step)" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
  });

  it("keeps the line on a reply the thread still calls current, even when it is not the last message", () => {
    testState.message = {
      id: "assistant-current",
      content: [{
        type: "tool-call",
        toolCallId: "load-1",
        toolName: "tools_load",
        args: { tools: ["job_create"] },
        result: { status: "ok", loaded: ["job_create"], toolsets: [] },
      }],
      createdAt: new Date("2026-07-14T15:42:05Z"),
      // A runtime continuation row sits after it, so it is not last and has
      // no running status of its own.
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <CurrentReplyContext.Provider value="assistant-current">
          <AssistantMessage />
        </CurrentReplyContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("progress-line")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /what happened \(/i })).not.toBeInTheDocument();
  });

  it("settles into a footer toggle that opens the log of what happened", () => {
    testState.threadIsRunning = false;
    testState.message = {
      id: "assistant-settled",
      content: [
        { type: "text", text: "[*] Checking memory\nHere is the answer." },
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "context_search",
          args: { query: "status" },
          result: { ok: true },
        },
      ],
      createdAt: new Date("2026-07-14T15:42:05Z"),
      isLast: true,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );

    // The note is a step, not prose.
    expect(screen.getByText("Here is the answer.")).toBeInTheDocument();
    expect(screen.queryByText(/\[\*\]/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("progress-line")).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "Show what happened (2 steps)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    // The toggle reads after the time, before the model and usage (operator,
    // 2026-09-04); the actions menu closes the row.
    const actions = screen.getByRole("button", { name: "Message actions" });
    expect(toggle.parentElement).toBe(actions.parentElement);
    expect(toggle.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => {
      toggle.click();
    });
    expect(screen.getByRole("button", { name: "Hide what happened (2 steps)" })).toHaveAttribute("aria-expanded", "true");
    const log = screen.getByRole("region", { name: "What happened" });
    expect(log).toHaveTextContent("Checking memory");
    expect(screen.getByRole("button", { name: /Searching memory · status/ })).toBeInTheDocument();

    // The panel's own header closes it too.
    act(() => {
      screen.getByRole("button", { name: "Hide what happened" }).click();
    });
    expect(screen.getByRole("button", { name: "Show what happened (2 steps)" })).toHaveAttribute("aria-expanded", "false");
  });

  it("still shows a card for a reply made only of steps", () => {
    testState.threadIsRunning = false;
    testState.message = {
      id: "assistant-steps-only",
      content: [{
        type: "tool-call",
        toolCallId: "load-1",
        toolName: "tools_load",
        args: { tools: ["job_create"] },
        result: { status: "ok", loaded: ["job_create"], toolsets: [] },
      }],
      createdAt: new Date("2026-07-14T15:42:05Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );

    expect(screen.getByRole("button", { name: "Show what happened (1 step)" })).toBeInTheDocument();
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
    const line = screen.getByTestId("progress-line");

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
    expect(screen.getByTestId("progress-line")).toBe(line);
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
        <LatestTodoCallsContext.Provider value={new Set([oldKey])}>
          <AssistantMessage />
        </LatestTodoCallsContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("todo-card")).toBeInTheDocument();

    rerender(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LatestTodoCallsContext.Provider value={new Set([newerKey])}>
          <AssistantMessage />
        </LatestTodoCallsContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("todo-card")).not.toBeInTheDocument();
    expect(screen.queryByAltText("Mai")).not.toBeInTheDocument();
  });

  it("tells the todo list the agent is working while the thread runs, even from an earlier message, and not once it settles", () => {
    testState.message = {
      id: "assistant-earlier",
      content: [{
        type: "tool-call",
        toolCallId: "todo-earlier",
        toolName: "todo",
        args: { action: "edit" },
        result: {
          status: "ok",
          revision: 2,
          items: [{ id: "task-1", text: "Install the password manager", status: "in_progress" }],
        },
      }],
      createdAt: new Date("2026-07-30T21:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };
    const key = todoCallRenderKey("assistant-earlier", "todo-earlier", 0);
    const tree = () => (
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LatestTodoCallsContext.Provider value={new Set([key])}>
          <AssistantMessage />
        </LatestTodoCallsContext.Provider>
      </MemoryRouter>
    );

    testState.threadIsRunning = true;
    const { rerender } = render(tree());
    expect(screen.getByTestId("todo-card")).toHaveAttribute("data-live", "true");

    testState.threadIsRunning = false;
    act(() => testState.emitMessageChange());
    rerender(tree());
    expect(screen.getByTestId("todo-card")).toHaveAttribute("data-live", "false");
  });

  it("draws each named list in a reply, drops only the one that is empty, and never draws a hidden one", () => {
    const call = (toolCallId: string, result: unknown) => ({
      type: "tool-call",
      toolCallId,
      toolName: "todo",
      args: { action: "edit", list: "as the call spelled it" },
      result,
    });
    const items = [{ id: "a", text: "Book the pitch", status: "pending" }];
    testState.message = {
      id: "assistant-lists",
      content: [
        call("market", { status: "ok", list: "Winter market stall", revision: 1, items }),
        call("empty", { status: "ok", list: "Cleared", revision: 2, items: [] }),
        call("own", { status: "ok", hiddenList: { list: "Stall checks", revision: 1, items } }),
        call("deliveries", { status: "ok", list: "Saturday deliveries", revision: 1, items }),
      ],
      createdAt: new Date("2026-07-30T21:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };
    const keys = ["market", "empty", "own", "deliveries"].map((id, index) =>
      todoCallRenderKey("assistant-lists", id, index),
    );
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LatestTodoCallsContext.Provider value={new Set(keys)}>
          <AssistantMessage />
        </LatestTodoCallsContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.getAllByTestId("todo-card").map((card) => card.getAttribute("data-list"))).toEqual([
      "Winter market stall",
      "Saturday deliveries",
    ]);
  });

  it("hides a reply whose two lists are both empty: the second to say so does not bring back the first", () => {
    const empty = (toolCallId: string, list: string) => ({
      type: "tool-call",
      toolCallId,
      toolName: "todo",
      args: { action: "edit", list },
      result: { status: "ok", list, revision: 2, items: [] },
    });
    testState.message = {
      id: "assistant-two-empty",
      content: [empty("one", "Winter market stall"), empty("two", "Saturday deliveries")],
      createdAt: new Date("2026-07-30T21:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };
    const keys = ["one", "two"].map((id, index) => todoCallRenderKey("assistant-two-empty", id, index));
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LatestTodoCallsContext.Provider value={new Set(keys)}>
          <AssistantMessage />
        </LatestTodoCallsContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.queryByAltText("Mai")).not.toBeInTheDocument();
  });

  it("moves a list from the very call it is drawn at, where its line then stays", async () => {
    testState.message = {
      id: "assistant-moves",
      content: [{ type: "tool-call", toolCallId: "todo-moved", toolName: "todo", args: { action: "edit" }, result: { status: "ok", revision: 1, items: [{ id: "a", text: "Book the pitch", status: "pending" }] } }],
      createdAt: new Date("2026-07-30T21:00:00Z"),
      isLast: false,
      status: { type: "complete" },
      metadata: { custom: { agentId: "main" } },
    };
    const open = vi.fn(async () => ({ ok: true }));
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <ChatItemsProvider
          sessionKey="agent:main:aa:test"
          panels={{ state: { tabs: [], activeTabId: null, rev: 1 }, loaded: true, open } as unknown as PanelsApi}
          showsTabs
          readOnly={false}
        >
          <LatestTodoCallsContext.Provider value={new Set([todoCallRenderKey("assistant-moves", "todo-moved", 0)])}>
            <AssistantMessage />
          </LatestTodoCallsContext.Provider>
        </ChatItemsProvider>
      </MemoryRouter>,
    );
    const icon = screen.getByRole("button", { name: "Show To-do somewhere else" });
    icon.focus();
    fireEvent.keyDown(icon, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Beside the chat" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith({ kind: "todo", title: "To-do", source: { from: "todo-moved" } }));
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
        <LatestTodoCallsContext.Provider value={new Set([emptyKey])}>
          <AssistantMessage />
        </LatestTodoCallsContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("todo-card")).not.toBeInTheDocument();
    expect(screen.queryByAltText("Mai")).not.toBeInTheDocument();
  });
});

describe("a gateway interruption mid-run", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  it("says Gateway interrupted on the line while the socket is down", () => {
    testState.gatewayStatus = "reconnecting";
    renderRunningToolMessage();

    expect(currentProgressLabel()).toBe("Gateway interrupted");
    const words = screen.getByTestId("progress-line").querySelector(".progress-line__words");
    expect(words).toHaveClass("text-destructive");
    // Never a step of the record: the live log shows it only as its tail row.
    act(() => {
      screen.getByRole("button", { name: "Show what's happening" }).click();
    });
    const log = screen.getByRole("region", { name: "What's happening" });
    expect(log.querySelector('[data-progress-tail="tail:interrupted"]')).toHaveTextContent("Gateway interrupted");
    expect(log.querySelectorAll("[data-progress-tail]")).toHaveLength(1);
  });

  it("shows nothing of the sort once the reply has settled", () => {
    testState.gatewayStatus = "reconnecting";
    testState.threadIsRunning = false;
    renderRunningToolMessage({ ok: true });

    expect(screen.queryByTestId("progress-line")).not.toBeInTheDocument();
    expect(screen.queryByText("Gateway interrupted")).not.toBeInTheDocument();
  });
});

describe("a finished answer while the run goes on", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function renderAnsweredMessage(liveTail: boolean) {
    testState.message = {
      id: `assistant-answered-${liveTail ? "live" : "durable"}`,
      content: [
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "context_search",
          args: { query: "status" },
          result: { ok: true },
        },
        { type: "text", text: "Triage complete on 20 of 49 unread. The rest can wait for the morning." },
      ],
      createdAt: new Date("2026-07-14T15:42:05Z"),
      isLast: true,
      status: { type: "running" },
      metadata: { custom: { agentId: "main", ...(liveTail ? { liveTail: true } : {}) } },
    };
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );
  }

  it("keeps the line closed while the answer is the live overlay's", () => {
    renderAnsweredMessage(true);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByTestId("progress-line")).not.toBeInTheDocument();
  });

  it("says In progress after a grace once the answer is durable and the run has not ended", () => {
    renderAnsweredMessage(false);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_IN_PROGRESS_GRACE_MS - 1);
    });
    expect(screen.queryByTestId("progress-line")).not.toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(currentProgressLabel()).toBe("In progress");
    // Never a step of the record: in the live log only as its tail row.
    expect(document.querySelector('[data-progress-tail="tail:in-progress"]')).toHaveTextContent("In progress");
  });

  it("never flashes it when the run ends within the grace", () => {
    renderAnsweredMessage(false);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    testState.threadIsRunning = false;
    act(() => {
      // A fresh snapshot, so the store re-renders the card with the run over.
      testState.message = { ...testState.message };
      testState.emitMessageChange();
      vi.advanceTimersByTime(PROGRESS_IN_PROGRESS_GRACE_MS);
    });
    expect(screen.queryByTestId("progress-line")).not.toBeInTheDocument();
  });
});

describe("a rule between the messages of one reply", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = false;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  function renderParts(parts: Record<string, unknown>[], id: string) {
    testState.message = {
      id,
      content: parts,
      createdAt: new Date("2026-07-14T15:42:05Z"),
      isLast: true,
      status: { type: "complete", reason: "stop" },
      metadata: { custom: { agentId: "main" } },
    };
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );
  }

  const search = (toolCallId: string, extra: Record<string, unknown> = {}) => ({
    type: "tool-call",
    toolCallId,
    toolName: "context_search",
    args: { query: "status" },
    result: { ok: true },
    ...extra,
  });

  it("draws one light rule before the next visible content of a further message", () => {
    renderParts(
      [
        { type: "text", text: "Hey Frank." },
        search("tool-1", { messageStart: true }),
        { type: "text", text: "Here is what I found.", messageStart: true },
      ],
      "assistant-two-messages",
    );
    expect(screen.getAllByRole("separator")).toHaveLength(1);
  });

  it("draws none under a card: the words after it run on as part of the reply (DECISIONS 47)", () => {
    renderParts(
      [
        { type: "text", text: "Three good options with a table tonight." },
        { type: "tool-call", toolCallId: "card-1", toolName: "ui_show", args: { title: "Tables tonight", components: [] }, result: { ok: true, uiId: "ui_1" } },
        { type: "text", text: "All three can take four at 19:30.", messageStart: true },
        search("tool-2", { messageStart: true }),
        { type: "text", text: "Booked.", messageStart: true },
      ],
      "assistant-card-then-words",
    );
    expect(screen.getByTestId("ui-card")).toBeInTheDocument();
    // The message after the card runs on; a later message after words still gets its rule.
    expect(screen.getAllByRole("separator")).toHaveLength(1);
  });

  it("draws none for a reply of one message, nor before a message of steps alone", () => {
    renderParts(
      [{ type: "text", text: "Hey Frank." }, search("tool-1"), search("tool-2", { messageStart: true })],
      "assistant-one-message",
    );
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
  });
});

describe("the avatar when the thread has no room outside the column", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = false;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  function renderSettled(room: boolean) {
    testState.message = {
      id: `assistant-room-${room}`,
      content: [{ type: "text", text: "Hey Frank." }],
      createdAt: new Date("2026-07-14T15:42:05Z"),
      isLast: true,
      status: { type: "complete", reason: "stop" },
      metadata: { custom: { agentId: "main" } },
    };
    return render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <OutboardAvatarsContext.Provider value={room}>
          <AssistantMessage />
        </OutboardAvatarsContext.Provider>
      </MemoryRouter>,
    );
  }

  it("keeps the outboard avatar and the desktop name while there is room", () => {
    const { container } = renderSettled(true);
    expect(container.querySelector("button.-ml-11")).not.toBeNull();
    const header = screen.getAllByText("Mai")[0].closest("div");
    expect(header).toHaveClass("md:hidden");
  });

  it("moves the avatar into the header row when there is none, at every window size", () => {
    const { container } = renderSettled(false);
    expect(container.querySelector("button.-ml-11")).toBeNull();
    const header = screen.getAllByText("Mai")[0].closest("div");
    expect(header).not.toHaveClass("md:hidden");
    expect(header?.querySelector("img")).not.toBeNull();
  });
});

describe("the colour of the thing a step names", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  it("colours the file on the line by kind and the same words in the log", () => {
    testState.message = {
      id: "assistant-coloured-hint",
      content: [
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "workspace_read_file",
          args: { path: "docs/notes.md" },
        },
      ],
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
    expect(currentProgressLabel()).toBe("Reading file · notes.md");
    const line = screen.getByTestId("progress-line");
    const hintLetters = line.querySelectorAll('.progress-line__letter[data-hint="file"]');
    expect(Array.from(hintLetters).map((letter) => letter.textContent).join("")).toBe("notes.md");
    expect(line.querySelector('.progress-line__letter:not([data-hint])')?.textContent).toBe("R");
    act(() => {
      screen.getByRole("button", { name: "Show what's happening" }).click();
    });
    const log = screen.getByRole("region", { name: "What's happening" });
    expect(log.querySelector('[data-hint="file"]')).toHaveTextContent("notes.md");
  });
});

describe("a reply that has just started", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  it("is the avatar with the line beside it and no name, until content arrives", () => {
    testState.message = {
      id: "assistant-starting",
      content: [
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "context_search",
          args: { query: "status" },
        },
      ],
      createdAt: new Date("2026-07-14T15:42:05Z"),
      isLast: true,
      status: { type: "running" },
      metadata: { custom: { agentId: "main" } },
    };
    const { container } = render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-reply-starting]")).not.toBeNull();
    expect(screen.queryByText("Mai")).not.toBeInTheDocument();
    expect(currentProgressLabel()).toBe("Searching memory · status");
    // A note is a step, not content: still starting.
    act(() => {
      testState.message = {
        ...testState.message,
        content: [...(testState.message?.content as unknown[]), { type: "text", text: "[*] Reading what came back" }],
      };
      testState.emitMessageChange();
    });
    expect(container.querySelector("[data-reply-starting]")).not.toBeNull();
    // The first prose: the name appears, the line moves to the footer, the words go on.
    act(() => {
      testState.message = {
        ...testState.message,
        content: [
          ...(testState.message?.content as unknown[]).slice(0, 1),
          { type: "tool-call", toolCallId: "tool-2", toolName: "context_search", args: { query: "again" } },
          { type: "text", text: "Here is what I found so far." },
          { type: "tool-call", toolCallId: "tool-3", toolName: "context_search", args: { query: "more" } },
        ],
      };
      testState.emitMessageChange();
    });
    expect(container.querySelector("[data-reply-starting]")).toBeNull();
    expect(screen.getAllByText("Mai").length).toBeGreaterThan(0);
    expect(screen.getByTestId("progress-line")).toBeInTheDocument();
  });
});

describe("the log before the first step", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  it("opens from the first Thinking, empty, and says Thinking", () => {
    testState.message = {
      id: "assistant-thinking-only",
      content: [],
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
    expect(currentProgressLabel()).toBe("Thinking");
    act(() => {
      screen.getByRole("button", { name: "Show what's happening" }).click();
    });
    const log = screen.getByRole("region", { name: "What's happening" });
    expect(log).toHaveTextContent("Thinking");
    expect(log).not.toHaveTextContent("steps");
  });
});

describe("an Inbox entry's reply that waits its turn", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  const emptyRunning = (id: string) => ({
    id,
    content: [],
    createdAt: new Date("2026-12-17T15:21:07Z"),
    isLast: true,
    status: { type: "running" },
    metadata: { custom: { agentId: "main" } },
  });
  const renderIn = (label: string | null | undefined) =>
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        {label === undefined ? (
          <AssistantMessage />
        ) : (
          <ReplyWaitingLabelContext.Provider value={label}>
            <AssistantMessage />
          </ReplyWaitingLabelContext.Provider>
        )}
      </MemoryRouter>,
    );

  it("leaves a chat's line as it was: an empty running reply says Thinking, with no waiting words around it", () => {
    testState.message = emptyRunning("assistant-chat-thinking");
    const { unmount } = renderIn(undefined);
    expect(currentProgressLabel()).toBe("Thinking");
    unmount();
    resetSequencesForTest();
    testState.message = emptyRunning("assistant-chat-thinking-null");
    renderIn(null);
    expect(currentProgressLabel()).toBe("Thinking");
  });

  it("says Waiting its turn while the entry's reply waits behind the agent's other work", () => {
    testState.message = emptyRunning("assistant-entry-waiting");
    renderIn("Waiting its turn");
    expect(currentProgressLabel()).toBe("Waiting its turn");
  });

  it("names the step once the reply's run is at work, waiting words or not", () => {
    testState.message = {
      ...emptyRunning("assistant-entry-step"),
      content: [{ type: "tool-call", toolCallId: "tool-1", toolName: "context_search", args: { query: "status" } }],
    };
    renderIn("Waiting its turn");
    expect(currentProgressLabel()).toBe("Searching memory · status");
  });
});

describe("the live log while the answer streams", () => {
  beforeEach(() => {
    testState.message = null;
    testState.threadIsRunning = true;
    testState.gatewayStatus = "connected";
    resetSequencesForTest();
  });

  it("ends with Writing while the answer is arriving, and drops it once settled", () => {
    testState.message = {
      id: "assistant-writing-log",
      content: [
        { type: "tool-call", toolCallId: "tool-1", toolName: "context_search", args: { query: "status" }, result: { ok: true } },
        { type: "text", text: "Here is what I found so far, and there is more to come." },
      ],
      createdAt: new Date("2026-07-14T15:42:05Z"),
      isLast: true,
      status: { type: "running" },
      metadata: { custom: { agentId: "main", liveTail: true } },
    };
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AssistantMessage />
      </MemoryRouter>,
    );
    // The line is closed while the answer streams; the footer toggle opens the log.
    act(() => {
      screen.getByRole("button", { name: /Show what happened/ }).click();
    });
    const log = screen.getByRole("region", { name: "What's happening" });
    expect(log.querySelector('[data-progress-tail="tail:writing"]')).toHaveTextContent("Writing");
    testState.threadIsRunning = false;
    act(() => {
      testState.message = { ...testState.message };
      testState.emitMessageChange();
    });
    expect(screen.getByRole("region", { name: "What happened" }).querySelector("[data-progress-tail]")).toBeNull();
  });
});
