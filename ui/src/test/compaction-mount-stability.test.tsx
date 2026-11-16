import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The compaction episode mounts ONCE.
 *
 * The operator's requirement of 2026-09-16: "make sure the ui mounts all of
 * that in a stable way, so it doesnt jump or re-draw as the transitions and
 * events happen." The open card holds a ribbon whose CSS animation runs for
 * as long as its element does, so a remount is not a cosmetic detail: it
 * restarts the sweep from its first frame and shows as a blink in the middle
 * of the transcript.
 *
 * `compaction-episode.test.tsx` already pins the component against a `rerender`
 * with a hand-built episode prop. This file pins the layer above it -- the real
 * converter feeding the real system-row renderers through the REAL keying --
 * across every event that changes the entry list while an episode is open:
 * the `requested`, `running` and `completed` entries, pi's boundary marker,
 * live transcript pushes, a `chat.history.page` refetch that re-delivers the
 * same rows as fresh objects, a reconnect, and a refetch that duplicates or
 * reorders rows.
 *
 * Mounts are counted by DOM node identity: the episode's root and its light (a
 * remount replaces both). The row stays under the result pill, so the light
 * keeps its identity through the outcome too.
 */

const holder = vi.hoisted(() => ({ MessageContext: undefined as unknown as React.Context<unknown> }));
const thread = vi.hoisted(() => ({ isRunning: false }));
const compactionFlags = vi.hoisted(() => ({ live: false, banner: false }));
const gateway = vi.hoisted(() => ({ request: vi.fn() }));
const renders = vi.hoisted(() => ({ card: 0 }));

// A render counter around the real card. The card is not memoised, so a render
// of this wrapper is a render of the card; the DOM it produces is unchanged.
vi.mock("@/components/chat/CompactionEpisodeCard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/chat/CompactionEpisodeCard")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    CompactionEpisodeCard: (props: Parameters<typeof actual.CompactionEpisodeCard>[0]) => {
      renders.card += 1;
      return createElement(actual.CompactionEpisodeCard, props);
    },
  };
});

// The message context assistant-ui gives each row. The real Thread renders one
// message component per converted message, keyed on the message id; the mini
// thread below does exactly that, so a key change shows up here as it would on
// screen.
vi.mock("@assistant-ui/react", async () => {
  const { createContext, useContext } = await import("react");
  const MessageContext = createContext<unknown>({});
  holder.MessageContext = MessageContext;
  return { useMessage: () => useContext(MessageContext) };
});

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: thread.isRunning } }),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:aa:mount-stability" }),
  useChatIsCompacting: () => compactionFlags.live,
  useChatCompactionBannerVisible: () => compactionFlags.banner,
}));

import type { ReactElement } from "react";
import { InlineSystemTimeline, SystemMessage } from "@/components/assistant-ui/thread/SystemMessage";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";
import type { LiveCompaction } from "@/lib/compaction-episode";
import {
  findThreadEntryElement,
  findThreadNavigationTargetByEntryId,
} from "@/components/assistant-ui/thread/thread-navigation";

const REDUCTION = { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 };

function statusRow(params: {
  entryId: string;
  seq: number;
  state: string;
  operationId?: string;
  requestSource?: string;
  requestedBy?: string;
  reason?: string;
  reductiveness?: typeof REDUCTION;
}): RawChatMessage {
  return {
    role: "system",
    content: `[system] Conversation compaction ${params.state}.`,
    messageId: params.entryId,
    transcriptSeqs: [params.seq],
    entryLocators: [{ entryId: params.entryId }],
    system: {
      type: "compaction",
      severity: "info",
      data: {
        source: "compaction",
        event: "status",
        state: params.state,
        ...(params.operationId ? { operationId: params.operationId } : {}),
        ...(params.requestSource ? { requestSource: params.requestSource } : {}),
        ...(params.requestedBy ? { requestedBy: params.requestedBy } : {}),
        ...(params.reason ? { reason: params.reason } : {}),
        ...(params.reductiveness
          ? { reportStatus: "persisted", details: { reductiveness: params.reductiveness } }
          : {}),
      },
    },
  } as RawChatMessage;
}

/** The compaction boundary marker pi writes at the fold. */
function markerRow(params: { entryId: string; seq: number }): RawChatMessage {
  return {
    role: "system",
    content: "[Compaction]",
    messageId: params.entryId,
    transcriptSeqs: [params.seq],
    entryLocators: [{ entryId: params.entryId }],
    compaction: { id: params.entryId },
  } as RawChatMessage;
}

