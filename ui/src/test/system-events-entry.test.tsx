import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Queued system events (a reaction, a setting changed) used to be prefixed to
// the person's next message, so the web chat drew that whole message as a
// system card. They now arrive as a typed `system-events` entry before the
// message, drawn as small grey lines from the entry's data. The model-switch
// divider (the squiggly line) never came from that text: it is drawn from the
// transcript's `model_change` record, and these pin that it still is, for a
// new switch and for an old transcript.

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
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

type TimelineEntry = { id: string; content: unknown; createdAt?: Date; custom?: Record<string, unknown> };

const MODEL_CHANGE = {
  role: "system",
  content: "Switched model",
  __playerOne: {
    id: "model-change-1",
    seq: 1,
    kind: "model_change",
    provider: "anthropic",
    modelId: "claude-opus-4-8",
    thinkingLevel: "high",
  },
};

const SYSTEM_EVENTS_ENTRY = {
  role: "user",
  timestamp: 1_790_000_000_000,
  content: [
    {
      type: "text",
      text: "System: [2026-10-02 09:00:00 GMT+2] Model switched to anthropic/claude-opus-4-8.\nSystem: [2026-10-02 09:00:05 GMT+2] Slack reaction added: :+1: by Alice",
    },
  ],
  provenance: { kind: "internal_system" },
  playerOneSystem: {
    type: "system-events",
    severity: "info",
    // What the runtime leaves the chat to show: not the model switch, which its divider shows.
    data: { events: [{ at: 1_790_000_005_000, text: "Slack reaction added: :+1: by Alice" }] },
  },
  __playerOne: { id: "system-events-1", seq: 2 },
};

const userRow = (text: string, seq: number) => ({
  role: "user",
  timestamp: 1_790_000_010_000,
  content: [{ type: "text", text }],
  __playerOne: { id: `user-${seq}`, seq },
});

const ASSISTANT = {
  role: "assistant",
  content: [{ type: "text", text: "Carrying on." }],
  __playerOne: { id: "assistant-9", seq: 9 },
};

/** Every system row the thread draws, standalone or folded onto a message. */
function timelineEntries(raw: Record<string, unknown>[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const message of convertToThreadMessages(mapRawChatMessages(raw))) {
    const custom = (message.metadata?.custom ?? {}) as Record<string, unknown>;
    if (custom.modelChange || custom.system) {
      out.push({ id: String(message.id), content: message.content, custom });
    }
    for (const slot of ["timelineBefore", "timelineAfter"] as const) {
      const folded = custom[slot];
      if (Array.isArray(folded)) out.push(...(folded as TimelineEntry[]));
    }
  }
  return out;
}

/** The person's bubbles: user rows that are not system entries, as text. */
function personBubbles(raw: Record<string, unknown>[]): string[] {
  return convertToThreadMessages(mapRawChatMessages(raw))
    .filter((message) => message.role === "user" && !(message.metadata?.custom as { system?: unknown })?.system)
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : (Array.isArray(message.content) ? message.content : [])
            .map((part) => (part as { type: string; text?: string }).text ?? "")
            .join(""),
    );
}

function renderTimeline(entries: TimelineEntry[]) {
  assistantUi.message = { metadata: { custom: { timelineAfter: entries } } };
  return render(<InlineSystemTimeline />);
}

describe("the model-switch divider and the queued system events", () => {
  beforeEach(() => {
    assistantUi.message = {};
  });

  it("a new switch: the divider from the model_change record, the events as their own grey line, the person's words in the bubble", () => {
    const raw = [MODEL_CHANGE, SYSTEM_EVENTS_ENTRY, userRow("carry on", 3), ASSISTANT];
    const entries = timelineEntries(raw);

    // Property first: the divider's source is the structured record, and it is still there.
    expect(entries.filter((entry) => entry.custom?.modelChange)).toHaveLength(1);
    expect(personBubbles(raw)).toEqual(["carry on"]);

    renderTimeline(entries);
    expect(screen.getByTitle(/anthropic\/claude-opus-4-8/)).toHaveTextContent("Switched to");
    expect(screen.getByTestId("system-event-lines")).toHaveTextContent("Slack reaction added: :+1: by Alice");
    // The switch is drawn once, as the divider; the event text is not drawn as a second line.
    expect(screen.queryByText(/Model switched to/)).toBeNull();
  });

  it("an old transcript: the divider still comes from its record, whatever the old row's text says", () => {
    // The row as the gateway reads it back (the runtime's `System:` block gone) ...
    const readBack = [MODEL_CHANGE, userRow("carry on", 3), ASSISTANT];
    // ... and as stored, for an instance with no recorded cut-over.
    const asStored = [
      MODEL_CHANGE,
      userRow("System: [2026-10-01 09:00:00 GMT+2] Model switched to anthropic/claude-opus-4-8.\n\ncarry on", 3),
      ASSISTANT,
    ];

    for (const raw of [readBack, asStored]) {
      const { unmount } = renderTimeline(timelineEntries(raw).filter((entry) => entry.custom?.modelChange));
      expect(screen.getByTitle(/anthropic\/claude-opus-4-8/)).toHaveTextContent("Switched to");
      unmount();
    }
    expect(personBubbles(readBack)).toEqual(["carry on"]);
  });

  it("draws nothing for an entry whose events are all shown by their own markers", () => {
    const entry = {
      ...SYSTEM_EVENTS_ENTRY,
      playerOneSystem: { ...SYSTEM_EVENTS_ENTRY.playerOneSystem, data: { events: [] } },
    };
    const entries = timelineEntries([entry, userRow("hi", 3), ASSISTANT]).filter((item) => item.custom?.system);
    expect(entries).toHaveLength(1);

    const { container } = renderTimeline(entries);
    expect(container).toBeEmptyDOMElement();
  });
});
