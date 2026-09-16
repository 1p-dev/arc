import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import {
  deriveCompactionEpisode,
  groupCompactionEpisodes,
  isOpenCompactionState,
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

function statusRow(params: {
  entryId: string;
  seq: number;
  state: string;
  operationId?: string;
  requestSource?: string;
  requestedBy?: string;
  reason?: string;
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
      },
    },
  } as RawChatMessage;
}

function episodesIn(messages: RawChatMessage[]) {
  return convertToThreadMessages(messages)
    .flatMap((message) => {
      const custom = (message.metadata as { custom?: Record<string, unknown> } | undefined)?.custom;
      const timeline = (custom?.timelineAfter ?? []) as Array<{ custom?: Record<string, unknown> }>;
      return [custom, ...timeline.map((row) => row.custom)];
    })
    .map((custom) => custom?.compactionEpisode as { id: string; phase: string } | undefined)
    .filter((episode): episode is { id: string; phase: string } => Boolean(episode));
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
});

describe("the episode component", () => {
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
    const node = screen.getByRole("status");
    expect(node).toHaveAttribute("data-compaction-episode", "entry-1");
    expect(node).toHaveAttribute("data-phase", "compacting");

    rerender(
      <CompactionEpisodeCard key={episode.id} episode={{ ...episode, state: "running", phase: "compacting" }} />,
    );
    expect(screen.getByRole("status")).toBe(node);
    expect(node).toHaveAttribute("data-phase", "compacting");

    rerender(
      <CompactionEpisodeCard key={episode.id} episode={{ ...episode, state: "completed", phase: "completed" }} />,
    );
    expect(screen.getByRole("status")).toBe(node);
    expect(node).toHaveAttribute("data-phase", "completed");
    expect(node).toHaveTextContent("Conversation compacted.");
  });

  it("renders full width, not as a floating chip", () => {
    render(
      <CompactionEpisodeCard
        episode={{ id: "entry-1", state: "requested", phase: "compacting", requestSource: "auto" }}
      />,
    );
    const node = screen.getByRole("status");
    expect(node.className).toContain("w-full");
    expect(node).toHaveTextContent("Compacting. Please wait.");
    expect(node).toHaveAttribute("data-request-source", "auto");
  });

  it("says what came of a failure", () => {
    render(
      <CompactionEpisodeCard
        episode={{ id: "entry-1", state: "failed", phase: "failed", reason: "provider refused" }}
      />,
    );
    expect(screen.getByRole("status")).toHaveAttribute("data-phase", "failed");
  });
});
