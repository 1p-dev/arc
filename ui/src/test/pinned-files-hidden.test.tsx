import { describe, expect, it } from "vitest";
import {
  convertToThreadMessages,
  mapRawChatMessages,
} from "@/lib/message-converter";

// The full text of the files and notes pinned to a session reaches its model
// as a hidden `pinned-files` entry, before its first model call and again
// after each compaction, which can fall in the middle of a reply that resumes
// after one. The web chat draws nothing for it and gives it no row, so it
// never splits a reply or shows a directive or note the operator did not ask
// to see.

const DIRECTIVE = "Keep the release notes current.";
const NOTE = "My scope: the appendix only.";

function pinnedEntry(seq: number) {
  return {
    role: "user",
    content: `[system] Pinned files: ...\n\n<pinned-file path="arc/DIRECTIVE.md" by="your manager">\n${DIRECTIVE}\n</pinned-file>\n\n<pinned-note id="text:9b1e22aa" title="Scope" by="you">\n${NOTE}\n</pinned-note>`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type: "pinned-files", severity: "info", forwardToModel: true },
    __playerOne: { seq },
  };
}

function textOf(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part as { text?: unknown }).text ?? "").join("");
}

describe("the hidden pinned-files entry", () => {
  it("is no row of its own", () => {
    expect(convertToThreadMessages(mapRawChatMessages([pinnedEntry(1)]))).toEqual([]);
  });

  it("written in the middle of a reply, leaves the reply one row and shows none of the files or notes", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Carry on.", __playerOne: { seq: 1 } },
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
        pinnedEntry(4),
        { role: "assistant", content: [{ type: "text", text: "Done." }], __playerOne: { seq: 5 } },
      ]),
    );
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    for (const message of messages) {
      expect(textOf(message as { content?: unknown })).not.toContain(DIRECTIVE);
      expect(textOf(message as { content?: unknown })).not.toContain(NOTE);
    }
  });
});
