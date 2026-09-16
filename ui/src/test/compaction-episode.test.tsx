import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: vi.fn() }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:aa:episode" }),
}));

import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import { installCanvasDouble } from "./compaction-bar-doubles";
import {
  deriveCompactionEpisode,
  groupCompactionEpisodes,
  isOpenCompactionState,
  type CompactionEpisode,
  type CompactionStatusEdge,
} from "@/lib/compaction-episode";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";

/**
 * One component per compaction episode, derived from the durable entries.
 *
 * The operator's complaint of 2026-09-16: a floating "Compaction requested"
 * pill, then the agent's thinker, then a "Compacting the conversation" pill,
 * three loose chips that did not agree and did not survive a reload. The
 * component that replaces them covers the whole episode -- the request, the
 * work, the outcome -- so it MUST keep one DOM node across the phases: the
 * animation canvas mounts once and is torn down only at a final phase.
 */

const REDUCTION = { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 };

function statusRow(params: {
  entryId: string;
  seq: number;
  state: string;
  operationId?: string;
  requestSource?: string;
  requestedBy?: string;
  reason?: string;
  /** The completed entry's diagnostics, as the runtime writes them. */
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

/** The compaction boundary marker pi writes: the summary entry, tagged for the divider. */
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

type ConvertedCustom = Record<string, unknown> | undefined;

function customsIn(messages: RawChatMessage[]): ConvertedCustom[] {
  return convertToThreadMessages(messages).flatMap((message) => {
    const custom = (message.metadata as { custom?: Record<string, unknown> } | undefined)?.custom;
    const timeline = (custom?.timelineAfter ?? []) as Array<{ custom?: Record<string, unknown> }>;
    return [custom, ...timeline.map((row) => row.custom)];
  });
}

function episodesIn(messages: RawChatMessage[]) {
  return customsIn(messages)
    .map((custom) => custom?.compactionEpisode as CompactionEpisode | undefined)
    .filter((episode): episode is CompactionEpisode => Boolean(episode));
}

function dividersIn(messages: RawChatMessage[]) {
  return customsIn(messages)
    .map((custom) => custom?.compaction as { id?: string } | undefined)
    .filter((marker): marker is { id?: string } => Boolean(marker));
}

describe("deriving an episode", () => {
  it("takes its identity from the request and its phase from the outcome", () => {
    const edges: CompactionStatusEdge[] = [
      { id: "e1", state: "requested", operationId: "op-1", requestSource: "user", requestedBy: "op" },
      { id: "e2", state: "running", operationId: "op-1" },
      { id: "e3", state: "completed", operationId: "op-1" },
    ];
    expect(deriveCompactionEpisode(edges)).toMatchObject({
      id: "e1",
      operationId: "op-1",
      state: "completed",
      phase: "completed",
      requestSource: "user",
      requestedBy: "op",
    });
  });

  it("renders a request with no outcome as compacting", () => {
    // This is the load-mid-compaction case: a client that arrives with only the
    // request entry must land in the right phase from persisted state alone,
    // with no live event to adopt.
    expect(isOpenCompactionState("requested")).toBe(true);
    const episode = deriveCompactionEpisode([
      { id: "e1", state: "requested", operationId: "op-1", requestSource: "auto" },
    ]);
    expect(episode?.phase).toBe("compacting");
  });

  it("carries the outcome's figures from the completed edge", () => {
    const episode = deriveCompactionEpisode([
      { id: "e1", state: "requested", operationId: "op-1", requestSource: "user" },
      { id: "e2", state: "running", operationId: "op-1" },
      { id: "e3", state: "completed", operationId: "op-1", completion: { operationId: "op-1", reduction: REDUCTION } },
    ]);
    expect(episode?.completion).toEqual({ operationId: "op-1", reduction: REDUCTION });
    expect(deriveCompactionEpisode([{ id: "e1", state: "requested", operationId: "op-1" }])?.completion).toBeUndefined();
  });

  it("a later edge never blanks who asked", () => {
    const episode = deriveCompactionEpisode([
      { id: "e1", state: "requested", operationId: "op-1", requestSource: "agent" },
      { id: "e2", state: "failed", operationId: "op-1", reason: "provider refused" },
    ]);
    expect(episode).toMatchObject({ requestSource: "agent", phase: "failed", reason: "provider refused" });
  });

  it("two episodes in a row are two episodes", () => {
    const episodes = groupCompactionEpisodes([
      { id: "a1", state: "requested", operationId: "op-1" },
      { id: "a2", state: "completed", operationId: "op-1" },
      { id: "b1", state: "requested", operationId: "op-2" },
      { id: "b2", state: "completed", operationId: "op-2" },
    ]);
    expect(episodes.map((episode) => episode.id)).toEqual(["a1", "b1"]);
  });

  it("never merges entries that carry no join key", () => {
    // pi wrote lifecycle entries before the operation id existed. Folding those
    // into one phantom episode would put a single component over several
    // unrelated compactions.
    const episodes = groupCompactionEpisodes([
      { id: "x1", state: "running" },
      { id: "x2", state: "running" },
    ]);
    expect(episodes).toHaveLength(2);
  });
});

describe("the converter's episode fold", () => {
  it("keeps exactly one row per episode, anchored on the request", () => {
    const episodes = episodesIn([
      { role: "user", content: "hello", messageId: "u1", transcriptSeqs: [1] } as RawChatMessage,
      statusRow({ entryId: "e1", seq: 2, state: "requested", operationId: "op-1", requestSource: "user" }),
      statusRow({ entryId: "e2", seq: 3, state: "running", operationId: "op-1" }),
      statusRow({ entryId: "e3", seq: 4, state: "completed", operationId: "op-1" }),
    ]);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({ id: "e1", phase: "completed" });
  });

  it("anchors on the episode's FIRST edge at every phase", () => {
    // The property the animation depends on: as edges are appended the rendered
    // identity must stay the request's, never move to the newest edge. Each
    // scenario uses its own entry ids because the converter keeps per-entry
    // state between calls, so a reused id would return the earlier snapshot.
    const scenario = (prefix: string, states: string[]) => {
      const rows: RawChatMessage[] = [
        { role: "user", content: "hello", messageId: `${prefix}0`, transcriptSeqs: [1] } as RawChatMessage,
        ...states.map((state, index) =>
          statusRow({
            entryId: `${prefix}${index + 1}`,
            seq: index + 2,
            state,
            operationId: `op-${prefix}`,
            ...(index === 0 ? { requestSource: "user" } : {}),
          }),
        ),
      ];
      const episode = episodesIn(rows)[0];
      return { id: episode?.id, phase: episode?.phase };
    };

    expect(scenario("q", ["requested"])).toEqual({ id: "q1", phase: "compacting" });
    expect(scenario("r", ["requested", "running"])).toEqual({ id: "r1", phase: "compacting" });
    expect(scenario("s", ["requested", "running", "completed"])).toEqual({ id: "s1", phase: "completed" });
    expect(scenario("t", ["requested", "running", "failed"])).toEqual({ id: "t1", phase: "failed" });
  });

  it("retires an unclosed episode that a later durable row proves stale", () => {
    // The process compacting died; nothing is going to write the outcome, and a
    // permanent "compacting" is worse than no indicator at all.
    const episodes = episodesIn([
      statusRow({ entryId: "e1", seq: 1, state: "requested", operationId: "op-1", requestSource: "auto" }),
      { role: "assistant", content: "carried on", messageId: "a1", transcriptSeqs: [2] } as RawChatMessage,
    ]);
    expect(episodes).toHaveLength(0);
  });

  it("folds the compaction boundary onto the episode, so one compaction draws one result", () => {
    // The transcript order: requested, running, the boundary marker pi writes
    // (the summary entry), then completed. The episode's result state IS the
    // divider, so the marker row is dropped and its entry id, its completion
    // and its locator travel on the episode instead.
    const rows = [
      { role: "user", content: "hello", messageId: "u1", transcriptSeqs: [1] } as RawChatMessage,
      statusRow({ entryId: "m1", seq: 2, state: "requested", operationId: "op-m", requestSource: "user" }),
      statusRow({ entryId: "m2", seq: 3, state: "running", operationId: "op-m" }),
      markerRow({ entryId: "cmp-m", seq: 4 }),
      statusRow({ entryId: "m3", seq: 5, state: "completed", operationId: "op-m", reductiveness: REDUCTION }),
    ];
    const episodes = episodesIn(rows);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({
      id: "m1",
      phase: "completed",
      compactionEntryId: "cmp-m",
      completion: { operationId: "op-m", reduction: REDUCTION, reportStatus: "persisted" },
    });
    expect(dividersIn(rows)).toHaveLength(0);
    const locators = customsIn(rows)
      .map((custom) => custom?.entryLocators as Array<{ entryId: string }> | undefined)
      .find((list) => list?.some((locator) => locator.entryId === "cmp-m"));
    expect(locators?.[0]).toEqual({ entryId: "m1" });
  });

  it("does not retire the episode for its own boundary landing before the completed edge", () => {
    // The marker and the completed edge are written back to back; a client can
    // hold the marker for an instant before the completion arrives. That
    // instant must not flash the bare divider between the bar and the result.
    const rows = [
      statusRow({ entryId: "n1", seq: 1, state: "requested", operationId: "op-n", requestSource: "user" }),
      statusRow({ entryId: "n2", seq: 2, state: "running", operationId: "op-n" }),
      markerRow({ entryId: "cmp-n", seq: 3 }),
    ];
    const episodes = episodesIn(rows);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({ id: "n1", phase: "compacting", compactionEntryId: "cmp-n" });
    expect(dividersIn(rows)).toHaveLength(0);
  });

  it("leaves a boundary no live episode claims to the divider", () => {
    // The process died after writing the boundary and before the outcome: the
    // episode is stale and retired, and the boundary still has to be shown.
    const rows = [
      statusRow({ entryId: "p1", seq: 1, state: "running", operationId: "op-p" }),
      markerRow({ entryId: "cmp-p", seq: 2 }),
      { role: "assistant", content: "carried on", messageId: "ap", transcriptSeqs: [3] } as RawChatMessage,
    ];
    expect(episodesIn(rows)).toHaveLength(0);
    expect(dividersIn(rows)).toEqual([{ id: "cmp-p", episodeKey: "op-p" }]);

    // And a boundary pi wrote with no lifecycle at all is the divider it always was.
    const bare = [markerRow({ entryId: "cmp-bare", seq: 1 })];
    expect(dividersIn(bare)).toEqual([{ id: "cmp-bare" }]);
  });

  it("claims the boundary for a completed edge that carries no operation id", () => {
    // Transcripts older than the join key: pi wrote running and completed
    // without an operation id. The running edge is its own episode and is
    // retired as stale; the completed edge is paired with the boundary by the
    // converter's completion rule and claims it, so the screen still shows ONE
    // element for the compaction, with the figure.
    const rows = [
      statusRow({ entryId: "o1", seq: 1, state: "running" }),
      markerRow({ entryId: "cmp-o", seq: 2 }),
      statusRow({ entryId: "o2", seq: 3, state: "completed", reductiveness: REDUCTION }),
    ];
    const episodes = episodesIn(rows);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({ id: "o2", phase: "completed", compactionEntryId: "cmp-o" });
    expect(episodes[0].completion?.reduction).toEqual(REDUCTION);
    expect(dividersIn(rows)).toHaveLength(0);
  });

  it("re-converts the same request row when its outcome lands", () => {
    // The converter caches per entry. The episode is derived from LATER rows,
    // so the request row itself never changes when the outcome arrives; the
    // cache has to see the derived phase or it keeps serving "compacting".
    const request = statusRow({ entryId: "c1", seq: 1, state: "requested", operationId: "op-c", requestSource: "user" });
    const running = statusRow({ entryId: "c2", seq: 2, state: "running", operationId: "op-c" });
    expect(episodesIn([request, running])[0]).toMatchObject({ id: "c1", phase: "compacting" });
    const after = episodesIn([
      request,
      running,
      markerRow({ entryId: "cmp-c", seq: 3 }),
      statusRow({ entryId: "c3", seq: 4, state: "completed", operationId: "op-c", reductiveness: REDUCTION }),
    ]);
    expect(after[0]).toMatchObject({ id: "c1", phase: "completed", compactionEntryId: "cmp-c" });
    expect(after[0].completion?.reduction).toEqual(REDUCTION);
  });
});

describe("the episode component", () => {
  // jsdom has no canvas; the double keeps the sweep's paint calls quiet. The
  // bar's own behaviour is pinned in compaction-episode-card.test.tsx.
  let canvasDouble: ReturnType<typeof installCanvasDouble>;
  beforeEach(() => { canvasDouble = installCanvasDouble(); });
  afterEach(() => { canvasDouble.restore(); });

  const episodeRoot = () => document.querySelector<HTMLElement>("[data-compaction-episode]");

  it("keeps the SAME DOM node across requested -> compacting -> completed", () => {
    // The operator's binding constraint: the canvas mounts once. A remount at
    // any phase change restarts the animation and is the bug this pins.
    const episode = {
      id: "entry-1",
      operationId: "op-1",
      state: "requested" as const,
      phase: "compacting" as const,
      requestSource: "user" as const,
    };
    const { rerender } = render(<CompactionEpisodeCard key={episode.id} episode={episode} />);
    const node = episodeRoot();
    const surface = node?.querySelector("canvas");
    expect(node).toHaveAttribute("data-compaction-episode", "entry-1");
    expect(node).toHaveAttribute("data-phase", "compacting");
    expect(surface).not.toBeNull();

    rerender(
      <CompactionEpisodeCard key={episode.id} episode={{ ...episode, state: "running", phase: "compacting" }} />,
    );
    expect(episodeRoot()).toBe(node);
    expect(node?.querySelector("canvas")).toBe(surface);
    expect(node).toHaveAttribute("data-phase", "compacting");

    rerender(
      <CompactionEpisodeCard key={episode.id} episode={{ ...episode, state: "completed", phase: "completed" }} />,
    );
    expect(episodeRoot()).toBe(node);
    expect(node?.querySelector("canvas")).toBe(surface);
    expect(node).toHaveAttribute("data-phase", "completed");
    expect(screen.getByRole("status")).toHaveTextContent("Context compacted");
  });

  it("renders full width, not as a floating chip", () => {
    render(
      <CompactionEpisodeCard
        episode={{ id: "entry-1", state: "requested", phase: "compacting", requestSource: "auto" }}
      />,
    );
    const node = episodeRoot();
    expect(node?.className).toContain("w-full");
    expect(screen.getByRole("status")).toHaveTextContent("Compaction requested");
    expect(node).toHaveAttribute("data-request-source", "auto");
  });

  it("says what came of a failure", () => {
    render(
      <CompactionEpisodeCard
        episode={{ id: "entry-1", state: "failed", phase: "failed", reason: "provider refused" }}
      />,
    );
    expect(episodeRoot()).toHaveAttribute("data-phase", "failed");
    expect(screen.getByRole("status")).toHaveTextContent("Compaction failed");
  });
});
