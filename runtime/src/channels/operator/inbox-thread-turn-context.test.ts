import { describe, expect, it } from "vitest";
import type { InboxThreadPointer } from "./inbox-conversation-contract.js";
import { extractPointedTurnMessages, isNextTurnBoundary, type RawTranscriptMessage } from "./inbox-thread.js";

/**
 * An operator's reply in an Inbox entry, then the turn's own context copy, then the agent's work and answer: the rows
 * as a live chat stored them on 17 Dec 2026 (16:21 Malta). The context copy is a `user` row (a system entry), written
 * because the open tabs had changed since the last turn. The entry showed the operator's words and no answer: the
 * reader took the context copy for the next turn.
 */
const REPLY_ID = "inbox-reply:op_entry_1:0e3b06e8-0b53-4056-b66b-bc19b9969a4b";
const TURN_START = "394b6306-af16-45b1-b65b-424de3dbc21f";
const T = Date.parse("2026-12-17T15:21:07.947Z");

const pointer: InboxThreadPointer = {
  sessionKey: "agent:main:aa:chat-1",
  sessionId: "sid-1",
  runId: "run-1",
  userMessageId: REPLY_ID,
  at: new Date(T - 5).toISOString(),
};

const operatorLine: RawTranscriptMessage = {
  role: "user",
  content: "[system] [Inbox Entry op_entry_1]\nOperator reply: we dont support gemini anymore!",
  timestamp: T,
  playerOneSystem: {
    type: "operator-request",
    data: { source: "operator-request", event: "reply", requestId: "op_entry_1", replyText: "we dont support gemini anymore!" },
  },
  idempotencyKey: REPLY_ID,
  playerOneTurnStart: TURN_START,
  __playerOne: { clientMessageId: REPLY_ID, id: "c30e33eb", seq: 74318 },
};

const turnContext: RawTranscriptMessage = {
  role: "user",
  content: "[system] ## Component versions\n- Gateway: v12.17.1423\n\n[Open tabs beside the chat]\n- t247 \"Plan\" (file, visible)",
  timestamp: T + 8,
  playerOneSystem: { type: "agent-turn-context" },
  playerOneTurnStart: TURN_START,
  __playerOne: { clientMessageId: REPLY_ID, id: "dde18dc9", seq: 74319 },
};

const toolCall: RawTranscriptMessage = {
  role: "assistant",
  content: [{ type: "toolCall", id: "toolu_1", name: "exec", arguments: { command: "grep -n -i gemini plan.md" } }],
  timestamp: T + 24,
  __playerOne: { id: "608b3543", seq: 74320 },
};

const toolResult: RawTranscriptMessage = {
  role: "toolResult",
  toolCallId: "toolu_1",
  toolName: "exec",
  content: [{ type: "text", text: "54: gemini-setup skipped (removed)" }],
  timestamp: T + 60,
  __playerOne: { id: "5ee987d7", seq: 74321 },
};

const ANSWER = "You're right that Gemini CLI is gone. These lines aren't about it.";
const answer: RawTranscriptMessage = {
  role: "assistant",
  content: [{ type: "text", text: ANSWER }],
  timestamp: T + 70,
  __playerOne: { id: "4370192a", seq: 74322 },
};

function agentTexts(rows: RawTranscriptMessage[]): string[] {
  return extractPointedTurnMessages({ pointer, transcriptMessages: rows })
    .filter((m) => m.role === "agent")
    .flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
}

describe("an Inbox reply turn with its own context copy", () => {
  it("keeps the agent's answer after a tool call: the context copy is part of the turn, not the next one", () => {
    const out = extractPointedTurnMessages({ pointer, transcriptMessages: [operatorLine, turnContext, toolCall, toolResult, answer] });
    expect(out.map((m) => m.role)).toEqual(["operator", "agent"]);
    expect(out[0].parts).toEqual([{ type: "text", text: "we dont support gemini anymore!" }]);
    expect(agentTexts([operatorLine, turnContext, toolCall, toolResult, answer])).toEqual([ANSWER]);
    // Neither the exec call nor its output, nor the context text, is shown.
    expect(JSON.stringify(out)).not.toMatch(/exec|Component versions|gemini-setup skipped/);
  });

  it("does not take the context copy for a turn boundary, by its own marker", () => {
    expect(isNextTurnBoundary(turnContext)).toBe(false);
    // The same marker on the row's stored system field (the transcript's own shape) reads the same.
    expect(isNextTurnBoundary({ role: "user", content: "[system] ctx", __playerOne: { system: { type: "agent-turn-context" } } })).toBe(false);
  });

  it("still ends the turn at the next real operator message, a steered one sharing the turn's start included", () => {
    const steered: RawTranscriptMessage = {
      role: "user",
      content: "hello?",
      timestamp: T + 40,
      playerOneTurnStart: TURN_START,
      __playerOne: { clientMessageId: "client-steer-2", id: "s2", seq: 74323 },
    };
    const later: RawTranscriptMessage = { role: "assistant", content: [{ type: "text", text: "Answer to hello" }], timestamp: T + 90 };
    expect(isNextTurnBoundary(steered)).toBe(true);
    expect(agentTexts([operatorLine, turnContext, answer, steered, later])).toEqual([ANSWER]);
  });

  it("still ends the turn at a later user row that reuses the operator line's id but is no context copy", () => {
    const reused: RawTranscriptMessage = {
      role: "user",
      content: "a later message",
      timestamp: T + 40,
      __playerOne: { clientMessageId: REPLY_ID, id: "r3", seq: 74324 },
    };
    const later: RawTranscriptMessage = { role: "assistant", content: [{ type: "text", text: "Not this turn's" }], timestamp: T + 90 };
    expect(agentTexts([operatorLine, answer, reused, later])).toEqual([ANSWER]);
  });
});
