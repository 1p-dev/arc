import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  removeQueuedMessage: vi.fn(),
  isCompacting: false,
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
  useChatIsCompacting: () => mocks.isCompacting,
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
    mocks.isCompacting = false;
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
    const pauseNote = "Queued safely. It joins this reply at its next pause. To have it sooner, press Stop, then Run now.";
    const turnNote = "Queued safely. It goes in as soon as the agent can take it.";
    mocks.queuedMessages = [
      message("steered-row", "make the kiln a character", { status: "delivering", state: "steered" }),
      message("handing-row", "and give it a name", { status: "delivering", state: "delivering" }),
    ];
    render(<QueuedMessagesPanel />);

    const joins = screen.getByText("Joins at next pause");
    expect(joins).toHaveAttribute("title", pauseNote);
    expect(joins.className).not.toMatch(/amber/);
    expect(screen.getByText(pauseNote)).toHaveClass("sr-only");
    // Handed on while the reply runs, but not in yet: it waits its turn, and never claims to be delivering.
    const waiting = screen.getByText("Waiting its turn");
    expect(waiting).toHaveAttribute("title", turnNote);
    expect(waiting.className).not.toMatch(/amber/);
    expect(screen.getByText(turnNote)).toHaveClass("sr-only");
    expect(screen.queryByText("Delivering…")).toBeNull();
    expect(screen.getAllByTitle("Remove before the agent reads it")).toHaveLength(2);
  });

  it("says in its header why the queue waits, and that it is kept on the server", () => {
    mocks.queuedMessages = [message("waiting-row", "after this, the kiln")];
    const { unmount } = render(<QueuedMessagesPanel />);

    expect(screen.getByText("Waiting for this reply")).toBeInTheDocument();
    expect(screen.queryByText("Tidying memory first")).toBeNull();
    const kept = screen.getByText("Kept on the server");
    expect(kept).toHaveAttribute(
      "title",
      "Your queued messages are kept on the server: they go out in order even if you close this page.",
    );
    expect(kept.className).not.toMatch(/amber/);
    unmount();

    mocks.isCompacting = true;
    render(<QueuedMessagesPanel />);
    expect(screen.getByText("Tidying memory first")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for this reply")).toBeNull();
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

  it("shows a message the moment it is sent, with nothing to act on until the server's row takes its place", () => {
    // As useChatSync draws a send the server has not listed yet: state queued, not editable or removable.
    const pending = message("sent-row", "after this, the kiln", {
      state: "queued",
      editable: false,
      cancellable: false,
      pending: true,
    });
    mocks.queuedMessages = [pending];
    const { rerender } = render(<QueuedMessagesPanel />);

    expect(screen.getByText("1 queued")).toBeInTheDocument();
    const row = screen.getByText("after this, the kiln").closest("div.grid");
    expect(row).not.toBeNull();
    const [edit, remove] = screen.getAllByTitle("Sending…").filter((el) => el.tagName === "BUTTON");
    expect(edit).toBeDisabled();
    expect(remove).toBeDisabled();
    fireEvent.click(remove!);
    expect(mocks.removeQueuedMessage).not.toHaveBeenCalled();
    expect(screen.getByTitle("No queued messages to clear")).toBeDisabled();
    expect(screen.queryByText("Delivering…")).toBeNull();
    expect(screen.queryByText("Waiting its turn")).toBeNull();

    // The server lists it under the same id: the same row, now with its ordinary Remove.
    mocks.queuedMessages = [
      message("sent-row", "after this, the kiln", { state: "queued", editable: true, cancellable: true }),
    ];
    rerender(<QueuedMessagesPanel />);
    expect(screen.getByText("after this, the kiln").closest("div.grid")).toBe(row);
    expect(screen.queryAllByTitle("Sending…")).toHaveLength(0);
    expect(screen.getByTitle("Remove")).toBeEnabled();
    expect(screen.getByTitle("Edit")).toBeEnabled();
  });
});
