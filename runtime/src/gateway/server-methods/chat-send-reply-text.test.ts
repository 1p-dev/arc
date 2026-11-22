import { describe, expect, it } from "vitest";
import { chatSendReplyIsHarnessTurn, chatSendReplyText } from "./chat-send-reply-text.js";

describe("the reply chat.send writes for a turn that wrote none", () => {
  const blocks = [
    { kind: "block" as const, payload: { text: "First, " } },
    { kind: "block" as const, payload: { text: "pong" } },
  ];

  it("is an ACP harness turn's streamed blocks, which nothing else writes on this path", () => {
    expect(chatSendReplyText(blocks, { acpTurn: true })).toBe("First,\npong");
  });

  it("keeps a final after the blocks, as an error that ended the turn", () => {
    const failed = [
      ...blocks,
      { kind: "final" as const, payload: { text: "ACP error (ACP_TURN_FAILED): gone", isError: true } },
    ];
    expect(chatSendReplyText(failed, { acpTurn: true })).toBe("First,\npong\n\nACP error (ACP_TURN_FAILED): gone");
  });

  it("is a command's final alone, never an agent run's blocks, which the run writes itself", () => {
    expect(chatSendReplyText([...blocks, { kind: "final", payload: { text: "status ok" } }], { acpTurn: false })).toBe(
      "status ok",
    );
    expect(chatSendReplyText(blocks, { acpTurn: false })).toBe("");
  });
});

// Lane I gap 6 (21 Nov 2026): the reply row names the harness's model only for the harness's own turn.
describe("whether chat.send's reply is a harness turn's own", () => {
  const blocks = [{ kind: "block" as const, payload: { text: "pong" } }];

  it("is, for the blocks a harness streamed in its chat", () => {
    expect(chatSendReplyIsHarnessTurn(blocks, { acpTurn: true })).toBe(true);
  });

  it("is not, for a command's final in a harness chat, or any reply in another chat", () => {
    expect(chatSendReplyIsHarnessTurn([{ kind: "final", payload: { text: "status ok" } }], { acpTurn: true })).toBe(
      false,
    );
    expect(chatSendReplyIsHarnessTurn(blocks, { acpTurn: false })).toBe(false);
  });
});
