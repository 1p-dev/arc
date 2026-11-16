import { describe, expect, it } from "vitest";
import { recentChatFromTranscript } from "./voice-recent-chat.js";

const line = (record: Record<string, unknown>) => JSON.stringify(record);
const message = (id: string, parentId: string | null, role: string, text: string) =>
  line({ type: "message", id, parentId, message: { role, content: text } });

describe("the recent part of a chat, read for a Fast voice call", () => {
  it("follows the active path, leaving out a rewound branch", () => {
    const transcript = [
      line({ type: "session", id: "s", version: 3 }),
      message("m1", null, "user", "first question"),
      message("m2", "m1", "assistant", "first answer"),
      // A branch the operator rewound past.
      message("m3", "m2", "user", "abandoned question"),
      message("m4", "m3", "assistant", "abandoned answer"),
      // The active branch picks up from m2.
      message("m5", "m2", "user", "second question"),
      message("m6", "m5", "assistant", "second answer"),
    ].join("\n");

    const { messages } = recentChatFromTranscript(transcript);

    expect(messages.map((entry) => (entry as { content: string }).content)).toEqual([
      "first question",
      "first answer",
      "second question",
      "second answer",
    ]);
  });

  it("takes the latest compaction summary", () => {
    const transcript = [
      message("m1", null, "user", "old"),
      line({ type: "compaction", id: "c1", parentId: "m1", summary: "First summary." }),
      message("m2", "c1", "user", "middle"),
      line({ type: "compaction", id: "c2", parentId: "m2", summary: "Latest summary." }),
      message("m3", "c2", "user", "newest"),
    ].join("\n");

    const { messages, summary } = recentChatFromTranscript(transcript);

    expect(summary).toBe("Latest summary.");
    expect(messages).toEqual([
      { role: "user", content: "old" },
      { role: "user", content: "middle" },
      { role: "user", content: "newest" },
    ]);
  });

  it("finds the operator's questions however many tool steps sit between them", () => {
    const lines = [message("q", null, "user", "the question before the tools")];
    let parent = "q";
    for (let n = 0; n < 80; n += 1) {
      const step = `s${n}`;
      lines.push(
        line({
          type: "message",
          id: step,
          parentId: parent,
          message: { role: "assistant", content: [{ type: "toolCall", id: `t${n}`, name: "read", arguments: {} }] },
        }),
      );
      const result = `r${n}`;
      lines.push(line({ type: "message", id: result, parentId: step, message: { role: "toolResult", content: "…" } }));
      parent = result;
    }
    lines.push(message("a", parent, "assistant", "the answer"));

    const { messages } = recentChatFromTranscript(lines.join("\n"));

    expect(messages).toEqual([
      { role: "user", content: "the question before the tools" },
      { role: "assistant", content: "the answer" },
    ]);
  });

  it("gives a mid-turn message as the operator's", () => {
    const transcript = [
      message("m1", null, "user", "start"),
      line({
        type: "custom_message",
        id: "c",
        parentId: "m1",
        customType: "player-one.mid_turn_message",
        details: { displayText: "also check Friday" },
      }),
      message("m2", "c", "assistant", "done"),
    ].join("\n");

    expect(recentChatFromTranscript(transcript).messages).toContainEqual({
      role: "user",
      content: "also check Friday",
    });
  });

  it("reads a transcript with no chain in file order, and skips a torn line", () => {
    const transcript = [
      line({ type: "message", message: { role: "user", content: "a" } }),
      "{ torn",
      line({ type: "message", message: { role: "assistant", content: "b" } }),
    ].join("\n");

    expect(recentChatFromTranscript(transcript).messages).toEqual([
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
    ]);
    expect(recentChatFromTranscript("").messages).toEqual([]);
  });
});