function userRow(params: { entryId: string; seq: number; text: string }): RawChatMessage {
  return {
    role: "user",
    content: params.text,
    messageId: params.entryId,
    transcriptSeqs: [params.seq],
    entryLocators: [{ entryId: params.entryId }],
  } as RawChatMessage;
}

function assistantRow(params: {
  entryId: string;
  seq?: number;
  text: string;
  liveTail?: boolean;
}): RawChatMessage {
  return {
    role: "assistant",
    content: params.text,
    messageId: params.entryId,
    ...(params.seq === undefined ? {} : { transcriptSeqs: [params.seq] }),
    ...(params.liveTail ? { liveTail: true } : {}),
  } as RawChatMessage;
}

/** What a refetch hands back: the same rows, none of the same objects. */
function refetched(rows: RawChatMessage[]): RawChatMessage[] {
  return rows.map((row) => structuredClone(row));
}

/**
 * The thread, reduced to what decides a remount: one converted message per row,
 * keyed by message id as the thread's `ThreadMessageList` keys it (assistant-ui's
 * own list keys by position and is no longer drawn), with the system rows
 * rendered by the real `SystemMessage` and the folded system markers by the
 * real `InlineSystemTimeline`.
 */
function MiniThread({ rows, live }: { rows: RawChatMessage[]; live?: LiveCompaction | null }): ReactElement {
  const messages = convertToThreadMessages(rows, { liveCompaction: live ?? null });
  const Provider = (holder.MessageContext as React.Context<unknown>).Provider;
  return (
    <div data-testid="thread">
      {messages.map((message) => (
        <Provider key={message.id} value={message}>
          {message.role === "system" ? <SystemMessage /> : <InlineSystemTimeline />}
        </Provider>
      ))}
    </div>
  );
}

const shell = () => document.querySelector<HTMLElement>("[data-compaction-episode]");
const ribbon = () => document.querySelector<HTMLElement>("[data-compaction-episode] .compaction-ribbon-glow");

