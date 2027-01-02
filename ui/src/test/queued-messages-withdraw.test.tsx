import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";
import type { ComposerQueueWaitReason } from "@/lib/server-composer-queue";

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  removeQueuedMessage: vi.fn(),
  isCompacting: false,
  isQueuePaused: false,
  cliWaitReason: null as ComposerQueueWaitReason | null,
  isRunning: true,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedMessages: mocks.queuedMessages,
    removeQueuedMessage: mocks.removeQueuedMessage,
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    isQueuePaused: mocks.isQueuePaused,
    cliWaitReason: mocks.cliWaitReason,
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
    mocks.cliWaitReason = null;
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

  const OTHER_CHAT_NOTE =
    "Kept safely. This model answers one chat at a time and another chat is using it. It goes as soon as the model is free.";
  const AFTER_REPLY_NOTE = "Kept safely. It can't join this reply, so it goes as soon as the reply ends.";

  it.each([
    ["queued while idle", false, { state: "queued", editable: true, ownTurn: true, waitReason: "other_chat" }],
    ["queued while running", true, { state: "queued", editable: true, ownTurn: true, waitReason: "other_chat" }],
    ["next_turn while idle", false, { state: "next_turn", editable: true, ownTurn: true, waitReason: "other_chat" }],
    [
      "delivering while idle",
      false,
      { state: "delivering", status: "delivering", editable: false, ownTurn: true, waitReason: "other_chat" },
    ],
    [
      "delivering while running",
      true,
      { state: "delivering", status: "delivering", editable: false, ownTurn: true, waitReason: "other_chat" },
    ],
  ] as const)("says Waiting for another chat when held behind another chat: %s", (_name, running, extra) => {
    mocks.isRunning = running;
    mocks.queuedMessages = [message("other-chat-row", "check the build logs", extra)];
    const { container } = render(<QueuedMessagesPanel />);

    const label = screen.getByText("Waiting for another chat");
    expect(label.parentElement).toHaveAttribute("title", OTHER_CHAT_NOTE);
    expect(screen.getByText(OTHER_CHAT_NOTE)).toHaveClass("sr-only");
    expect(container.querySelector("[class*='amber']")).toBeNull();
    expect(screen.queryByText("Goes after this reply")).toBeNull();
    expect(screen.queryByText("Joins at the next step")).toBeNull();
    expect(screen.queryByText("Delivering…")).toBeNull();
    if ("status" in extra && extra.status === "delivering") {
      expect(screen.getByTitle("Remove before the agent reads it")).toBeEnabled();
    }
  });

  it("keeps the file count beside Waiting for another chat", () => {
    mocks.isRunning = false;
    mocks.queuedMessages = [
      {
        ...message("file-other-chat", "", { state: "queued", editable: true, ownTurn: true, waitReason: "other_chat" }),
        preview: {
          role: "user",
          content: [
            { type: "text", text: "Review this draft" },
            { type: "file", fileName: "notes.pdf", mimeType: "application/pdf" },
          ],
        },
      } as QueuedChatMessagePreview,
    ];
    render(<QueuedMessagesPanel />);

    const label = screen.getByText("Waiting for another chat");
    expect(label.parentElement).toHaveAttribute("title", OTHER_CHAT_NOTE);
    expect(label.parentElement).toHaveTextContent(/^1 file · Waiting for another chat/);
  });

  it("uses snapshot cliWaitReason other_chat for queued and delivering rows while leaving Read, failed, settings and paused rows alone", () => {
    mocks.isRunning = false;
    mocks.cliWaitReason = "other_chat";
    mocks.queuedMessages = [
      message("read-row", "already seen", { state: "read", status: "delivering", agentRead: true }),
      message("delivering-row", "waiting in backend queue", { state: "delivering", status: "delivering" }),
      { kind: "session-settings", id: "change", patch: { model: "claude-cli/opus" } },
      message("queued-row", "queued behind it", { state: "queued", editable: true }),
      message("failed-row", "could not go", {
        state: "failed",
        editable: false,
        deliveryIssue: "Rate limit reached",
      }),
    ];
    const { rerender } = render(<QueuedMessagesPanel />);

    expect(screen.getByText("Read")).toBeInTheDocument();
    expect(screen.getAllByText("Waiting for another chat")).toHaveLength(2);
    expect(screen.getByText("Next turn")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(screen.queryByText("Delivering…")).toBeNull();

    mocks.isQueuePaused = true;
    mocks.queuedMessages = [message("paused-row", "held by pause", { state: "paused", editable: true })];
    rerender(<QueuedMessagesPanel />);
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for another chat")).toBeNull();
  });

  it("keeps Goes after this reply and its note for waitReason after_reply, whether running or idle, and holds later rows behind it", () => {
    mocks.isRunning = true;
    mocks.queuedMessages = [
      message("after-row", "after this unresumable turn", { state: "queued", editable: true, waitReason: "after_reply" }),
      message("behind-row", "and then this", { state: "queued", editable: true }),
    ];
    const { rerender } = render(<QueuedMessagesPanel />);

    const labels = screen.getAllByText("Goes after this reply");
    expect(labels).toHaveLength(2);
    expect(labels[0]!.parentElement).toHaveAttribute("title", AFTER_REPLY_NOTE);
    expect(screen.getAllByText(AFTER_REPLY_NOTE)[0]).toHaveClass("sr-only");
    expect(screen.queryByText("Waiting for another chat")).toBeNull();

    mocks.isRunning = false;
    mocks.queuedMessages = [
      message("after-idle-row", "still after this reply", { state: "queued", editable: true, waitReason: "after_reply" }),
    ];
    rerender(<QueuedMessagesPanel />);
    const idleLabel = screen.getByText("Goes after this reply");
    expect(idleLabel.parentElement).toHaveAttribute("title", AFTER_REPLY_NOTE);

    mocks.isRunning = true;
    mocks.cliWaitReason = "after_reply";
    mocks.queuedMessages = [
      message("running-own", "already running", { state: "delivering", status: "delivering" }),
      message("waiting-next", "waiting behind it", { state: "queued", editable: true }),
    ];
    rerender(<QueuedMessagesPanel />);
    expect(screen.getByText("Joins at the next step")).toBeInTheDocument();
    expect(screen.getByText("Goes after this reply")).toBeInTheDocument();
  });

  it("prefers Waiting for another chat over Goes after this reply behind a settings change when waiting on another chat", () => {
    mocks.isRunning = true;
    mocks.queuedMessages = [
      { kind: "session-settings", id: "change", patch: { model: "claude-cli/opus" } },
      message("behind-settings", "runs after settings", {
        state: "queued",
        editable: true,
        ownTurn: true,
        waitReason: "other_chat",
      }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("After this turn")).toBeInTheDocument();
    expect(screen.getByText("Waiting for another chat")).toBeInTheDocument();
    expect(screen.queryByText("Goes after this reply")).toBeNull();
  });

  it("prefers Waiting for another chat over Delivering… even if ownTurnStarted is set, and keeps later rows waiting", () => {
    mocks.isRunning = true;
    mocks.queuedMessages = [
      message("cli-other-chat-delivering", "waiting on another chat", {
        state: "delivering",
        status: "delivering",
        editable: false,
        ownTurn: true,
        ownTurnStarted: true,
        waitReason: "other_chat",
      }),
      message("behind-row", "queued behind it", { state: "queued", editable: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Waiting for another chat")).toBeInTheDocument();
    expect(screen.queryByText("Delivering…")).toBeNull();
    expect(screen.getByText("Goes after this reply")).toBeInTheDocument();
    expect(screen.queryByText("Joins at the next step")).toBeNull();
  });
});
