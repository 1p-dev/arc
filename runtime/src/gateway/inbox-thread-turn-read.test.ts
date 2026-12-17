import { describe, expect, it } from "vitest";
import type { InboxThreadPointer } from "../channels/operator/inbox-conversation-contract.js";
import type { RawTranscriptMessage } from "../channels/operator/inbox-thread.js";
import { INBOX_THREAD_TOO_LONG_TEXT, readPointedInboxTurn, type PointedTurnPage } from "./inbox-thread-turn-read.js";

/**
 * "Is the pointed turn whole on this page?" A page is whole when it reaches the next turn or the transcript's end.
 * A turn's own context copy (`agent-turn-context`, a `user` row right after the operator's line) is no next turn: taken
 * for one, a page cut before the agent's answer passed as whole, with the answer missing and no "too long" note.
 */
const REPLY_ID = "inbox-reply:op_entry_1:0e3b06e8";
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
  content: "[system] Operator reply: we dont support gemini anymore!",
  timestamp: T,
  playerOneSystem: {
    type: "operator-request",
    data: { event: "reply", requestId: "op_entry_1", replyText: "we dont support gemini anymore!" },
  },
  __playerOne: { clientMessageId: REPLY_ID, seq: 10 },
};
const turnContext: RawTranscriptMessage = {
  role: "user",
  content: "[system] ## Component versions",
  timestamp: T + 8,
  playerOneSystem: { type: "agent-turn-context" },
  __playerOne: { clientMessageId: REPLY_ID, seq: 11 },
};
const toolCall: RawTranscriptMessage = {
  role: "assistant",
  content: [{ type: "toolCall", id: "toolu_1", name: "exec", arguments: { command: "grep gemini plan.md" } }],
  timestamp: T + 24,
  __playerOne: { seq: 12 },
};
const answer: RawTranscriptMessage = {
  role: "assistant",
  content: [{ type: "text", text: "You're right that Gemini CLI is gone." }],
  timestamp: T + 70,
  __playerOne: { seq: 13 },
};
const nextOperator: RawTranscriptMessage = {
  role: "user",
  content: "hello?",
  timestamp: T + 200,
  provenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
  __playerOne: { clientMessageId: "client-next", seq: 14 },
};

const page = (messages: RawTranscriptMessage[], throughSeq: number, latestSeq: number): PointedTurnPage =>
  ({ messages, throughSeq, latestSeq }) as unknown as PointedTurnPage;

function texts(out: Awaited<ReturnType<typeof readPointedInboxTurn>>): string[] {
  return out.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [`${m.role}: ${p.text}`] : [])));
}

describe("readPointedInboxTurn: whether the pointed turn is whole on its page", () => {
  it("takes a page reaching the next operator message as whole, the context copy and the answer inside it", async () => {
    const out = await readPointedInboxTurn({
      pointer,
      sources: [async () => page([operatorLine, turnContext, toolCall, answer, nextOperator], 14, 40)],
    });
    expect(texts(out)).toEqual([
      "operator: we dont support gemini anymore!",
      "agent: You're right that Gemini CLI is gone.",
    ]);
  });

  it("does not take a page cut after the context copy for a whole turn: it says the rest is too long to show", async () => {
    // The page stops before the transcript's end and before any next turn: only the context copy follows the line.
    const out = await readPointedInboxTurn({
      pointer,
      sources: [async () => page([operatorLine, turnContext, toolCall], 12, 40)],
    });
    expect(texts(out).at(-1)).toBe(`agent: ${INBOX_THREAD_TOO_LONG_TEXT}`);
  });

  it("still ends the turn at the next real operator message", async () => {
    const after: RawTranscriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Answer to hello" }],
      timestamp: T + 260,
    };
    const out = await readPointedInboxTurn({
      pointer,
      sources: [async () => page([operatorLine, turnContext, answer, nextOperator, after], 15, 40)],
    });
    expect(texts(out)).toEqual([
      "operator: we dont support gemini anymore!",
      "agent: You're right that Gemini CLI is gone.",
    ]);
  });

  it("does not take the agent's own mirrored teammate send for the next turn", async () => {
    const ownSend: RawTranscriptMessage = {
      role: "user",
      content: "Frank approved the lines. Please make the PR.",
      timestamp: T + 30,
      provenance: { kind: "inter_session", sourceSessionKey: pointer.sessionKey, sourceTool: "teammate" },
      teamChat: { direction: "outgoing" },
      __playerOne: { clientMessageId: REPLY_ID, seq: 12 },
    };
    // Cut after the mirrored send, before the answer and before any next turn: not whole.
    const out = await readPointedInboxTurn({
      pointer,
      sources: [async () => page([operatorLine, toolCall, ownSend], 12, 40)],
    });
    expect(texts(out).at(-1)).toBe(`agent: ${INBOX_THREAD_TOO_LONG_TEXT}`);
  });
});
