import { describe, expect, it } from "vitest";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import type { InboxThreadPointer } from "./inbox-conversation-contract.js";
import {
  extractPointedTurnMessages,
  isNextTurnBoundary,
  summarizeRecentThreadForPrompt,
  type RawTranscriptMessage,
} from "./inbox-thread.js";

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
    data: {
      source: "operator-request",
      event: "reply",
      requestId: "op_entry_1",
      replyText: "we dont support gemini anymore!",
    },
  },
  idempotencyKey: REPLY_ID,
  provenance: { kind: "internal_system" },
  playerOneTurnStart: TURN_START,
  __playerOne: { clientMessageId: REPLY_ID, id: "c30e33eb", seq: 74318 },
};

const turnContext: RawTranscriptMessage = {
  role: "user",
  content:
    '[system] ## Component versions\n- Gateway: v12.17.1423\n\n[Open tabs beside the chat]\n- t247 "Plan" (file, visible)',
  timestamp: T + 8,
  provenance: { kind: "internal_system" },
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
    const out = extractPointedTurnMessages({
      pointer,
      transcriptMessages: [operatorLine, turnContext, toolCall, toolResult, answer],
    });
    expect(out.map((m) => m.role)).toEqual(["operator", "agent"]);
    expect(out[0].parts).toEqual([{ type: "text", text: "we dont support gemini anymore!" }]);
    expect(agentTexts([operatorLine, turnContext, toolCall, toolResult, answer])).toEqual([ANSWER]);
    // Neither the exec call nor its output, nor the context text, is shown.
    expect(JSON.stringify(out)).not.toMatch(/exec|Component versions|gemini-setup skipped/);
  });

  it("does not take the context copy for a turn boundary, by its own marker", () => {
    expect(isNextTurnBoundary(turnContext)).toBe(false);
    // The same marker on the row's stored system field (the transcript's own shape) reads the same.
    expect(
      isNextTurnBoundary({
        role: "user",
        content: "[system] ctx",
        __playerOne: { system: { type: "agent-turn-context" } },
      }),
    ).toBe(false);
  });

  it("still ends the turn at the next real operator message with another client id, with or without a turn start", () => {
    // What the operator types in the chat, steered into the running turn: told by its origin, not its role or text.
    const steered: RawTranscriptMessage = {
      role: "user",
      content: "hello?",
      timestamp: T + 40,
      provenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      playerOneTurnStart: TURN_START,
      __playerOne: { clientMessageId: "client-steer-2", id: "s2", seq: 74323 },
    };
    const unstamped: RawTranscriptMessage = { ...steered, playerOneTurnStart: undefined };
    const later: RawTranscriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Answer to hello" }],
      timestamp: T + 90,
    };
    for (const next of [steered, unstamped]) {
      expect(agentTexts([operatorLine, turnContext, answer, next, later])).toEqual([ANSWER]);
    }
  });

  it("still ends the turn at a later user row that reuses the operator line's id but is no context copy", () => {
    const reused: RawTranscriptMessage = {
      role: "user",
      content: "a later message",
      timestamp: T + 40,
      __playerOne: { clientMessageId: REPLY_ID, id: "r3", seq: 74324 },
    };
    const later: RawTranscriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Not this turn's" }],
      timestamp: T + 90,
    };
    expect(agentTexts([operatorLine, answer, reused, later])).toEqual([ANSWER]);
  });
});

/**
 * The same turn holds more `user` rows than its input (seen in the same chat the same day, 16:26 and 10:46 Malta):
 * the agent's own teammate send mirrored into its chat, and system notices steered into the running turn. Each cut
 * the answer that followed it.
 */
