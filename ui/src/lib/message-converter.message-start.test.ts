import { describe, expect, it } from "vitest";
import { convertToThreadMessages, type RawChatMessage } from "./message-converter";

// One reply, several rows: the runtime stores each model turn as its own row
// and the card shows them as one. The first part of each further row is
// marked, so the card can draw a rule where the messages join.

function assistant(seq: number, content: RawChatMessage["content"]): RawChatMessage {
  return {
    role: "assistant",
    content,
    createdAt: new Date(`2026-09-05T06:37:0${seq}Z`),
    messageId: `row-${seq}`,
    transcriptSeqs: [seq],
  } as RawChatMessage;
}

function toolResult(seq: number, toolCallId: string, content: RawChatMessage["content"]): RawChatMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "context_search",
    content,
    createdAt: new Date(`2026-09-05T06:37:0${seq}Z`),
    messageId: `row-${seq}`,
    transcriptSeqs: [seq],
  } as RawChatMessage;
}

type Part = { type: string; text?: string; toolName?: string; result?: unknown; messageStart?: true };

describe("where the messages of one reply join", () => {
  it("marks the first part of each further row, and a marked tool call keeps its result", () => {
    const [card] = convertToThreadMessages([
      assistant(1, [
        { type: "text", text: "Hey Frank." },
        { type: "toolCall", id: "call-1", name: "context_search", arguments: { query: "Frank" } },
      ]),
      toolResult(2, "call-1", [{ type: "text", text: "nothing" }]),
      assistant(3, [{ type: "toolCall", id: "call-2", name: "context_search", arguments: { query: "again" } }]),
      toolResult(4, "call-2", "found"),
      assistant(5, [{ type: "text", text: "Hey Frank." }]),
    ]);
    const parts = card?.content as Part[];
    expect(parts.map((part) => `${part.type}${part.messageStart ? "*" : ""}`)).toEqual([
      "text",
      "tool-call",
      "tool-call*",
      "text*",
    ]);
    expect(parts[2].result).toBe("found");
  });

  it("marks nothing on a reply of one row", () => {
    const [card] = convertToThreadMessages([
      assistant(1, [
        { type: "text", text: "Hey Frank." },
        { type: "toolCall", id: "call-1", name: "context_search", arguments: {} },
      ]),
    ]);
    const parts = card?.content as Part[];
    expect(parts.some((part) => part.messageStart)).toBe(false);
  });
});
