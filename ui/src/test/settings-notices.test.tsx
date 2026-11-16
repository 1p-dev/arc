import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A session's compaction settings moved again and again between two turns leave a notice for each, and each replaces
// the one before it: the chat shows the newest alone, as it is, with no count (Frank, 2026-11-13). The rows stay in
// the transcript; this is the chat's drawing only.

const assistantUi = vi.hoisted(() => ({ message: {} as Record<string, unknown> }));

vi.mock("@assistant-ui/react", () => ({ useMessage: () => assistantUi.message }));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: false } }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:main" }),
  useChatIsCompacting: () => false,
  useChatCompactionBannerVisible: () => false,
}));

import { InlineSystemTimeline } from "@/components/assistant-ui/thread/SystemMessage";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";
import { collapseCompactionSettingsNotices, isCompactionSettingsNotice } from "@/lib/settings-notices";

const NOTICES = [
  "Compaction settings changed: trigger at 20%, summary default, idle default. They apply from the next run.",
  "Compaction settings changed: trigger at 50%, summary default, idle default. They apply from the next run.",
  "Compaction settings changed: trigger at 50%, summary 10,000 tokens, idle default. They apply from the next run.",
  "Compaction settings changed: trigger at 50%, summary 10,000 tokens, idle off. They apply from the next run.",
];

let seq = 1_000;
/** A `system-events` entry, as the converter reads it: one small grey line for each event. */
function eventsRow(id: string, lines: string[], at = 1_790_000_000_000, rollupKey?: string): RawChatMessage {
  seq += 1;
  return {
    role: "system",
    content: lines.join("\n"),
    messageId: id,
    transcriptSeqs: [seq],
    entryLocators: [{ entryId: id }],
    system: {
      type: "system-events",
      severity: "info",
      ...(rollupKey ? { rollupKey } : {}),
      data: { events: lines.map((text, i) => ({ at: at + i, text })) },
    },
  } as RawChatMessage;
}

const userRow = (id: string, text: string): RawChatMessage => {
  seq += 1;
  return { role: "user", content: text, messageId: id, transcriptSeqs: [seq], entryLocators: [{ entryId: id }] } as RawChatMessage;
};
const assistantRow = (id: string, text: string): RawChatMessage => {
  seq += 1;
  return { role: "assistant", content: text, messageId: id, transcriptSeqs: [seq], entryLocators: [{ entryId: id }] } as RawChatMessage;
};

/** Every line the thread draws for these rows: what each folded system entry holds. */
function drawnLines(rows: RawChatMessage[]): string[] {
  const lines: string[] = [];
  for (const message of convertToThreadMessages(rows)) {
    const custom = (message.metadata?.custom ?? {}) as Record<string, unknown>;
    const entries = [
      ...(custom.system ? [{ custom }] : []),
      ...((custom.timelineBefore as Array<{ custom?: Record<string, unknown> }> | undefined) ?? []),
      ...((custom.timelineAfter as Array<{ custom?: Record<string, unknown> }> | undefined) ?? []),
    ];
    for (const entry of entries) {
      const system = entry.custom?.system as { type?: string; data?: { events?: Array<{ text?: string }> } } | undefined;
      if (system?.type !== "system-events") continue;
      for (const event of system.data?.events ?? []) if (event.text?.trim()) lines.push(event.text);
    }
  }
  return lines;
}

describe("which notices are about the compaction settings", () => {
  it.each([
    ["changed", NOTICES[0]],
    ["changed by the agent", "Compaction settings changed by the agent: trigger when full, summary default, idle off. They apply from the next run."],
    ["reset", "Compaction settings reset to the defaults."],
    ["reset by the agent", "Compaction settings reset to the defaults by the agent."],
  ])("knows one %s", (_label, text) => {
    expect(isCompactionSettingsNotice(text)).toBe(true);
  });

  it("does not take any other notice for one", () => {
    for (const text of [
      "Thinking level set to high.",
      "Fast mode enabled.",
      "Slack reaction added: :+1: by Alice",
      "The compaction settings changed in the file.",
    ]) {
      expect(isCompactionSettingsNotice(text), text).toBe(false);
    }
  });
});