describe("the compaction episode mounts once", () => {
  beforeEach(() => {
    gateway.request.mockReset();
    gateway.request.mockResolvedValue({ reports: [] });
    renders.card = 0;
    thread.isRunning = false;
    compactionFlags.live = false;
    compactionFlags.banner = false;
  });

  it("survives every event of a live episode with one DOM node and one ribbon", () => {
    // Unique ids and seqs per scenario: the converter's cache is module-level.
    const base = [
      assistantRow({ entryId: "a-live-1", seq: 100, text: "Earlier reply." }),
      userRow({ entryId: "u-live-1", seq: 101, text: "/compact" }),
    ];
    const requested = statusRow({
      entryId: "s-live-req",
      seq: 102,
      state: "requested",
      operationId: "op-live",
      requestSource: "user",
      requestedBy: "operator",
    });
    const running = statusRow({ entryId: "s-live-run", seq: 103, state: "running", operationId: "op-live" });
    const marker = markerRow({ entryId: "cmp-live", seq: 104 });
    const completed = statusRow({
      entryId: "s-live-done",
      seq: 105,
      state: "completed",
      operationId: "op-live",
      reductiveness: REDUCTION,
    });

    // The request lands. The runtime has said a compaction is running.
    compactionFlags.live = true;
    thread.isRunning = true;
    const { rerender } = render(<MiniThread rows={[...base, requested]} />);
    const node = shell();
    const sweep = ribbon();
    expect(node).toHaveAttribute("data-compaction-episode", "op-live");
    expect(node).toHaveAttribute("data-phase", "compacting");
    expect(sweep).not.toBeNull();

    // The root never changes, and neither does the light: the result fades
    // its row out under the pill rather than replacing it.
    const stillTheSame = (why: string) => {
      expect(shell(), why).toBe(node);
      expect(ribbon(), why).toBe(sweep);
    };

    // The running edge.
    rerender(<MiniThread rows={[...base, requested, running]} />);
    stillTheSame("running edge");
    expect(node).toHaveAttribute("data-phase", "compacting");

    // A live transcript push while the compaction runs: an overlay row with no
    // durable sequence of its own. It must not retire the open episode.
    const live = [...base, requested, running, assistantRow({ entryId: "a-live-tail", text: "Wor", liveTail: true })];
    rerender(<MiniThread rows={live} />);
    stillTheSame("live transcript push");

    // ... and the same overlay row growing, which is the per-chunk case.
    rerender(
      <MiniThread
        rows={[...base, requested, running, assistantRow({ entryId: "a-live-tail", text: "Working on it", liveTail: true })]}
      />,
    );
    stillTheSame("live transcript push grows");

    // pi's boundary marker lands an instant before the completed edge.
    rerender(<MiniThread rows={[...base, requested, running, marker]} />);
    stillTheSame("boundary marker");
    expect(node, "the bare divider must not flash between the bar and the result").toHaveAttribute(
      "data-phase",
      "compacting",
    );

    // The completed edge, with the real figures.
    const whole = [...base, requested, running, marker, completed];
    rerender(<MiniThread rows={whole} />);
    stillTheSame("completed edge");
    expect(node).toHaveAttribute("data-phase", "completed");
    expect(node).toHaveAttribute("data-entry-id", "cmp-live");

    // The runtime's liveness flags drop once the work is done.
    compactionFlags.live = false;
    thread.isRunning = false;
    rerender(<MiniThread rows={whole} />);
    stillTheSame("liveness flags drop");

    // A chat.history.page refetch: same rows, all fresh objects.
    rerender(<MiniThread rows={refetched(whole)} />);
    stillTheSame("history refetch");

    // A reconnect that re-delivers the page and duplicates the tail rows.
    rerender(<MiniThread rows={[...refetched(whole), refetched([marker, completed])].flat()} />);
    stillTheSame("reconnect with duplicates");
    expect(node).toHaveAttribute("data-phase", "completed");
  });

  it("lands \"Go to compaction\" on the node that has been mounted all along", () => {
    // The boundary marker is folded onto the episode, so the episode's card is
    // the only thing that owns that entry id. Navigation must resolve to it,
    // and it must be the same element the request mounted.
    const base = [userRow({ entryId: "u-nav-1", seq: 800, text: "/compact" })];
    const requested = statusRow({
      entryId: "s-nav-req",
      seq: 801,
      state: "requested",
      operationId: "op-nav",
      requestSource: "user",
    });
    const running = statusRow({ entryId: "s-nav-run", seq: 802, state: "running", operationId: "op-nav" });
    const marker = markerRow({ entryId: "cmp-nav", seq: 803 });
    const completed = statusRow({
      entryId: "s-nav-done",
      seq: 804,
      state: "completed",
      operationId: "op-nav",
      reductiveness: REDUCTION,
    });

    compactionFlags.live = true;
    const { container, rerender } = render(<MiniThread rows={[...base, requested, running]} />);
    const node = shell();

    const whole = [...base, requested, running, marker, completed];
    compactionFlags.live = false;
    rerender(<MiniThread rows={whole} />);
    expect(shell(), "the card survives to the result").toBe(node);

    const target = findThreadNavigationTargetByEntryId(convertToThreadMessages(whole), "cmp-nav");
    expect(target).toEqual({ kind: "entry", id: "cmp-nav" });
    expect(findThreadEntryElement(container, "cmp-nav"), "navigation lands on the mounted card").toBe(node);
  });

  it("keeps one node when a refetch delivers the episode's edges out of order", () => {
    const base = [userRow({ entryId: "u-order-1", seq: 200, text: "/compact" })];
    const requested = statusRow({
      entryId: "s-order-req",
      seq: 201,
      state: "requested",
      operationId: "op-order",
      requestSource: "user",
    });
    const running = statusRow({ entryId: "s-order-run", seq: 202, state: "running", operationId: "op-order" });

    compactionFlags.live = true;
    const { rerender } = render(<MiniThread rows={[...base, requested, running]} />);
    const node = shell();
    const sweep = ribbon();
    expect(node).toHaveAttribute("data-compaction-episode", "op-order");

    // The same two edges, the running one first. The episode's identity is the
    // REQUEST's, wherever the request sits in the delivered page.
    rerender(<MiniThread rows={[...base, running, requested]} />);
    expect(shell(), "out-of-order refetch").toBe(node);
    expect(ribbon(), "out-of-order refetch").toBe(sweep);
    expect(shell()).toHaveAttribute("data-compaction-episode", "op-order");
  });

  it("keeps one node when a refetch duplicates the request row", () => {
    const base = [userRow({ entryId: "u-dupe-1", seq: 300, text: "/compact" })];
    const requested = statusRow({
      entryId: "s-dupe-req",
      seq: 301,
      state: "requested",
      operationId: "op-dupe",
      requestSource: "user",
    });
    const running = statusRow({ entryId: "s-dupe-run", seq: 302, state: "running", operationId: "op-dupe" });

    compactionFlags.live = true;
    const { rerender } = render(<MiniThread rows={[...base, requested, running]} />);
    const node = shell();
    const sweep = ribbon();

    rerender(<MiniThread rows={[...base, requested, refetched([requested])[0], running]} />);
    expect(document.querySelectorAll("[data-compaction-episode]"), "one card per episode").toHaveLength(1);
    expect(shell(), "duplicated request row").toBe(node);
    expect(ribbon(), "duplicated request row").toBe(sweep);
  });

  it("keeps the card through the gap between the end event and the completed entry", () => {
    // The runtime emits `chat.compaction.end` BEFORE it writes the `completed`
    // entry (`runtime/src/agents/pi-embedded-runner/run.ts`: emitCompactionActivity
    // phase "end", then writeDurableOverflowCompactionStatus). For those frames
    // the episode is still "compacting" and nothing says a compaction is
    // running. The card must not vanish and come back: that is a remount at the
    // most visible moment of the episode.
    const base = [userRow({ entryId: "u-gap-1", seq: 400, text: "/compact" })];
    const requested = statusRow({
      entryId: "s-gap-req",
      seq: 401,
      state: "requested",
      operationId: "op-gap",
      requestSource: "user",
    });
    const running = statusRow({ entryId: "s-gap-run", seq: 402, state: "running", operationId: "op-gap" });
    const marker = markerRow({ entryId: "cmp-gap", seq: 403 });
    const completed = statusRow({
      entryId: "s-gap-done",
      seq: 404,
      state: "completed",
      operationId: "op-gap",
      reductiveness: REDUCTION,
    });

    compactionFlags.live = true;
    thread.isRunning = false;
    const { rerender } = render(<MiniThread rows={[...base, requested, running]} />);
    const node = shell();
    const sweep = ribbon();
    expect(node).toHaveAttribute("data-compaction-episode", "op-gap");

    // The end event lands first. The transcript has not moved yet.
    compactionFlags.live = false;
    rerender(<MiniThread rows={[...base, requested, running]} />);
    expect(shell(), "the end event arrives before the completed entry").toBe(node);
    expect(ribbon(), "the end event arrives before the completed entry").toBe(sweep);

    // Then the boundary, then the outcome.
    rerender(<MiniThread rows={[...base, requested, running, marker]} />);
    expect(shell(), "boundary after the end event").toBe(node);
    rerender(<MiniThread rows={[...base, requested, running, marker, completed]} />);
    expect(shell(), "outcome after the end event").toBe(node);
    expect(node).toHaveAttribute("data-phase", "completed");
  });

  it("keeps one node from the live card, through the entries that replace it, to the result", () => {
    // A run that only compacts writes its entries after its call, so the card is first drawn from the tab's live
    // record (hooks/useLiveCompaction.ts), keyed by the episode's operation id, which is the id the entries carry.
    // The hand-over to them must not remount it: that restarts the light and fades the row out and in again, at the
    // most visible moment of the compaction.
    const base = [
      assistantRow({ entryId: "a-handoff-1", seq: 600, text: "Earlier reply." }),
      userRow({ entryId: "u-handoff-1", seq: 601, text: "/compact" }),
    ];
    const live: LiveCompaction = { operationId: "op-handoff", stage: "running", requestSource: "user" };
    const requested = statusRow({
      entryId: "s-handoff-req",
      seq: 602,
      state: "requested",
      operationId: "op-handoff",
      requestSource: "user",
    });
    const running = statusRow({ entryId: "s-handoff-run", seq: 603, state: "running", operationId: "op-handoff" });
    const marker = markerRow({ entryId: "cmp-handoff", seq: 604 });
    const completed = statusRow({
      entryId: "s-handoff-done",
      seq: 605,
      state: "completed",
      operationId: "op-handoff",
      reductiveness: REDUCTION,
    });

    compactionFlags.live = true;
    thread.isRunning = false;
    const { rerender } = render(<MiniThread rows={base} live={live} />);
    const node = shell();
    const sweep = ribbon();
    expect(node).toHaveAttribute("data-compaction-episode", "op-handoff");
    expect(node).toHaveAttribute("data-phase", "compacting");
    expect(document.querySelectorAll("[data-compaction-episode]"), "one card").toHaveLength(1);

    // The entries land (the live record has not been cleared yet): the live row yields, the card stays.
    rerender(<MiniThread rows={[...base, requested, running]} live={live} />);
    expect(shell(), "the first entries land").toBe(node);
    expect(ribbon(), "the first entries land").toBe(sweep);
    expect(document.querySelectorAll("[data-compaction-episode]"), "one card, not two").toHaveLength(1);

    // The record is cleared with the entries still open, then the compaction and its outcome.
    rerender(<MiniThread rows={[...base, requested, running]} live={null} />);
    expect(shell(), "the record clears").toBe(node);
    rerender(<MiniThread rows={[...base, requested, running, marker, completed]} live={null} />);
    expect(shell(), "the outcome").toBe(node);
    expect(ribbon(), "the outcome").toBe(sweep);
    expect(node).toHaveAttribute("data-phase", "completed");
  });

  it("keeps one node when the live record names its episode after the card is drawn, and a stage changes", () => {
    const base = [userRow({ entryId: "u-named-1", seq: 610, text: "/compact" })];
    compactionFlags.live = true;
    thread.isRunning = false;
    const { rerender } = render(<MiniThread rows={base} live={{ operationId: "op-named", stage: "requested" }} />);
    const node = shell();
    const sweep = ribbon();

    // The runtime's start moves the same episode to its running stage: a CSS cross-fade, not a new element.
    rerender(<MiniThread rows={base} live={{ operationId: "op-named", stage: "running", requestSource: "user" }} />);
    expect(shell()).toBe(node);
    expect(ribbon()).toBe(sweep);
    expect(node).toHaveAttribute("data-phase", "compacting");
    expect(screen.getByRole("status")).toHaveTextContent("Compacting");
  });

  it("draws one card, and no second, when the live record has not named its episode yet", () => {
    const base = [userRow({ entryId: "u-unnamed-1", seq: 620, text: "/compact" })];
    compactionFlags.live = true;
    const { rerender } = render(<MiniThread rows={base} live={{ stage: "requested", requestSource: "user" }} />);
    expect(document.querySelectorAll("[data-compaction-episode]")).toHaveLength(1);

    // Naming the episode is the one time the key changes: one card still, never two.
    rerender(<MiniThread rows={base} live={{ operationId: "op-unnamed", stage: "running", requestSource: "user" }} />);
    expect(document.querySelectorAll("[data-compaction-episode]")).toHaveLength(1);
    expect(shell()).toHaveAttribute("data-compaction-episode", "op-unnamed");
  });

  it("draws the live card although no turn runs, because the chat says a compaction does", () => {
    // The stale guard stands an open durable row down when nothing says it is live. The live record is what says so.
    const base = [userRow({ entryId: "u-guard-1", seq: 630, text: "/compact" })];
    thread.isRunning = false;
    compactionFlags.live = true;
    render(<MiniThread rows={base} live={{ operationId: "op-guard", stage: "running" }} />);
    expect(shell()).not.toBeNull();
  });

  it("stands down an open episode that has never been live", () => {
    // The control for the latch above, and the rule it must not weaken: a
    // transcript loaded from history whose compaction was abandoned has no
    // liveness signal at any point, and draws nothing.
    const rows = [
      userRow({ entryId: "u-cold-1", seq: 450, text: "/compact" }),
      statusRow({
        entryId: "s-cold-run",
        seq: 451,
        state: "running",
        operationId: "op-cold",
        requestSource: "user",
      }),
    ];
    compactionFlags.live = false;
    thread.isRunning = false;
    const { rerender } = render(<MiniThread rows={rows} />);
    expect(shell()).toBeNull();
    rerender(<MiniThread rows={refetched(rows)} />);
    expect(shell(), "a refetch does not make a dead episode live").toBeNull();
  });

  it("still retires a stale open episode a later durable row proves dead", () => {
    // The control for the test above: the guard that hides an abandoned
    // compaction must keep working, or the fix for the blink would leave a
    // transcript claiming forever that it is compacting.
    const rows = [
      userRow({ entryId: "u-stale-1", seq: 500, text: "/compact" }),
      statusRow({
        entryId: "s-stale-run",
        seq: 501,
        state: "running",
        operationId: "op-stale",
        requestSource: "user",
      }),
      assistantRow({ entryId: "a-stale-1", seq: 502, text: "A later durable turn." }),
    ];
    compactionFlags.live = false;
    thread.isRunning = false;
    render(<MiniThread rows={rows} />);
    expect(shell()).toBeNull();
  });
});

