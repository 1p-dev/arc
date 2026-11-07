/**
 * The silent note that tells the agent which fields of a card the person changed (a `card-edit` system entry,
 * private-repo task card-edits-reach-the-agent) is for the model alone: no row in the chat, and steered into a
 * running reply it does not split it, as a `panel-event` does not.
 */
import { describe, expect, it } from "vitest";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

function cardEdit(seq: number) {
  return {
    role: "user",
    content: '[system] The person changed "body" on the card ui_abcdefghijklmnopqrst "Email to Frank" since you last saw it.',
    provenance: { kind: "internal_system" },
    playerOneSystem: { type: "card-edit", severity: "info", forwardToModel: true },
    __playerOne: { seq },
  };
}

describe("a card-edit note", () => {
  it("is no row in the chat", () => {
    expect(convertToThreadMessages(mapRawChatMessages([cardEdit(4)]))).toEqual([]);
  });

  it("does not split a reply it was steered into", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Draft the email", __playerOne: { seq: 1 } },
        { role: "assistant", content: [{ type: "text", text: "Here it is." }], __playerOne: { seq: 2 } },
        cardEdit(3),
        { role: "assistant", content: [{ type: "text", text: "Sent." }], __playerOne: { seq: 4 } },
      ]),
    );
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain("Email to Frank");
  });
});