describe("four notices in a row", () => {
  it("are drawn as the newest alone, as it is, with no count", () => {
    const rows = [
      eventsRow("n1", [NOTICES[0]]),
      eventsRow("n2", [NOTICES[1]]),
      eventsRow("n3", [NOTICES[2]]),
      eventsRow("n4", [NOTICES[3]]),
      userRow("u1", "carry on"),
      assistantRow("a1", "Carrying on."),
    ];

    expect(drawnLines(rows)).toEqual([NOTICES[3]]);
    expect(drawnLines(rows).join(" ")).not.toMatch(/\d+ times|changed \d/i);
  });

  it("are drawn the same way when one entry holds them all", () => {
    const rows = [eventsRow("m1", NOTICES), userRow("u2", "carry on"), assistantRow("a2", "Carrying on.")];
    expect(drawnLines(rows)).toEqual([NOTICES[3]]);
  });

  it("are drawn the same way when the entries are split across rows, some holding several", () => {
    const rows = [
      eventsRow("s1", [NOTICES[0], NOTICES[1]]),
      eventsRow("s2", [NOTICES[2]]),
      eventsRow("s3", [NOTICES[3]]),
      userRow("u3", "carry on"),
      assistantRow("a3", "Carrying on."),
    ];
    expect(drawnLines(rows)).toEqual([NOTICES[3]]);
  });

  it("draw as one line in the thread", () => {
    // Under a reply, where the thread folds a system entry onto the row above it.
    const rows = [
      assistantRow("a0", "Earlier."),
      eventsRow("r1", [NOTICES[0]]),
      eventsRow("r2", [NOTICES[1]]),
      eventsRow("r3", [NOTICES[2]]),
      eventsRow("r4", [NOTICES[3]]),
    ];
    const converted = convertToThreadMessages([...rows, userRow("u4", "carry on"), assistantRow("a4", "Carrying on.")]);
    const timeline = converted.flatMap((message) => {
      const custom = (message.metadata?.custom ?? {}) as { timelineBefore?: unknown[]; timelineAfter?: unknown[] };
      return [...(custom.timelineBefore ?? []), ...(custom.timelineAfter ?? [])];
    }) as Array<{ id: string; custom?: Record<string, unknown> }>;
    expect(timeline).toHaveLength(1);

    assistantUi.message = { metadata: { custom: { timelineAfter: timeline } } };
    render(<InlineSystemTimeline />);
    const lines = screen.getByTestId("system-event-lines");
    expect(lines.children).toHaveLength(1);
    expect(lines).toHaveTextContent(NOTICES[3]);
    expect(lines).not.toHaveTextContent(NOTICES[0]);
  });
});

describe("the entry the runtime writes for each changed setting", () => {
  // The newer shape: a system-events entry for each setting changed, rolled up under
  // "system-events:settings:<setting>", whose model text is the newest change only and whose data.events keeps every
  // change for the chat. The collapse reads the lines, so it reads either shape.
  const KEY = "system-events:settings:compaction";

  it("draws the newest of the changes one entry keeps", () => {
    const rows = [eventsRow("k1", NOTICES, 1_790_000_000_000, KEY), userRow("k-u", "carry on"), assistantRow("k-a", "Carrying on.")];
    expect(drawnLines(rows)).toEqual([NOTICES[3]]);
  });

  it("draws the newest across the entries of one setting that nothing stands between", () => {
    const rows = [eventsRow("k2", [NOTICES[0], NOTICES[1]], 1, KEY), eventsRow("k3", [NOTICES[2], NOTICES[3]], 5, KEY)];
    expect(drawnLines(rows)).toEqual([NOTICES[3]]);
  });

  it("keeps the notice of another setting, which stands between two of this one", () => {
    const rows = [
      eventsRow("k4", [NOTICES[0], NOTICES[1]], 1, KEY),
      eventsRow("k5", ["Thinking level set to high."], 3, "system-events:settings:thinking"),
      eventsRow("k6", [NOTICES[2], NOTICES[3]], 5, KEY),
    ];
    expect(drawnLines(rows)).toEqual([NOTICES[1], "Thinking level set to high.", NOTICES[3]]);
  });

  it("shows the notice as the runtime worded it, with no count of the changes", () => {
    const lines = drawnLines([eventsRow("k7", NOTICES, 1, KEY)]);
    expect(lines).toEqual([NOTICES[3]]);
    expect(lines[0]).not.toMatch(/\btimes\b|\(\d+\)|changed \d/);
  });
});

