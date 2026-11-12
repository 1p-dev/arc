import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";
import { installCanvasDouble } from "./compaction-bar-doubles";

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

  // A deploy restarted the instance mid-reply (mai, 2026-11-12): the drain's
  // "installation stopped" notice and the boot's "runtime restarted" entry
  // landed together, after a stopped attempt that held only thinking and a
  // cut-off tool call. One line is all the operator needs.
  it("draws one interruption notice and no stopped-attempt card for a restart mid-reply", () => {
    const wire = (seq: number, record: Record<string, unknown>) => ({
      ...record,
      timestamp: 1794445400000 + seq * 1000,
      __playerOne: { id: `row-${seq}`, seq },
    });
    const notice = (seq: number, data: Record<string, unknown>) =>
      wire(seq, {
        role: "user",
        content: "[system] The gateway restarted while this conversation was mid-response.",
        provenance: { kind: "internal_system" },
        playerOneSystem: { type: "gateway-restart", severity: "warn", forwardToModel: true, data },
      });
    const thread = convertToThreadMessages(
      mapRawChatMessages([
        wire(1, { role: "user", content: "list the files" }),
        wire(2, {
          role: "assistant",
          content: [{ type: "text", text: "Looking." }],
          stopReason: "stop",
        }),
        wire(3, {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "List them.", thinkingSignature: "sig" },
            { type: "toolCall", id: "call-cut", name: "exec", arguments: { command: "ls" } },
          ],
          stopReason: "aborted",
          usage: { input: 4600, output: 3 },
        }),
        notice(4, { interruptedBy: "stop" }),
        notice(5, {}),
        wire(6, {
          role: "assistant",
          content: [{ type: "text", text: "Here they are." }],
          stopReason: "stop",
        }),
      ]),
    );

    // The marker is what draws the "Stopped attempt" card.
    expect(thread.some((message) => message.metadata?.custom?.failedAttempt)).toBe(false);

    assistantUi.message = thread.find((message) => message.metadata?.custom?.timelineAfter) ?? {};
    render(<InlineSystemTimeline />);

    expect(
      screen.getByText("The runtime restarted mid-response, the agent is aware of the situation"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/installation stopped mid-response/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/mid-response/)).toHaveLength(1);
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
  // (tenant-1a2b3c4e, 2026-09-13: "No compaction history is recorded" on a manual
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

  it("draws the entries a message carries ahead of itself only in the leading slot", () => {
    // A chat's first message carries its own turn's entries ahead of it
    // (#837); the row draws them before the bubble and never twice.
    assistantUi.message = {
      metadata: {
        custom: {
          timelineBefore: [
            {
              id: "msg-seq-3",
              content: "",
              createdAt: new Date(0),
              custom: {
                modelChange: { provider: "anthropic", modelId: "claude-opus-4-8", thinkingLevel: "high" },
              },
            },
          ],
        },
      },
    };

    const leading = render(<InlineSystemTimeline placement="before" />);
    expect(screen.getByText("claude-opus-4-8")).toBeInTheDocument();
    leading.unmount();

    const { container } = render(<InlineSystemTimeline />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when the row has no folded timeline", () => {
    const { container } = render(<InlineSystemTimeline />);
    expect(container).toBeEmptyDOMElement();
  });
});

/**
 * The compaction EPISODE row: one component from the request through to the
 * outcome, derived from the durable entries.
 *
 * It replaced three loose chips on 2026-09-16. The staleness guard survives
 * that change and is what these pin: an episode left unclosed by a crash still
 * has to stand down on reload rather than claim a compaction that died with the
 * process.
 */
describe("the durable compaction episode row", () => {
  function compactingEpisodeRow() {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-9",
              content: "",
              createdAt: new Date(0),
              custom: {
                system: { type: "compaction", data: { state: "running", operationId: "op-1" } },
                compactionEpisode: {
                  id: "entry-9",
                  operationId: "op-1",
                  state: "running",
                  phase: "compacting",
                  requestSource: "auto",
                },
              },
            },
          ],
        },
      },
    };
  }

  function completedEpisodeRow() {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-9",
              content: "",
              createdAt: new Date(0),
              custom: {
                system: { type: "compaction", data: { state: "completed", operationId: "op-1" } },
                compactionEpisode: {
                  id: "entry-9",
                  operationId: "op-1",
                  state: "completed",
                  phase: "completed",
                  requestSource: "user",
                },
              },
            },
          ],
        },
      },
    };
  }

  // jsdom has no canvas; the episode card's sweep paints into this double.
  let canvasDouble: ReturnType<typeof installCanvasDouble>;
  const episodeCard = () => document.querySelector<HTMLElement>("[data-compaction-episode]");

  beforeEach(() => {
    assistantUi.message = {};
    compaction.live = false;
    compaction.banner = false;
    thread.isRunning = false;
    canvasDouble = installCanvasDouble();
  });

  afterEach(() => {
    canvasDouble.restore();
  });

  it("renders the episode while the runtime says a compaction is running", () => {
    compaction.live = true;
    compactingEpisodeRow();

    render(<InlineSystemTimeline />);

    const card = episodeCard();
    expect(card).toHaveAttribute("data-compaction-episode", "entry-9");
    expect(card).toHaveAttribute("data-phase", "compacting");
    expect(screen.getByRole("status")).toHaveAttribute("data-state", "working");
  });

  it("renders it on a running thread too, with no live flag", () => {
    // The two signals are independent: a client can be attached to a run
    // without having seen the compaction start frame.
    thread.isRunning = true;
    compactingEpisodeRow();

    render(<InlineSystemTimeline />);

    expect(episodeCard()).toHaveAttribute("data-phase", "compacting");
  });

  it("stands down when nothing says a compaction is actually running", () => {
    // The process that was compacting died; its episode never got an outcome.
    // A permanent "compacting" is worse than no indicator at all.
    compactingEpisodeRow();

    render(<InlineSystemTimeline />);

    expect(episodeCard()).toBeNull();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("always renders a finished episode, live flag or not", () => {
    // The outcome is the part the person actually wanted, and it is durable:
    // it renders on a reload, on a read-only transcript and on another client.
    completedEpisodeRow();

    render(<InlineSystemTimeline />);

    const card = episodeCard();
    expect(card).toHaveAttribute("data-phase", "completed");
    expect(card).toHaveAttribute("data-compaction-episode", "entry-9");
  });

  it("lands mid-episode in the compacting phase, then follows the outcome in", () => {
    // A client that loads (or reconnects) while a compaction is in flight has
    // only the request entry. It must render "compacting" from that alone, and
    // switch when the completion arrives over the live feed.
    compaction.live = true;
    compactingEpisodeRow();
    const first = render(<InlineSystemTimeline />);
    expect(episodeCard()).toHaveAttribute("data-phase", "compacting");
    first.unmount();

    // The completion arrives over the live feed. Same episode id, new phase --
    // the row never changes identity, which is what the rendered component
    // relies on to keep its canvas alive (proved directly in
    // compaction-episode.test.tsx, where this harness's module-level fixture
    // does not force a fresh mount).
    completedEpisodeRow();
    render(<InlineSystemTimeline />);
    const card = episodeCard();
    expect(card).toHaveAttribute("data-phase", "completed");
    expect(card).toHaveAttribute("data-compaction-episode", "entry-9");
  });
});
