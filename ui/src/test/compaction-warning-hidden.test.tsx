import { describe, expect, it } from "vitest";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

// The warning that the conversation is near its compaction point is a passive entry for the model alone
// (`compaction-warning`), which the runtime places right before a model call, often between two calls of one reply. It
// draws no card (ENTRY_TYPES_WITH_NO_CARD), and the converter gives it no row either, so it never splits that reply in
// two or stands between two settings notices that are collapsed to the newest.

const WARNING_TEXT = "This conversation is close to its compaction point";

function warningEntry(seq: number) {
  return {
    role: "user",
    content: `[system] [Compaction warning]\n${WARNING_TEXT}, about 187,000 of 200,000 tokens.`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type: "compaction-warning", severity: "info", forwardToModel: true, data: { mark: 95 } },
    __playerOne: { seq },
  };
}

const notice = (seq: number, text: string) => ({
  role: "user",
  content: `[system] ${text}`,
  provenance: { kind: "internal_system" },
  playerOneSystem: { type: "system-events", severity: "info", data: { events: [{ at: 1_790_000_000_000 + seq, text }] } },
  __playerOne: { seq },
});

describe("the hidden compaction-warning entry", () => {
  it("is no row of its own", () => {
    expect(convertToThreadMessages(mapRawChatMessages([warningEntry(1)]))).toEqual([]);
  });

  it("written between two calls of one reply, leaves the reply one row and shows none of its text", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Work through the notes.", __playerOne: { seq: 1 } },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-w1", name: "read", arguments: { path: "notes.md" } }],
          __playerOne: { seq: 2 },
        },
        {
          role: "toolResult",
          toolCallId: "call-w1",
          toolName: "read",
          content: [{ type: "text", text: "notes" }],
          isError: false,
          __playerOne: { seq: 3 },
        },
        warningEntry(4),
        { role: "assistant", content: [{ type: "text", text: "Done." }], __playerOne: { seq: 5 } },
      ]),
    );
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain(WARNING_TEXT);
  });

  it("written between two settings notices, leaves them next to each other, so they collapse to the newest", () => {
    const first = "Compaction settings changed: trigger at 20%, summary default, idle default. They apply from the next run.";
    const second = "Compaction settings changed: trigger at 50%, summary default, idle default. They apply from the next run.";
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "assistant", content: [{ type: "text", text: "Earlier." }], __playerOne: { seq: 1 } },
        notice(2, first),
        warningEntry(3),
        notice(4, second),
      ]),
    );
    const lines = messages.flatMap((message) => {
      const custom = (message.metadata?.custom ?? {}) as {
        timelineAfter?: Array<{ custom?: { system?: { type?: string; data?: { events?: Array<{ text: string }> } } } }>;
      };
      return (custom.timelineAfter ?? []).flatMap((entry) => entry.custom?.system?.data?.events?.map((event) => event.text) ?? []);
    });
    expect(lines).toEqual([second]);
    expect(JSON.stringify(messages)).not.toContain(WARNING_TEXT);
  });
});
