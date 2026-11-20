import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import { DELIVERY_RETRY_ISSUE } from "@/hooks/useChatQueueReconcile";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";
import type { QueuePauseReason } from "@/lib/chat-queue-storage";

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  isQueuePaused: false,
  queuePauseReason: null as QueuePauseReason | null,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedMessages: mocks.queuedMessages,
    removeQueuedMessage: vi.fn(),
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    isQueuePaused: mocks.isQueuePaused,
    queuePauseReason: mocks.queuePauseReason,
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    editingQueuedId: null,
    startEditingQueued: vi.fn(),
    sendNowFromQueue: vi.fn(),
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
  });

  it("reads Reconnecting, not Paused, while a send that got no answer holds the queue", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "transient";
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
    expect(screen.queryByText("Paused")).not.toBeInTheDocument();
  });

  it.each(["user", "needs-person"] as const)("reads Paused while the queue is held for the person (%s)", (reason) => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = reason;
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.queryByText("Reconnecting")).not.toBeInTheDocument();
  });

  it("shows a message being sent again as delivering, with its note, not as held for the next turn", () => {
    mocks.queuedMessages = [
      message("resent-row", "unconfirmed", { status: "delivering", deliveryIssue: DELIVERY_RETRY_ISSUE }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByRole("status")).toHaveTextContent(DELIVERY_RETRY_ISSUE);
    expect(screen.getByText("Delivering…")).toBeInTheDocument();
    expect(screen.queryByText("Next turn")).not.toBeInTheDocument();
  });
});
