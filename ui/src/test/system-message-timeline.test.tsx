import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const assistantUi = vi.hoisted(() => ({
  message: {} as Record<string, unknown>,
}));
const gateway = vi.hoisted(() => ({
  request: vi.fn(),
}));
const thread = vi.hoisted(() => ({
  isRunning: false,
}));
const compaction = vi.hoisted(() => ({
  /** The runtime says a compaction is running. */
  live: false,
  /** The banner above the composer is on screen saying so. */
  banner: false,
}));

vi.mock("@assistant-ui/react", () => ({
  useMessage: () => assistantUi.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: thread.isRunning } }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:aa:compaction-target" }),
  useChatIsCompacting: () => compaction.live,
  useChatCompactionBannerVisible: () => compaction.banner,
}));

import { InlineSystemTimeline } from "@/components/assistant-ui/thread/SystemMessage";

describe("InlineSystemTimeline", () => {
  beforeEach(() => {
    assistantUi.message = {};
    gateway.request.mockReset();
    compaction.live = false;
    compaction.banner = false;
    thread.isRunning = false;
  });

  it("renders a folded model marker from its containing message row", () => {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-11",
              content: "",
              createdAt: new Date(0),
              custom: {
                modelChange: {
                  provider: "anthropic",
                  modelId: "claude-opus-4-8",
                  thinkingLevel: "high",
                },
              },
            },
          ],
        },
      },
    };

    render(<InlineSystemTimeline />);

    expect(screen.getByTitle(/anthropic\/claude-opus-4-8/)).toHaveTextContent("Switched to");
    expect(screen.getByText("claude-opus-4-8")).toBeInTheDocument();
    expect(screen.getByText("High")).toBeInTheDocument();
  });

  it("renders a folded runtime restart notice", () => {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-12",
              content: "The runtime restarted while this conversation was mid-response.",
              createdAt: new Date(0),
              custom: {
                system: { type: "gateway-restart", severity: "warn" },
              },
            },
          ],
        },
      },
    };

    render(<InlineSystemTimeline />);

    expect(
      screen.getByText("The runtime restarted mid-response, the agent is aware of the situation"),
    ).toBeInTheDocument();
  });

  it("renders a folded oversized-history widget without the raw marker", () => {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-13",
              content: "",
              createdAt: new Date(0),
              custom: {
                historyOmission: {
                  type: "chat-history-omission",
                  reason: "oversized",
                  originalRole: "assistant",
                  bytes: 180_000,
                },
              },
            },
          ],
        },
      },
    };

    render(<InlineSystemTimeline />);

    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("Large message not displayed");
    expect(note).toHaveTextContent("175.8 KB");
    expect(note).not.toHaveTextContent("[chat.history omitted: message too large]");
  });

  it("keeps the exact compaction target while its folded divider expands", async () => {
    gateway.request.mockResolvedValue({
      ok: true,
      payload: {
        reports: [{
          operationId: "operation-7",
          compactionEntryId: "entry-compaction-7",
          report: "Retained summary",
          coveredRange: { firstTurnNo: 2, lastTurnNo: 5 },
        }],
      },
    });
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [{
            id: "msg-seq-17",
            content: "",
            createdAt: new Date(0),
            custom: {
              compaction: {
                id: "entry-compaction-7",
                completion: {
                  operationId: "operation-7",
                  reduction: {
                    sourcePrefixTokens: 12_343,
                    replacementTokens: 1_046,
                    savingsTokens: 11_297,
                  },
                  reportStatus: "persisted",
                  reportIndexed: true,
                },
              },
            },
          }],
        },
      },
    };

    const { container } = render(<InlineSystemTimeline />);
    const divider = container.querySelector<HTMLElement>(
      '[data-entry-id="entry-compaction-7"]',
    );
    const toggle = screen.getByRole("button", { name: /Context compacted/ });

    expect(divider).not.toBeNull();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent(/Context compacted.*~11\.3k tokens saved/);
    fireEvent.click(toggle);

    expect(await screen.findByText("Retained summary")).toBeInTheDocument();
    const resultHeading = screen.getByText("Compaction result");
    const historyHeading = screen.getByText("Compaction history");
    expect(resultHeading).toBeInTheDocument();
    expect(screen.getByText("~12,343 → ~1,046 tokens")).toBeInTheDocument();
    expect(screen.getByText("~11,297 tokens")).toBeInTheDocument();
    expect(screen.getByText("Saved and searchable")).toBeInTheDocument();
    expect(screen.getByText(/retained recent conversation and base prompt/i)).toBeInTheDocument();
    expect(
      resultHeading.compareDocumentPosition(historyHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(divider).toHaveAttribute("data-entry-id", "entry-compaction-7");
    expect(gateway.request).toHaveBeenCalledTimes(1);
    expect(gateway.request).toHaveBeenCalledWith("chat.reports.list", {
      sessionKey: "agent:test:aa:compaction-target",
    });
  });

  // A compaction entry pi's own compactor wrote carries no operation id, so
  // its report row is keyed by the entry id while the completion marker still
  // names the runtime's operation id. The divider must find the row anyway
  // (ai.host.example.com, 2026-09-13: "No compaction history is recorded" on a manual
  // compaction whose report was in the store).
  it("falls back to the entry id when no report carries the marker's operation id", async () => {
    gateway.request.mockResolvedValue({
      ok: true,
      payload: {
        reports: [{
          operationId: "entry-compaction-9",
          compactionEntryId: "entry-compaction-9",
          report: "Summary keyed by entry id",
          coveredRange: { firstTurnNo: null, lastTurnNo: null },
        }],
      },
    });
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [{
            id: "msg-seq-19",
            content: "",
            createdAt: new Date(0),
            custom: {
              compaction: {
                id: "entry-compaction-9",
                completion: { operationId: "session-9:cmp-abc" },
              },
            },
          }],
        },
      },
    };

    render(<InlineSystemTimeline />);
    fireEvent.click(screen.getByRole("button", { name: /Context compacted/ }));

    expect(await screen.findByText("Summary keyed by entry id")).toBeInTheDocument();
    expect(screen.queryByText("No compaction history is recorded for this compaction.")).not.toBeInTheDocument();
  });

  it("names the empty durable artefact as compaction history", async () => {
    gateway.request.mockResolvedValue({
      ok: true,
      payload: { reports: [] },
    });
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [{
            id: "msg-seq-18",
            content: "",
            createdAt: new Date(0),
            custom: {
              compaction: { id: "entry-compaction-8" },
            },
          }],
        },
      },
    };

    render(<InlineSystemTimeline />);
    const toggle = screen.getByRole("button", { name: /^Context compacted$/ });
    fireEvent.click(toggle);

    expect(
      await screen.findByText("No compaction history is recorded for this compaction."),
    ).toBeInTheDocument();
    expect(toggle).not.toHaveTextContent(/tokens saved/);
    expect(screen.queryByText("Compaction result")).not.toBeInTheDocument();
  });

  it("renders nothing when the row has no folded timeline", () => {
    const { container } = render(<InlineSystemTimeline />);
    expect(container).toBeEmptyDOMElement();
  });
});

