import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  removeQueuedMessage: vi.fn(),
  isCompacting: false,
  isQueuePaused: false,
  isRunning: true,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedMessages: mocks.queuedMessages,
    removeQueuedMessage: mocks.removeQueuedMessage,
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    isQueuePaused: mocks.isQueuePaused,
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
    select({ thread: { isRunning: mocks.isRunning } }),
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
    mocks.isQueuePaused = false;
    mocks.isRunning = true;
  });

  it("offers Remove on a message delivering into the running reply", () => {
    mocks.queuedMessages = [message("delivering-row", "change of plan", { status: "delivering" })];
    render(<QueuedMessagesPanel />);

    const remove = screen.getByTitle("Remove before the agent reads it");
    expect(remove).toBeEnabled();
    expect(screen.getByText("Joins at the next step")).toBeInTheDocument();
    fireEvent.click(remove);
    expect(mocks.removeQueuedMessage).toHaveBeenCalledWith("delivering-row");
  });

  const JOINS_NOTE = "Kept safely. It joins this reply at its next step, or goes as soon as the reply ends.";

  it.each([
    ["listed", { state: "queued", editable: true }],
    ["being handed over", { state: "delivering", status: "delivering" }],
    ["handed to the reply", { state: "steered", status: "delivering" }],
  ] as const)("says a message joins at the next step while a reply runs: %s", (_name, extra) => {
    mocks.queuedMessages = [message("row", "make the kiln a character", extra)];
    const { container } = render(<QueuedMessagesPanel />);

    const label = screen.getByText("Joins at the next step");
    expect(label.parentElement).toHaveAttribute("title", JOINS_NOTE);
    expect(screen.getByText(JOINS_NOTE)).toHaveClass("sr-only");
    expect(container.querySelector("[class*='amber']")).toBeNull();
    expect(container.textContent).not.toMatch(/next turn|waiting|paused|run now/i);
  });

  it("says a message joins when the chat has been compacted, while that runs", () => {
    mocks.isCompacting = true;
    mocks.queuedMessages = [
      message("held-row", "one", { state: "delivering", status: "delivering" }),
      message("own-turn-row", "/status", { state: "queued", ownTurn: true }),
    ];
    const { rerender } = render(<QueuedMessagesPanel />);
    expect(screen.getAllByText("Joins when the chat has been compacted")).toHaveLength(1);
    expect(screen.getByText("Goes after this reply")).toBeInTheDocument();

    // A compaction between replies holds a message just the same.
    mocks.isRunning = false;
    mocks.queuedMessages = [message("held-row", "one", { state: "delivering", status: "delivering" })];
    rerender(<QueuedMessagesPanel />);
    expect(screen.getByText("Joins when the chat has been compacted")).toBeInTheDocument();
    expect(screen.queryByText("Delivering…")).toBeNull();
  });

  it("says a message that needs a turn of its own goes after the reply", () => {
    mocks.queuedMessages = [message("command-row", "/status", { state: "queued", ownTurn: true })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Goes after this reply")).toBeInTheDocument();
    expect(screen.queryByText("Joins at the next step")).toBeNull();
  });

  it("says a message the reply may not take goes after it, with the ones behind it, and not one the reply already has", () => {
    mocks.queuedMessages = [
      message("steered-row", "already handed over", { state: "steered", status: "delivering" }),
      message("refused-row", "not for this reply", { state: "next_turn", editable: true }),
      message("behind-row", "and this", { state: "queued", editable: true }),
    ];
    const { container } = render(<QueuedMessagesPanel />);

    expect(screen.getAllByText("Goes after this reply")).toHaveLength(2);
    expect(screen.getAllByText("Joins at the next step")).toHaveLength(1);
    expect(screen.queryByText("Next turn")).toBeNull();
    expect(container.querySelector("[class*='amber']")).toBeNull();
  });

  it("says a message on its way to a turn of its own goes after the reply, also once it is handed over", () => {
    mocks.queuedMessages = [
      message("own-row", "a pasted picture", { state: "delivering", status: "delivering", ownTurn: true }),
      message("behind-row", "and this", { state: "queued", editable: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getAllByText("Goes after this reply")).toHaveLength(2);
    expect(screen.queryByText("Joins at the next step")).toBeNull();
  });

  it("does not say Goes after this reply once a message has started its own reply, and does not hold normal rows behind it", () => {
    mocks.queuedMessages = [
      message("own-row", "starting its own reply", {
        state: "delivering",
        status: "delivering",
        ownTurn: true,
        ownTurnStarted: true,
      }),
      message("join-row", "joins that reply", { state: "queued", editable: true }),
      message("command-row", "/status", { state: "queued", editable: true, ownTurn: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Delivering…")).toBeInTheDocument();
    expect(screen.getByText("Joins at the next step")).toBeInTheDocument();
    expect(screen.getAllByText("Goes after this reply")).toHaveLength(1);
  });

  it("doesn't hold the others back once a message with a turn of its own has been read", () => {
    mocks.queuedMessages = [
      message("own-row", "/status", { state: "read", status: "delivering", agentRead: true, ownTurn: true }),
      message("behind-row", "and this", { state: "queued", editable: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Read")).toBeInTheDocument();
    expect(screen.getByText("Joins at the next step")).toBeInTheDocument();
  });

  it("doesn't hold the others back behind a message with a turn of its own that couldn't be sent", () => {
    mocks.queuedMessages = [
      message("own-row", "a pasted picture", {
        state: "failed",
        editable: false,
        ownTurn: true,
        deliveryIssue: "Rate limit reached",
      }),
      message("behind-row", "and this", { state: "queued", editable: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(screen.getByText("Joins at the next step")).toBeInTheDocument();
    expect(screen.queryByText("Goes after this reply")).toBeNull();
  });

  it("names no reply to go after in a compaction between replies", () => {
    mocks.isRunning = false;
    mocks.isCompacting = true;
    mocks.queuedMessages = [message("command-row", "/status", { state: "queued", ownTurn: true })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Joins when the chat has been compacted")).toBeInTheDocument();
    expect(screen.queryByText("Goes after this reply")).toBeNull();
  });

  it("says nothing about joining behind a voice note that is still being prepared", () => {
    mocks.queuedMessages = [
      message("audio-row", "", { state: "preprocessing", status: "delivering", processingKind: "audio" }),
      message("behind-row", "and this", { state: "queued", editable: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Processing audio…")).toBeInTheDocument();
    expect(screen.queryByText(/^Joins|^Goes after/)).toBeNull();
  });

  it("keeps the number of files beside the words", () => {
    mocks.queuedMessages = [
      {
        ...message("file-row", "", { state: "queued", editable: true }),
        preview: {
          role: "user",
          content: [
            { type: "text", text: "Read this" },
            { type: "file", fileName: "brief.pdf", mimeType: "application/pdf" },
          ],
        },
      } as QueuedChatMessagePreview,
    ];
    render(<QueuedMessagesPanel />);

    const label = screen.getByText("Joins at the next step");
    expect(label.parentElement).toHaveTextContent(/^1 file · Joins at the next step/);
  });

  it("says a message behind a settings change goes after the reply, so it runs on the new settings", () => {
    mocks.queuedMessages = [
      { kind: "session-settings", id: "change", patch: { model: "openai/gpt-6-sol" } },
      message("behind-row", "use the new model", { state: "queued", editable: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("After this turn")).toBeInTheDocument();
    expect(screen.getByText("Goes after this reply")).toBeInTheDocument();
  });

  it("doesn't say a message joins while the person has the queue paused", () => {
    mocks.isQueuePaused = true;
    mocks.queuedMessages = [message("held-row", "later", { state: "paused", editable: true })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.queryByText(/^Joins|^Goes after/)).toBeNull();
  });

  it("says in its header that the queue is kept on the server", () => {
    mocks.queuedMessages = [message("waiting-row", "after this, the kiln")];
    render(<QueuedMessagesPanel />);

    const kept = screen.getByText("Kept on the server");
    expect(kept).toHaveAttribute(
      "title",
      "Your queued messages are kept on the server: they go out in order even if you close this page.",
    );
    expect(kept.className).not.toMatch(/amber/);
  });

  it("says Read, not that it joins at the next step, once the reply has read a held message", () => {
    mocks.queuedMessages = [message("read-steer", "already taken in", { status: "delivering", state: "steered", agentRead: true })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Read")).toBeInTheDocument();
    expect(screen.queryByText("Joins at the next step")).toBeNull();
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
    expect(screen.queryByText(/^Joins|^Goes after/)).toBeNull();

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
