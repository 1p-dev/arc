import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:aa:starter" }),
}));

import { CompactionDivider } from "@/components/chat/CompactionDivider";
import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import { deriveCompactionEpisode, type CompactionEpisode } from "@/lib/compaction-episode";
import { compactionStarterText } from "@/lib/compaction-starter";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";

/**
 * What started a compaction, said in the chat's own result (the card and the divider) as it is in the modal's list
 * (task 4.3). The facts are the request entry's `requestSource` and, for an automatic one, its `autoCause` (the start
 * event carries the same), and the report list's `startedBy`. An older automatic compaction has only "auto".
 */

const WORDS = {
  operator: "You asked for it",
  agent: "The agent asked for it",
  trigger: "The conversation passed its compaction point",
  idle: "Made while the chat was idle",
  overflow: "A request did not fit",
  auto: "Made automatically",
} as const;

describe("what started a compaction, in words", () => {
  it.each([
    ["a person's request", { requestSource: "user" }, WORDS.operator],
    ["the agent's request", { requestSource: "agent" }, WORDS.agent],
    ["the trigger", { requestSource: "auto", autoCause: "trigger" }, WORDS.trigger],
    ["idle", { requestSource: "auto", autoCause: "idle" }, WORDS.idle],
    ["a request that did not fit", { requestSource: "auto", autoCause: "overflow" }, WORDS.overflow],
    ["an older automatic compaction, which says only that it was automatic", { requestSource: "auto" }, WORDS.auto],
    ["the report list's own word", { startedBy: "idle" }, WORDS.idle],
  ] as const)("says %s", (_label, facts, text) => {
    expect(compactionStarterText(facts)).toBe(text);
  });

  it("lets what started it win over who asked, and says nothing when nothing says", () => {
    expect(compactionStarterText({ startedBy: "trigger", requestSource: "auto" })).toBe(WORDS.trigger);
    expect(compactionStarterText({ startedBy: "idle", requestSource: "user" })).toBe(WORDS.idle);
    expect(compactionStarterText({})).toBeNull();
  });

  it("gives a cause only to an automatic request", () => {
    expect(deriveCompactionEpisode([{ id: "e1", state: "requested", requestSource: "auto", autoCause: "idle" }])).toMatchObject({
      requestSource: "auto",
      autoCause: "idle",
    });
    // A person's request has no cause, and a cause the UI does not know is not carried.
    expect(deriveCompactionEpisode([{ id: "e1", state: "requested", requestSource: "user", autoCause: "idle" }])?.autoCause).toBeUndefined();
    expect(deriveCompactionEpisode([{ id: "e1", state: "requested", requestSource: "auto", autoCause: "later" }])?.autoCause).toBeUndefined();
    // Later edges never blank it.
    expect(
      deriveCompactionEpisode([
        { id: "e1", state: "requested", requestSource: "auto", autoCause: "trigger" },
        { id: "e2", state: "completed" },
      ])?.autoCause,
    ).toBe("trigger");
  });
});

function requestRow(entryId: string, data: Record<string, unknown>): RawChatMessage {
  return {
    role: "system",
    content: "[system] Conversation compaction requested.",
    messageId: entryId,
    transcriptSeqs: [2],
    entryLocators: [{ entryId }],
    system: {
      type: "compaction",
      severity: "info",
      data: { source: "compaction", event: "status", state: "requested", operationId: `op-${entryId}`, ...data },
    },
  } as RawChatMessage;
}

describe("the converter", () => {
  it("carries the request entry's cause onto the episode", () => {
    const messages = convertToThreadMessages([
      { role: "user", content: "hello", messageId: "starter-u1", transcriptSeqs: [1] } as RawChatMessage,
      requestRow("starter-r1", { requestSource: "auto", autoCause: "idle", requestedAt: "2026-11-13T10:00:00.000Z" }),
    ]);
    const customs = messages.flatMap((message) => {
      const custom = (message.metadata as { custom?: Record<string, unknown> } | undefined)?.custom;
      const timeline = (custom?.timelineAfter ?? []) as Array<{ custom?: Record<string, unknown> }>;
      return [custom, ...timeline.map((row) => row.custom)];
    });
    const episode = customs.map((custom) => custom?.compactionEpisode as CompactionEpisode | undefined).find(Boolean);
    expect(episode).toMatchObject({ requestSource: "auto", autoCause: "idle" });
  });
});

const completion = {
  operationId: "op-1",
  reduction: { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 },
  reportStatus: "persisted" as const,
  reportIndexed: true,
};

