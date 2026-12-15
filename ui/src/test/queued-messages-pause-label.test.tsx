import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";
import type { QueuePauseReason } from "@/lib/server-composer-queue";

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  isQueuePaused: false,
  queuePauseReason: null as QueuePauseReason | null,
  isQueueReconnecting: false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedMessages: mocks.queuedMessages,
    removeQueuedMessage: vi.fn(),
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    isQueuePaused: mocks.isQueuePaused,
    queuePauseReason: mocks.queuePauseReason,
    isQueueReconnecting: mocks.isQueueReconnecting,
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    editingQueuedId: null,
    startEditingQueued: vi.fn(),
  }),
}));
vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModel: () => ({ revertQueuedModel: vi.fn() }),
}));
vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({ composer: () => ({ getState: () => ({ text: "" }), setText: vi.fn() }) }),
  useAuiState: (select: (state: { thread: { isRunning: boolean } }) => unknown) =>
    select({ thread: { isRunning: false } }),
}));

function message(id: string, text: string, extra: Partial<Extract<QueuedChatMessagePreview, { kind: "message" }>> = {}) {
  return {
    kind: "message" as const,
    id,
    preview: { role: "user", content: text },
    ...extra,
  } as QueuedChatMessagePreview;
}

/**
 * The queue header says why the queue is held: a lost connection or a timeout
 * mends itself (Reconnecting), Stop and anything that needs the person wait
 * for Resume (Paused).
 */
describe("the queue panel's hold label", () => {
  beforeEach(() => {
    mocks.queuedMessages = [message("waiting-row", "send me later")];
    mocks.isQueuePaused = false;
    mocks.queuePauseReason = null;
    mocks.isQueueReconnecting = false;
  });

  it("reads Reconnecting, not Paused, while the connection is down", () => {
    mocks.isQueueReconnecting = true;
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
    expect(screen.queryByText("Paused")).not.toBeInTheDocument();
  });

  it.each(["user", "error"] as const)("reads Paused while the server holds the queue (%s)", (reason) => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = reason;
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.queryByText("Reconnecting")).not.toBeInTheDocument();
  });

  it("shows a next-turn server row as Next turn with its reason", () => {
    const issue = "This chat is tidying its context, so your message will be sent next.";
    mocks.queuedMessages = [
      message("next-turn-row", "wait for next turn", {
        state: "next_turn",
        editable: true,
        deliveryIssue: issue,
      }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByRole("status")).toHaveTextContent(issue);
    expect(screen.getByText("Next turn")).toBeInTheDocument();
  });
});
