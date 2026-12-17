import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  removeQueuedMessage: vi.fn(),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedMessages: mocks.queuedMessages,
    removeQueuedMessage: mocks.removeQueuedMessage,
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    isQueuePaused: false,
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
    select({ thread: { isRunning: true } }),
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
 * The queue panel's Remove on rows delivering into the running reply (#20):
 * open until the agent has read the message, then closed and saying so.
 */
describe("the queue panel's Remove on delivering messages", () => {
  beforeEach(() => {
    mocks.removeQueuedMessage.mockClear();
  });

  it("offers Remove on a message delivering into the running reply", () => {
    mocks.queuedMessages = [message("delivering-row", "change of plan", { status: "delivering" })];
    render(<QueuedMessagesPanel />);

    const remove = screen.getByTitle("Remove before the agent reads it");
    expect(remove).toBeEnabled();
    expect(screen.getByText("Delivering…")).toBeInTheDocument();
    fireEvent.click(remove);
    expect(mocks.removeQueuedMessage).toHaveBeenCalledWith("delivering-row");
  });

  it("says a message held by the running reply joins at its next pause, in grey, and keeps Remove open", () => {
    mocks.queuedMessages = [
      message("steered-row", "make the kiln a character", { status: "delivering", state: "steered" }),
      message("handing-row", "and give it a name", { status: "delivering", state: "delivering" }),
    ];
    render(<QueuedMessagesPanel />);

    const joins = screen.getByText("Joins at next pause");
    expect(joins).toHaveAttribute("title", "Queued safely. It joins this reply at its next pause.");
    expect(joins.className).not.toMatch(/amber/);
    expect(screen.getByText("Queued safely. It joins this reply at its next pause.")).toHaveClass("sr-only");
    // A message only being handed over still says so; it is not yet held by the reply.
    expect(screen.getAllByText("Delivering…")).toHaveLength(1);
    expect(screen.getAllByTitle("Remove before the agent reads it")).toHaveLength(2);
  });

  it("says Read, not that it joins at the next pause, once the reply has read a held message", () => {
    mocks.queuedMessages = [message("read-steer", "already taken in", { status: "delivering", state: "steered", agentRead: true })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Read")).toBeInTheDocument();
    expect(screen.queryByText("Joins at next pause")).toBeNull();
  });

  it("shows a message the agent has read as Read, with Remove closed", () => {
    mocks.queuedMessages = [
      message("read-row", "already read", { status: "delivering", agentRead: true }),
      message("waiting-row", "still waiting"),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Read")).toBeInTheDocument();
    const closed = screen.getByTitle("The agent has already read this");
    expect(closed).toBeDisabled();
    fireEvent.click(closed);
    expect(mocks.removeQueuedMessage).not.toHaveBeenCalled();
    // The message still waiting in the queue keeps its ordinary Remove.
    expect(screen.getByTitle("Remove")).toBeEnabled();
  });
});