function finished(extra: Partial<CompactionEpisode> = {}): CompactionEpisode {
  return {
    id: "entry-1",
    operationId: "op-1",
    state: "completed",
    phase: "completed",
    compactionEntryId: "entry-1",
    completion,
    ...extra,
  };
}

let reports: Record<string, unknown>[];

function listRow(extra: Record<string, unknown> = {}) {
  return {
    sessionKey: "agent:test:aa:starter",
    operationId: "op-1",
    compactionEntryId: "entry-1",
    coveredRange: { firstTurnNo: 1, lastTurnNo: 9, fromTs: null, toTs: null },
    report: "## Summary\n\nWhat happened.",
    createdAt: "2026-11-13T10:00:00.000Z",
    ...extra,
  };
}

beforeEach(() => {
  reports = [listRow()];
  gateway.request.mockReset();
  gateway.request.mockImplementation(async () => ({ ok: true, payload: { reports } }));
});

afterEach(cleanup);

const started = () => document.querySelector<HTMLElement>("[data-compaction-started-by]");

async function openResult() {
  fireEvent.click(screen.getByRole("button", { name: /Context compacted/ }));
  await screen.findByRole("heading", { name: "Compaction result" });
}

describe("the chat's compaction card", () => {
  it.each([
    ["the operator", { requestSource: "user" }, WORDS.operator],
    ["the agent", { requestSource: "agent" }, WORDS.agent],
    ["the trigger", { requestSource: "auto", autoCause: "trigger" }, WORDS.trigger],
    ["idle", { requestSource: "auto", autoCause: "idle" }, WORDS.idle],
    ["a request that did not fit", { requestSource: "auto", autoCause: "overflow" }, WORDS.overflow],
    ["an older automatic compaction", { requestSource: "auto" }, WORDS.auto],
  ] as const)("says in its opened result that %s started it, from the request entry", async (_label, facts, text) => {
    render(<CompactionEpisodeCard episode={finished(facts)} />);
    await openResult();

    expect(started()).toHaveTextContent("What started it");
    expect(started()).toHaveTextContent(text);
  });

  it("says it from the report list when the loaded page has no request entry for it", async () => {
    // A compaction pi made, or one whose request entry is above the loaded page: the list still knows.
    reports = [listRow({ startedBy: "idle", requestSource: "auto" })];
    render(<CompactionEpisodeCard episode={finished()} />);
    await openResult();

    expect(await screen.findByText(WORDS.idle)).toBeInTheDocument();
    expect(started()).toHaveTextContent("What started it");
  });

  it("says nothing of it when nothing says", async () => {
    render(<CompactionEpisodeCard episode={finished()} />);
    await openResult();
    // The report has loaded too, and it did not say either.
    await screen.findByRole("heading", { name: "Compaction history" });

    expect(started()).toBeNull();
    expect(screen.getByText("Compaction result")).toBeInTheDocument();
  });

  it("keeps the pill itself as it was, so it never grows past the row", () => {
    render(<CompactionEpisodeCard episode={finished({ requestSource: "auto", autoCause: "idle" })} />);
    const pill = screen.getByRole("button", { name: /Context compacted/ });
    expect(pill).toHaveTextContent("Context compacted");
    expect(pill).not.toHaveTextContent(/idle/i);
  });
});

describe("the chat's compaction divider", () => {
  it.each([
    ["the operator", "operator", WORDS.operator],
    ["the agent", "agent", WORDS.agent],
    ["the trigger", "trigger", WORDS.trigger],
    ["idle", "idle", WORDS.idle],
    ["a request that did not fit", "overflow", WORDS.overflow],
  ])("says in its opened result that %s started it, from the report list", async (_label, startedBy, text) => {
    reports = [listRow({ startedBy })];
    render(<CompactionDivider entryId="entry-1" operationId="op-1" completion={completion} />);
    fireEvent.click(screen.getByRole("button", { name: /Context compacted/ }));

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(started()).toHaveTextContent("What started it");
  });

  it("says an older automatic compaction was automatic, and says nothing when the list does not say", async () => {
    reports = [listRow({ requestSource: "auto" })];
    const { unmount } = render(<CompactionDivider entryId="entry-1" operationId="op-1" completion={completion} />);
    fireEvent.click(screen.getByRole("button", { name: /Context compacted/ }));
    expect(await screen.findByText(WORDS.auto)).toBeInTheDocument();
    unmount();

    reports = [listRow()];
    render(<CompactionDivider entryId="entry-1" operationId="op-1" completion={completion} />);
    fireEvent.click(screen.getByRole("button", { name: /Context compacted/ }));
    await screen.findByRole("heading", { name: "Compaction history" });
    expect(started()).toBeNull();
  });
});