describe("the compaction episode does not redraw on unrelated thread traffic", () => {
  beforeEach(() => {
    gateway.request.mockReset();
    gateway.request.mockResolvedValue({ reports: [] });
    renders.card = 0;
    thread.isRunning = false;
    compactionFlags.live = false;
    compactionFlags.banner = false;
  });

  it("renders once per episode state and not at all for the thread's own traffic", () => {
    const base = [userRow({ entryId: "u-draw-1", seq: 600, text: "/compact" })];
    const requested = statusRow({
      entryId: "s-draw-req",
      seq: 601,
      state: "requested",
      operationId: "op-draw",
      requestSource: "user",
    });
    const running = statusRow({ entryId: "s-draw-run", seq: 602, state: "running", operationId: "op-draw" });

    compactionFlags.live = true;
    const { rerender } = render(<MiniThread rows={[...base, requested]} />);
    expect(renders.card, "the request draws the card once").toBe(1);

    // The parent re-renders with nothing changed: an idle tick, a resource
    // sample, any context above the thread.
    rerender(<MiniThread rows={[...base, requested]} />);
    rerender(<MiniThread rows={[...base, requested]} />);
    expect(renders.card, "an idle parent re-render must not reach the card").toBe(1);

    // The live overlay pushes while the compaction runs: the agent's partial
    // reply growing chunk by chunk. None of it is the episode's business.
    for (const text of ["W", "Wor", "Working", "Working on it"]) {
      rerender(
        <MiniThread
          rows={[...base, requested, assistantRow({ entryId: "a-draw-tail", text, liveTail: true })]}
        />,
      );
    }
    expect(renders.card, "live transcript pushes must not reach the card").toBe(1);

    // The episode's own state change draws it exactly once more.
    rerender(
      <MiniThread
        rows={[
          ...base,
          requested,
          running,
          assistantRow({ entryId: "a-draw-tail", text: "Working on it", liveTail: true }),
        ]}
      />,
    );
    expect(renders.card, "the running edge draws the card once").toBe(2);

    // ... and the overlay keeps growing behind it.
    for (const text of ["Working on it n", "Working on it now"]) {
      rerender(
        <MiniThread
          rows={[...base, requested, running, assistantRow({ entryId: "a-draw-tail", text, liveTail: true })]}
        />,
      );
    }
    expect(renders.card, "still nothing from the overlay").toBe(2);
  });

  it("does not redraw a settled result when the thread carries on", () => {
    const base = [userRow({ entryId: "u-settled-1", seq: 700, text: "/compact" })];
    const requested = statusRow({
      entryId: "s-settled-req",
      seq: 701,
      state: "requested",
      operationId: "op-settled",
      requestSource: "user",
    });
    const running = statusRow({ entryId: "s-settled-run", seq: 702, state: "running", operationId: "op-settled" });
    const marker = markerRow({ entryId: "cmp-settled", seq: 703 });
    const completed = statusRow({
      entryId: "s-settled-done",
      seq: 704,
      state: "completed",
      operationId: "op-settled",
      reductiveness: REDUCTION,
    });
    const episodeRows = [...base, requested, running, marker, completed];

    compactionFlags.live = false;
    const { rerender } = render(<MiniThread rows={episodeRows} />);
    expect(renders.card, "the settled result draws once").toBe(1);

    // Everything that follows a compaction: the reply, its chunks, and the
    // durable rows that land after it. None of them is the result's business.
    for (const text of ["He", "Here", "Here you go"]) {
      rerender(<MiniThread rows={[...episodeRows, assistantRow({ entryId: "a-settled-tail", text, liveTail: true })]} />);
    }
    expect(renders.card, "the reply streaming behind it").toBe(1);

    rerender(
      <MiniThread
        rows={[...episodeRows, assistantRow({ entryId: "a-settled-durable", seq: 705, text: "Here you go" })]} />,
    );
    expect(renders.card, "a durable row landing after it").toBe(1);

    // A history refetch hands back the same rows as fresh objects: the
    // converter's fingerprint says nothing changed, so nothing redraws.
    rerender(
      <MiniThread
        rows={[...refetched(episodeRows), assistantRow({ entryId: "a-settled-durable", seq: 705, text: "Here you go" })]} />,
    );
    expect(renders.card, "a history refetch of identical rows").toBe(1);
  });
});
