import { describe, expect, it } from "vitest";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

// A context notice tells the agent how full its context is, as a hidden
// `context-notice` entry the runtime places right before a model call, which
// is often between two calls of one reply. The web chat gives it no row, so it
// never splits that reply in two (review of 2026-11-10, finding 1).

const NOTICE_TEXT = "Your context is 61% full";

function noticeEntry(seq: number) {
  return {
    role: "user",
    content: `[system] [Context notice]\n${NOTICE_TEXT}, about 122,400 of 200,000 tokens.`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type: "context-notice", severity: "info", forwardToModel: true, data: { mark: 60 } },
    __playerOne: { seq },
  };
}

describe("the hidden context-notice entry", () => {
  it("is no row of its own", () => {
    expect(convertToThreadMessages(mapRawChatMessages([noticeEntry(1)]))).toEqual([]);
  });

  it("written between two calls of one reply, leaves the reply one row and shows none of its text", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Work through the notes.", __playerOne: { seq: 1 } },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "notes.md" } }],
          __playerOne: { seq: 2 },
        },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          content: [{ type: "text", text: "notes" }],
          isError: false,
          __playerOne: { seq: 3 },
        },
        noticeEntry(4),
        { role: "assistant", content: [{ type: "text", text: "Done." }], __playerOne: { seq: 5 } },
      ]),
    );
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain(NOTICE_TEXT);
  });
});