describe("an Inbox reply turn holding the agent's own sends and steered notices", () => {
  const ownSend: RawTranscriptMessage = {
    role: "user",
    content: "Frank approved the Antigravity skill lines at 16:26. Please have Quill make the PR.",
    timestamp: T + 30,
    teamChat: {
      direction: "outgoing",
      fromSessionKey: pointer.sessionKey,
      toSessionKey: "agent:arc-manager:subagent:lead",
    },
    provenance: {
      kind: "inter_session",
      sourceSessionKey: pointer.sessionKey,
      sourceTool: "teammate",
      origin: "operator",
    },
    playerOneTurnStart: TURN_START,
    __playerOne: { clientMessageId: REPLY_ID, id: "8bdf61ed", seq: 74381 },
  };
  const steeredNotice: RawTranscriptMessage = {
    role: "user",
    content: "[system] The operator answered your question (operator request op_other) in the Arc app.",
    timestamp: T + 35,
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "operator-request",
      data: { source: "operator-request", event: "answered", requestId: "op_other" },
    },
    playerOneTurnStart: TURN_START,
    __playerOne: { clientMessageId: REPLY_ID, id: "n1", seq: 74382 },
  };

  it("keeps the answer after the agent's own mirrored teammate send", () => {
    expect(
      isNextTurnBoundary(ownSend, { sessionKey: pointer.sessionKey, clientMessageId: REPLY_ID, turnStart: TURN_START }),
    ).toBe(false);
    expect(agentTexts([operatorLine, toolCall, ownSend, answer])).toEqual([ANSWER]);
  });

  it("keeps the answer after a system notice steered into the same turn", () => {
    expect(agentTexts([operatorLine, turnContext, steeredNotice, toolCall, toolResult, answer])).toEqual([ANSWER]);
  });

  it("still ends at an incoming teammate message from another session, with its own turn start", () => {
    const incoming: RawTranscriptMessage = {
      role: "user",
      content: [{ type: "text", text: "On the list. Quill is making the one PR now." }],
      timestamp: T + 60,
      provenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:arc-manager:subagent:lead",
        sourceTool: "teammate",
      },
      teamChat: { direction: "incoming" },
      playerOneTurnStart: "71ed14d7-other-turn",
      __playerOne: { clientMessageId: "teammate:toolu_x", id: "18698970", seq: 74387 },
    };
    const later: RawTranscriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Next turn's answer" }],
      timestamp: T + 90,
    };
    expect(agentTexts([operatorLine, ownSend, answer, incoming, later])).toEqual([ANSWER]);
  });

  it("keeps the answer after the turn's own rows when they carry no turn start (older transcripts)", () => {
    const strip = (m: RawTranscriptMessage): RawTranscriptMessage => ({ ...m, playerOneTurnStart: undefined });
    const rows = [operatorLine, turnContext, steeredNotice, ownSend, toolCall, toolResult, answer].map(strip);
    expect(agentTexts(rows)).toEqual([ANSWER]);
  });

  it("still ends at a following turn: a timer's or another agent's row with a new turn start", () => {
    const timer: RawTranscriptMessage = {
      role: "user",
      content: "[system] Timer: check the release soak.",
      timestamp: T + 60,
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "system-notice" },
      playerOneTurnStart: "timer-turn",
      __playerOne: { clientMessageId: "timer:1", id: "t1", seq: 74400 },
    };
    const later: RawTranscriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Timer turn's answer" }],
      timestamp: T + 90,
    };
    expect(agentTexts([operatorLine, answer, timer, later])).toEqual([ANSWER]);
  });

  it("still ends at a notice that starts a turn of its own, and at another operator reply steered into this one", () => {
    const laterNotice: RawTranscriptMessage = { ...steeredNotice, playerOneTurnStart: "another-turn" };
    const anotherReply: RawTranscriptMessage = {
      ...operatorLine,
      content: "[system] Operator reply: hello?",
      playerOneSystem: {
        type: "operator-request",
        data: { event: "reply", requestId: "op_entry_1", replyText: "hello?" },
      },
      __playerOne: { clientMessageId: "inbox-reply:op_entry_1:second", id: "r2", seq: 74390 },
    };
    const later: RawTranscriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Not this turn's" }],
      timestamp: T + 90,
    };
    const anotherUnstamped: RawTranscriptMessage = { ...anotherReply, playerOneTurnStart: undefined };
    for (const ender of [laterNotice, anotherReply, anotherUnstamped]) {
      expect(agentTexts([operatorLine, answer, ender, later])).toEqual([ANSWER]);
    }
  });
});

describe("the agent's own 'Recent inbox thread' lines", () => {
  it("carry the answer that followed the turn's own rows", () => {
    const turn = extractPointedTurnMessages({
      pointer,
      transcriptMessages: [operatorLine, turnContext, toolCall, toolResult, answer],
    });
    expect(summarizeRecentThreadForPrompt(turn)).toEqual([
      "Operator: we dont support gemini anymore!",
      `Agent: ${ANSWER}`,
    ]);
  });
});

describe("an Inbox reply with files", () => {
  const PDF = { workspaceId: "ws", path: "attachments/a.pdf", fileName: "a.pdf", mimeType: "application/pdf", size: 9 };
  const PICTURE = { workspaceId: "ws", path: "attachments/b.png", fileName: "b.png", mimeType: "image/png", size: 9 };
  const pdfPart = { type: "file", url: "", ...PDF };
  const picturePart = {
    type: "image",
    workspaceId: "ws",
    path: "attachments/b.png",
    fileName: "b.png",
    mimeType: "image/png",
  };
  const held = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
  const read = (content: unknown) =>
    extractPointedTurnMessages({
      pointer,
      transcriptMessages: [{ ...operatorLine, playerOneSystem: undefined, provenance: undefined, content }],
    });
  const text = (words: string, refs = [PDF]) => ({ type: "text", text: appendAttachmentManifestToText(words, refs) });

  it("holds the files, never the block that names them", () => {
    expect(read(text("").text)[0].parts).toEqual([pdfPart]);
    expect(read([text("The brief.")])[0].parts).toEqual([{ type: "text", text: "The brief." }, pdfPart]);
  });

  it("shows a picture once: the row's own, or by name when the row doesn't hold it", () => {
    expect(read([text("", [PDF, PICTURE]), held])[0].parts).toEqual([held, pdfPart]);
    expect(read([text("", [PDF, PICTURE])])[0].parts).toEqual([pdfPart, picturePart]);
  });

  it("gives the agent's next reply a count of files, not the block", () => {
    expect(summarizeRecentThreadForPrompt(read(text("The brief.").text))).toEqual([
      "Operator: The brief. [1 attachment]",
    ]);
  });
});