/**
 * The "Compacting the conversation" pill has two sources -- the live banner
 * pinned above the composer, and this durable transcript row -- and while a
 * reply was still streaming both rendered, so the operator saw it twice.
 */
describe("durable running compaction row", () => {
  function runningCompactionRow() {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-9",
              content: "",
              createdAt: new Date(0),
              custom: { system: { type: "compaction", data: { state: "running" } } },
            },
          ],
        },
      },
    };
  }

  beforeEach(() => {
    assistantUi.message = {};
    compaction.live = false;
    compaction.banner = false;
    thread.isRunning = false;
  });

  it("stands down while the banner is showing the same thing", () => {
    compaction.live = true;
    compaction.banner = true;
    runningCompactionRow();

    render(<InlineSystemTimeline />);

    expect(screen.queryByText("Compacting the conversation")).not.toBeInTheDocument();
  });

  it("still renders when the banner cannot -- a read-only transcript", () => {
    // readOnly suppresses the banner, so the row is the only thing that can
    // say a compaction is running.
    compaction.live = true;
    compaction.banner = false;
    runningCompactionRow();

    render(<InlineSystemTimeline />);

    expect(screen.getByText("Compacting the conversation")).toBeInTheDocument();
  });

  it("stays hidden when nothing says a compaction is actually running", () => {
    runningCompactionRow();

    render(<InlineSystemTimeline />);

    expect(screen.queryByText("Compacting the conversation")).not.toBeInTheDocument();
  });

  it("stands down for a running thread too, not just the live flag", () => {
    // The staleness guard lets this row through on EITHER signal, so the new
    // gate has to cover both or the pill doubles again on the other path.
    thread.isRunning = true;
    compaction.live = false;
    compaction.banner = true;
    runningCompactionRow();

    render(<InlineSystemTimeline />);

    expect(screen.queryByText("Compacting the conversation")).not.toBeInTheDocument();
  });
});
