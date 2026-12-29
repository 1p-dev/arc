import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";
import type { QueuePauseReason } from "@/lib/server-composer-queue";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(() => "toast-discard"), {
    error: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const mocks = vi.hoisted(() => ({
  queuedMessages: [] as QueuedChatMessagePreview[],
  isQueuePaused: false,
  queuePauseReason: null as QueuePauseReason | null,
  isQueueReconnecting: false,
  inboxEntry: false,
  resumeQueue: vi.fn(),
  clearQueuedMessages: vi.fn(),
  startEditingQueued: vi.fn(),
  setText: vi.fn(),
  poolsLoading: false,
}));

vi.mock("@/gateway/accountPools", () => ({
  useAccountPools: () => ({ pools: [{ id: "g1", name: "Studio accounts" }], loading: mocks.poolsLoading }),
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedMessages: mocks.queuedMessages,
    removeQueuedMessage: vi.fn(),
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: mocks.clearQueuedMessages,
    isQueuePaused: mocks.isQueuePaused,
    queuePauseReason: mocks.queuePauseReason,
    isQueueReconnecting: mocks.isQueueReconnecting,
    pauseQueue: vi.fn(),
    resumeQueue: mocks.resumeQueue,
    inboxEntry: mocks.inboxEntry,
    editingQueuedId: null,
    startEditingQueued: mocks.startEditingQueued,
  }),
  useChatIsCompacting: () => false,
}));
vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModel: () => ({ revertQueuedModel: vi.fn() }),
}));
vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({ composer: () => ({ getState: () => ({ text: "" }), setText: mocks.setText }) }),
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
    mocks.inboxEntry = false;
    mocks.resumeQueue.mockClear();
    mocks.clearQueuedMessages.mockClear();
    mocks.startEditingQueued.mockClear();
    mocks.setText.mockClear();
    vi.mocked(toast).mockClear();
  });

  it("reads Reconnecting, not Paused, while the connection is down, and shows the reconnecting icon when both paused and reconnecting", () => {
    mocks.isQueueReconnecting = true;
    mocks.isQueuePaused = true;
    const { container } = render(<QueuedMessagesPanel />);

    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
    expect(screen.queryByText("Paused")).not.toBeInTheDocument();
    expect(container.querySelector(".lucide-refresh-cw")).not.toBeNull();
    expect(container.querySelector(".lucide-pause")).toBeNull();
  });

  it("reads Paused while the server holds the queue by user pause and Discard clears at once with no toast", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "user";
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.queryByText("Reconnecting")).not.toBeInTheDocument();

    const runNow = screen.getByRole("button", { name: "Run now" });
    const discard = screen.getByRole("button", { name: "Discard" });
    expect(runNow).toBeEnabled();
    expect(discard).toBeEnabled();

    fireEvent.click(runNow);
    expect(mocks.resumeQueue).toHaveBeenCalledTimes(1);
    expect(mocks.resumeQueue).toHaveBeenCalledWith();

    fireEvent.click(discard);
    expect(mocks.clearQueuedMessages).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });

  it("reads Held and Couldn’t send on a non-attachment error hold with Try again primary and Discard enabled", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "error";
    mocks.queuedMessages = [
      message("failed-text-row", "send me later", {
        state: "failed",
        editable: false,
        cancellable: true,
        deliveryIssue: "Rate limit reached",
      }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("1 held")).toBeInTheDocument();
    expect(screen.getByText("Couldn’t send")).toBeInTheDocument();
    expect(screen.queryByText("Paused")).not.toBeInTheDocument();

    const tryAgain = screen.getByRole("button", { name: "Try again" });
    const discard = screen.getByRole("button", { name: "Discard" });
    expect(tryAgain).toBeEnabled();
    expect(discard).toBeEnabled();

    fireEvent.click(tryAgain);
    expect(mocks.resumeQueue).toHaveBeenCalledTimes(1);
    expect(mocks.resumeQueue).toHaveBeenCalledWith();
    fireEvent.click(discard);
    expect(mocks.clearQueuedMessages).toHaveBeenCalledTimes(1);
  });

  it("disables Discard on a paused queue when no rows can be cleared", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "user";
    mocks.queuedMessages = [message("delivering-row", "already going", { status: "delivering", editable: false })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByRole("button", { name: "Run now" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Discard" })).toBeDisabled();
  });

  it("says nothing about joining a reply while none runs, also for a message a reply didn't take", () => {
    mocks.queuedMessages = [message("offered-row", "send me", { state: "next_turn", editable: true })];
    const { container } = render(<QueuedMessagesPanel />);

    expect(screen.getByText("1 queued")).toBeInTheDocument();
    expect(screen.queryByText("Next turn")).toBeNull();
    expect(screen.queryByText(/^Joins|^Goes after/)).toBeNull();
    expect(screen.getByTitle("Remove")).toBeEnabled();
    expect(container.querySelector("[class*='amber']")).toBeNull();
  });

  it("keeps Delivering… for the moment a message is handed to an idle chat, with no waiting reason", () => {
    mocks.queuedMessages = [message("handing-row", "start with this", { status: "delivering", state: "delivering" })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Delivering…")).toBeInTheDocument();
    expect(screen.queryByText(/^Joins|^Goes after/)).toBeNull();
  });

  it("keeps a real delivery issue in amber with its warning icon", () => {
    const issue = "Voice note could not be transcribed.";
    mocks.queuedMessages = [
      message("failed-row", "a voice note", {
        state: "failed",
        editable: false,
        deliveryIssue: issue,
      }),
    ];
    const { container } = render(<QueuedMessagesPanel />);

    expect(screen.getByRole("status")).toHaveTextContent(issue);
    expect(screen.getByRole("status").className).toMatch(/amber/);
    expect(screen.queryByText(/^Joins|^Goes after/)).not.toBeInTheDocument();
    expect(container.querySelector(".lucide-triangle-alert")).not.toBeNull();
  });

  it("offers Try again and Discard on the one message that couldn't be sent, while the rest of the queue goes on", () => {
    mocks.queuedMessages = [
      message("failed-row", "this one failed", {
        state: "failed",
        editable: true,
        cancellable: true,
        deliveryIssue: "Rate limit reached",
      }),
      message("next-row", "this one goes on", { state: "queued", editable: true, cancellable: true }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("2 queued")).toBeInTheDocument();
    expect(screen.queryByText("Couldn’t send")).toBeNull();
    expect(screen.queryByText("Paused")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Rate limit reached");
    expect(screen.getAllByTitle("Discard")).toHaveLength(1);
    expect(screen.getAllByTitle("Remove")).toHaveLength(1);

    // It can be changed too: saving the edit sends it again.
    expect(screen.getAllByTitle("Edit")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mocks.resumeQueue).toHaveBeenCalledTimes(1);
    expect(mocks.resumeQueue).toHaveBeenCalledWith("failed-row");
  });

  it("passes only the clicked row's id from Try again when multiple failed messages are held alone", () => {
    mocks.queuedMessages = [
      message("failed-1", "first failed", {
        state: "failed",
        editable: true,
        cancellable: true,
        deliveryIssue: "Rate limit reached",
      }),
      message("failed-2", "second failed", {
        state: "failed",
        editable: true,
        cancellable: true,
        deliveryIssue: "Rate limit reached",
      }),
    ];
    render(<QueuedMessagesPanel />);

    const buttons = screen.getAllByRole("button", { name: "Try again" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(mocks.resumeQueue).toHaveBeenCalledTimes(1);
    expect(mocks.resumeQueue).toHaveBeenCalledWith("failed-2");
  });

  it("enables Discard as primary on an attachment failure, uses colons with no em dashes, and lets Try again retry", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "error";
    mocks.queuedMessages = [
      {
        kind: "message",
        id: "failed-audio-row",
        state: "failed",
        editable: false,
        cancellable: true,
        deliveryIssue: "Workspace attachment is not valid audio",
        attachmentAtFault: true,
        preview: {
          role: "user",
          content: [
            { type: "text", text: "Walk through the launch checklist notes" },
            { type: "audio", fileName: "launch-notes.webm", mimeType: "audio/webm" },
          ],
        },
      },
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("1 held")).toBeInTheDocument();
    expect(screen.getByText("Couldn’t send")).toBeInTheDocument();
    const warning = screen.getByRole("status");
    expect(warning).toHaveTextContent(
      "Couldn’t send this attachment: the audio file couldn’t be read. Discard it to send again with another file.",
    );
    expect(warning.textContent).not.toContain("—");

    const discard = screen.getByRole("button", { name: "Discard" });
    const tryAgain = screen.getByRole("button", { name: "Try again" });
    expect(discard).toBeEnabled();
    expect(tryAgain).toBeEnabled();
    expect(screen.getByText("Held")).toBeInTheDocument();

    fireEvent.click(discard);
    expect(mocks.clearQueuedMessages).toHaveBeenCalledTimes(1);
    fireEvent.click(tryAgain);
    expect(mocks.resumeQueue).toHaveBeenCalledTimes(1);
    expect(mocks.resumeQueue).toHaveBeenCalledWith();
  });

  it("shows the reason alone, with Try again first, when a message with a file is held for another reason", () => {
    const reason = "This chat can't start here. Open a new chat instead.";
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "error";
    mocks.queuedMessages = [
      message("refused-start-row", "", {
        state: "failed",
        editable: false,
        cancellable: true,
        deliveryIssue: reason,
        preview: { role: "user", content: [{ type: "audio", fileName: "note.webm", mimeType: "audio/webm" }] },
      }),
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByRole("status").textContent).toBe(reason);
    expect(screen.queryByTitle("Discard to send again with a different file")).toBeNull();
    const names = screen.getAllByRole("button").map((button) => button.textContent);
    expect(names.indexOf("Try again")).toBeLessThan(names.indexOf("Discard"));
  });

  it("keeps ordinary chat attachment-at-fault buttons and wording unchanged even when editable is true", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "error";
    mocks.inboxEntry = false;
    mocks.queuedMessages = [
      {
        kind: "message",
        id: "chat-editable-file-fault",
        state: "failed",
        editable: true,
        cancellable: true,
        editText: "Look at this file",
        deliveryIssue: "Workspace attachment could not be resolved",
        attachmentAtFault: true,
        preview: {
          role: "user",
          content: [
            { type: "text", text: "Look at this file" },
            { type: "file", fileName: "notes.pdf" },
          ],
        },
      },
    ];
    render(<QueuedMessagesPanel />);

    const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
    expect(within(header).getByRole("button", { name: "Discard" }).className).toContain("bg-primary");
    expect(within(header).getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(within(header).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Couldn’t send this attachment: the attached file is no longer available. Discard it to send again with another file.",
    );
  });

  it("makes Edit the primary action and shows the file name on an Inbox entry when a held message has a file at fault", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "error";
    mocks.inboxEntry = true;
    mocks.queuedMessages = [
      {
        kind: "message",
        id: "held-file-fault",
        state: "failed",
        editable: true,
        cancellable: true,
        editText: "Please check the updated hotel breakdown in this file.",
        deliveryIssue: "Workspace attachment could not be resolved",
        attachmentAtFault: true,
        preview: {
          role: "user",
          content: [
            { type: "text", text: "Please check the updated hotel breakdown in this file." },
            { type: "file", fileName: "q3-offsite-budget.pdf" },
          ],
        },
      },
    ];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("q3-offsite-budget.pdf")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The attached file is no longer available. Edit your reply to send it again, with or without another file.",
    );
    const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
    const edit = within(header).getByRole("button", { name: "Edit" });
    const discard = within(header).getByRole("button", { name: "Discard" });
    expect(edit).toBeEnabled();
    expect(discard).toBeEnabled();
    expect(within(header).queryByRole("button", { name: "Try again" })).toBeNull();

    fireEvent.click(edit);
    expect(mocks.startEditingQueued).toHaveBeenCalledWith("held-file-fault");
    expect(mocks.setText).toHaveBeenCalledWith("Please check the updated hotel breakdown in this file.");
  });

  it("hides the Pause button on an Inbox entry", () => {
    mocks.inboxEntry = true;
    render(<QueuedMessagesPanel />);
    expect(screen.queryByTitle("Pause queue")).toBeNull();
  });

  it("rewrites context overflow into plain language and keeps ordinary chat Try again primary while demoting Inbox", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "error";
    mocks.inboxEntry = false;
    mocks.queuedMessages = [
      message("overflow-row", "send me later", {
        state: "failed",
        editable: true,
        cancellable: true,
        deliveryIssue: "Context overflow: prompt too large for the model.",
      }),
    ];
    const { unmount } = render(<QueuedMessagesPanel />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "This chat has grown too long for its model. Compact it or pick a larger model.",
    );
    expect(screen.getByRole("button", { name: "Try again" }).className).toContain("bg-primary");
    unmount();

    mocks.inboxEntry = true;
    render(<QueuedMessagesPanel />);
    expect(screen.getByRole("button", { name: "Try again" }).className).not.toContain("bg-primary");
  });
});

describe("a settings change that waits in the queue", () => {
  const change = (patch: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ kind: "session-settings", id: "change", patch, ...extra }) as QueuedChatMessagePreview;

  beforeEach(() => {
    mocks.isQueuePaused = false;
    mocks.queuePauseReason = null;
    mocks.isQueueReconnecting = false;
    mocks.poolsLoading = false;
  });

  it.each([
    ["the pool's name", { poolId: "g1" }, false, "Account pool: Studio accounts"],
    ["the id of a pool that isn't in the list", { poolId: "gone" }, false, "Account pool: gone"],
    ["no name while the list is being read", { poolId: "gone" }, true, "Account pool"],
    ["a pool taken off", { poolId: null }, false, "Account pool: Inherit"],
    ["the model beside it", { model: "openai/gpt-6-sol", poolId: "g1" }, false, "Model: openai/gpt-6-sol · Account pool: Studio accounts"],
  ])("names %s", (_name, patch, loading, words) => {
    mocks.poolsLoading = loading;
    mocks.queuedMessages = [change(patch)];
    render(<QueuedMessagesPanel />);
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it("says why it is held", () => {
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = "error";
    mocks.queuedMessages = [change({ model: "openai/gpt-6-sol" }, { deliveryIssue: "No account for gpt-6-sol is in Studio accounts." })];
    render(<QueuedMessagesPanel />);
    expect(screen.getByRole("status")).toHaveTextContent("No account for gpt-6-sol is in Studio accounts.");
    expect(screen.getByText("Held")).toBeInTheDocument();
  });
});