describe("notices that something stands between", () => {
  beforeEach(() => {
    seq += 100;
  });
  afterEach(cleanup);

  it("keep both when another line of the same entry is between them", () => {
    const rows = [eventsRow("b1", [NOTICES[0], "Slack reaction added: :+1: by Alice", NOTICES[1]])];
    expect(drawnLines(rows)).toEqual([NOTICES[0], "Slack reaction added: :+1: by Alice", NOTICES[1]]);
  });

  it("keep both when a message is between them", () => {
    const rows = [
      eventsRow("c1", [NOTICES[0]]),
      userRow("c-u", "hello"),
      assistantRow("c-a", "Hello."),
      eventsRow("c2", [NOTICES[1]]),
    ];
    expect(drawnLines(rows)).toEqual([NOTICES[0], NOTICES[1]]);
  });

  it("keep both when another notice of its own entry is between them, and collapse each side's run", () => {
    const rows = [
      eventsRow("d1", [NOTICES[0], NOTICES[1]]),
      eventsRow("d2", ["Thinking level set to high."]),
      eventsRow("d3", [NOTICES[2], NOTICES[3]]),
    ];
    expect(drawnLines(rows)).toEqual([NOTICES[1], "Thinking level set to high.", NOTICES[3]]);
  });

  it("collapse across a row that draws nothing", () => {
    const rows = [
      eventsRow("e1", [NOTICES[0]]),
      eventsRow("e2", []),
      // The model's own context entry: never drawn.
      {
        role: "system",
        content: "ctx",
        messageId: "e-ctx",
        transcriptSeqs: [900_001],
        entryLocators: [{ entryId: "e-ctx" }],
        system: { type: "agent-turn-context", severity: "info" },
      } as RawChatMessage,
      eventsRow("e3", [NOTICES[1]]),
    ];
    expect(drawnLines(rows)).toEqual([NOTICES[1]]);
  });

  it("leave a single notice, and notices of other kinds, exactly as they were", () => {
    const rows = [eventsRow("f1", ["Thinking level set to high.", "Fast mode enabled."]), eventsRow("f2", [NOTICES[0]])];
    expect(collapseCompactionSettingsNotices(rows, () => true)).toBe(rows);
    expect(drawnLines(rows)).toEqual(["Thinking level set to high.", "Fast mode enabled.", NOTICES[0]]);
  });
});

describe("the rows that are dropped", () => {
  it("hand their sequence numbers to the row kept, so the pagination floor still counts them", () => {
    const first = eventsRow("g1", [NOTICES[0]]);
    const second = eventsRow("g2", [NOTICES[1]]);
    const collapsed = collapseCompactionSettingsNotices([first, second], () => true);

    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].messageId).toBe("g2");
    expect(collapsed[0].coveredSeqs).toEqual(first.transcriptSeqs);
    expect(collapsed[0].transcriptSeqs).toEqual(second.transcriptSeqs);
  });

  it("leave the entry that keeps the newest with only its own lines", () => {
    const row = eventsRow("h1", [NOTICES[0], NOTICES[1], NOTICES[2]]);
    const [kept] = collapseCompactionSettingsNotices([row], () => true);
    expect((kept.system?.data?.events as Array<{ text: string }>).map((event) => event.text)).toEqual([NOTICES[2]]);
    // The original is untouched: the transcript's rows are not rewritten.
    expect((row.system?.data?.events as unknown[]).length).toBe(3);
  });
});
