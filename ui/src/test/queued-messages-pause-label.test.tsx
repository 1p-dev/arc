import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";
import { describeSteerRejection, type QueuePauseReason } from "@/lib/server-composer-queue";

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
  resumeQueue: vi.fn(),
  clearQueuedMessages: vi.fn(),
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
    editingQueuedId: null,
    startEditingQueued: vi.fn(),
  }),
  useChatIsCompacting: () => false,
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
    mocks.resumeQueue.mockClear();
    mocks.clearQueuedMessages.mockClear();
    vi.mocked(toast).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it.each(["user", "error"] as const)("reads Paused while the server holds the queue (%s) and offers Run now and reversible Discard", (reason) => {
    vi.useFakeTimers();
    mocks.isQueuePaused = true;
    mocks.queuePauseReason = reason;
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.queryByText("Reconnecting")).not.toBeInTheDocument();

    const runNow = screen.getByRole("button", { name: "Run now" });
    const discard = screen.getByRole("button", { name: "Discard" });
    expect(runNow).toBeEnabled();
    expect(discard).toBeEnabled();

    fireEvent.click(runNow);
    expect(mocks.resumeQueue).toHaveBeenCalledTimes(1);

    fireEvent.click(discard);
    // Delayed clear: server is not called until the Undo window finishes.
    expect(mocks.clearQueuedMessages).not.toHaveBeenCalled();
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      "Discarded 1 queued message",
      expect.objectContaining({
        action: expect.objectContaining({ label: "Undo" }),
      }),
    );

    act(() => {
      vi.advanceTimersByTime(5000);
    });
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

  it("shows a row waiting for the next turn like any queued row: a grey Next turn, said once", () => {
    const note = describeSteerRejection("origin_mismatch");
    mocks.queuedMessages = [
      message("next-turn-row", "wait for next turn", {
        state: "next_turn",
        editable: true,
        waitNote: note,
      }),
    ];
    const { container } = render(<QueuedMessagesPanel />);

    const label = screen.getByText("Next turn");
    expect(label.className).not.toMatch(/amber/);
    expect(label).toHaveAttribute("title", "Sent next, after this reply");
    // No visible sub-line: the note is screen-reader text only.
    expect(screen.getByText("Sent next, after this reply")).toHaveClass("sr-only");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(container.querySelector(".lucide-triangle-alert")).toBeNull();
    expect(container.querySelector("[class*='amber']")).toBeNull();
  });

  it("keeps Delivering… for the moment a message is handed to an idle chat, with no waiting reason", () => {
    mocks.queuedMessages = [message("handing-row", "start with this", { status: "delivering", state: "delivering" })];
    render(<QueuedMessagesPanel />);

    expect(screen.getByText("Delivering…")).toBeInTheDocument();
    expect(screen.queryByText("Waiting its turn")).toBeNull();
    expect(screen.queryByText("Waiting for this reply")).toBeNull();
    expect(screen.queryByText("Tidying memory first")).toBeNull();
  });

  it("keeps a real delivery issue in amber with its warning icon", () => {
    const issue = "Voice note could not be transcribed.";
    mocks.queuedMessages = [
      message("failed-row", "a voice note", {
        state: "failed",
        editable: false,
        deliveryIssue: issue,
        waitNote: "Sent next, after this reply",
      }),
    ];
    const { container } = render(<QueuedMessagesPanel />);

    expect(screen.getByRole("status")).toHaveTextContent(issue);
    expect(screen.getByRole("status").className).toMatch(/amber/);
    expect(screen.queryByText("Sent next, after this reply")).not.toBeInTheDocument();
    expect(container.querySelector(".lucide-triangle-alert")).not.toBeNull();
  });
});

describe("describeSteerRejection", () => {
  it.each(["no_active_run", "not_streaming", "compacting", "operator_waiting", "queue_cap", "origin_mismatch", "unknown"])(
    "gives the one neutral wait note for %s",
    (reason) => {
      expect(describeSteerRejection(reason)).toBe("Sent next, after this reply");
    },
  );
});
