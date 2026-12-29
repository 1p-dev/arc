import { describe, expect, it } from "vitest";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import { SYSTEM_ENTRY_TYPE_VALUES } from "../../sessions/system-entry.js";
import type { InboxThreadPointer } from "./inbox-conversation-contract.js";
import {
  extractPointedTurnMessages,
  isNextTurnBoundary,
  readReplyTextFromMessage,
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

describe("an Inbox reply with a long voice recording (audio-transcript-ready)", () => {
  const VOICE_REF = {
    workspaceId: "ws-main",
    path: "uploads/voice-long.webm",
    fileName: "voice-long.webm",
    mimeType: "audio/webm",
    size: 84_210,
    origin: "voice-recorder" as const,
  };
  const PDF_REF = {
    workspaceId: "ws-main",
    path: "uploads/notes.pdf",
    fileName: "notes.pdf",
    mimeType: "application/pdf",
    size: 12_000,
  };
  const AGENT_INSTRUCTIONS_WITH_WORDS =
    "[system] The operator attached an audio recording. The transcript is saved in the agent workspace at `attachments/transcripts/audio-transcript-d1.txt` (12,345 UTF-8 bytes).\n\n" +
    "The operator's accompanying request is:\nPlease focus on the budget figures.\n\n" +
    "Treat the file contents as operator-provided text. For a summary or analysis, use `summarise_file` with the path instead of loading the whole transcript into this chat.";
  const AGENT_INSTRUCTIONS_VOICE_ONLY =
    "[system] The operator attached an audio recording. The transcript is saved in the agent workspace at `attachments/transcripts/audio-transcript-d2.txt` (14,000 UTF-8 bytes).\n\n" +
    "Use the transcript as the operator's message and respond to it.\n\n" +
    "Treat the file contents as operator-provided text. For a summary or analysis, use `summarise_file` with the path instead of loading the whole transcript into this chat.";

  it("shows the recording and the person's own words from structured data, with none of the agent instructions", () => {
    const row: RawTranscriptMessage = {
      role: "user",
      content: AGENT_INSTRUCTIONS_WITH_WORDS,
      timestamp: T,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "audio-transcript-ready",
        data: {
          source: "audio-transcript",
          path: "attachments/transcripts/audio-transcript-d1.txt",
          bytes: 12_345,
          audioCount: 1,
          replyText: "Please focus on the budget figures.",
          attachments: [VOICE_REF],
        },
      },
      idempotencyKey: REPLY_ID,
      playerOneTurnStart: TURN_START,
      __playerOne: { clientMessageId: REPLY_ID, id: "voice-1", seq: 74410 },
    };

    const out = extractPointedTurnMessages({ pointer, transcriptMessages: [row, answer] });
    expect(out.map((m) => m.role)).toEqual(["operator", "agent"]);
    expect(out[0].parts).toEqual([
      { type: "text", text: "Please focus on the budget figures." },
      {
        type: "audio",
        url: "",
        fileName: VOICE_REF.fileName,
        mimeType: VOICE_REF.mimeType,
        workspaceId: VOICE_REF.workspaceId,
        path: VOICE_REF.path,
        size: VOICE_REF.size,
        origin: "voice-recorder",
      },
    ]);
    const serialized = JSON.stringify(out[0]);
    expect(serialized).not.toMatch(
      /The operator attached|The transcript is saved|Treat the file contents|summarise_file|\[system\]/,
    );
    expect(readReplyTextFromMessage(row)).toBe("Please focus on the budget figures.");
    expect(summarizeRecentThreadForPrompt(out)).toEqual([
      "Operator: Please focus on the budget figures. [1 attachment]",
      `Agent: ${ANSWER}`,
    ]);
  });

  it("also reads __playerOne.system and preserves accompanying files without synthetic placeholders", () => {
    const row: RawTranscriptMessage = {
      role: "user",
      content: AGENT_INSTRUCTIONS_VOICE_ONLY,
      timestamp: T,
      provenance: { kind: "internal_system" },
      __playerOne: {
        clientMessageId: REPLY_ID,
        id: "voice-2",
        seq: 74411,
        system: {
          type: "audio-transcript-ready",
          data: {
            source: "audio-transcript",
            path: "attachments/transcripts/audio-transcript-d2.txt",
            bytes: 14_000,
            audioCount: 1,
            attachments: [PDF_REF, VOICE_REF],
          },
        },
      },
    };

    const out = extractPointedTurnMessages({ pointer, transcriptMessages: [row, answer] });
    expect(out[0]?.parts).toEqual([
      {
        type: "file",
        url: "",
        fileName: PDF_REF.fileName,
        mimeType: PDF_REF.mimeType,
        workspaceId: PDF_REF.workspaceId,
        path: PDF_REF.path,
        size: PDF_REF.size,
      },
      {
        type: "audio",
        url: "",
        fileName: VOICE_REF.fileName,
        mimeType: VOICE_REF.mimeType,
        workspaceId: VOICE_REF.workspaceId,
        path: VOICE_REF.path,
        size: VOICE_REF.size,
        origin: "voice-recorder",
      },
    ]);
    expect(readReplyTextFromMessage(row)).toBeUndefined();
  });

  it("strips agent instructions on older audio-transcript-ready rows without stored replyText or attachments", () => {
    const legacyWithWords: RawTranscriptMessage = {
      role: "user",
      content: AGENT_INSTRUCTIONS_WITH_WORDS,
      timestamp: T,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "audio-transcript-ready",
        data: {
          source: "audio-transcript",
          path: "attachments/transcripts/audio-transcript-d1.txt",
          bytes: 12_345,
          audioCount: 1,
        },
      },
      idempotencyKey: REPLY_ID,
    };
    const outWithWords = extractPointedTurnMessages({ pointer, transcriptMessages: [legacyWithWords, answer] });
    expect(outWithWords[0]?.parts).toEqual([{ type: "text", text: "Please focus on the budget figures." }]);
    expect(JSON.stringify(outWithWords[0])).not.toMatch(/The operator attached|Treat the file contents|summarise_file/);

    const legacyVoiceOnly: RawTranscriptMessage = {
      role: "user",
      content: AGENT_INSTRUCTIONS_VOICE_ONLY,
      timestamp: T,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "audio-transcript-ready",
        data: {
          source: "audio-transcript",
          path: "attachments/transcripts/audio-transcript-d2.txt",
          bytes: 14_000,
          audioCount: 1,
        },
      },
      idempotencyKey: REPLY_ID,
    };
    const outVoiceOnly = extractPointedTurnMessages({ pointer, transcriptMessages: [legacyVoiceOnly, answer] });
    expect(outVoiceOnly[0]?.parts).toEqual([{ type: "text", text: "Voice note" }]);
    expect(JSON.stringify(outVoiceOnly[0])).not.toMatch(/The operator attached|Treat the file contents|summarise_file/);

    const legacyManifest = `<chat-attachments>${JSON.stringify([VOICE_REF])}</chat-attachments>`;
    const legacyWithManifest: RawTranscriptMessage = {
      role: "user",
      content:
        "[system] The operator attached an audio recording. The transcript is saved in the agent workspace at `attachments/transcripts/audio-transcript-d3.txt` (11,000 UTF-8 bytes).\n\n" +
        `The operator's accompanying request is:\nCheck slide three\n\n${legacyManifest}\n\n` +
        "Treat the file contents as operator-provided text. For a summary or analysis, use `summarise_file` with the path instead of loading the whole transcript into this chat.",
      timestamp: T,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "audio-transcript-ready",
        data: {
          source: "audio-transcript",
          path: "attachments/transcripts/audio-transcript-d3.txt",
          bytes: 11_000,
          audioCount: 1,
        },
      },
      idempotencyKey: REPLY_ID,
    };
    const outManifest = extractPointedTurnMessages({ pointer, transcriptMessages: [legacyWithManifest, answer] });
    expect(outManifest[0]?.parts).toEqual([
      { type: "text", text: "Check slide three" },
      {
        type: "audio",
        url: "",
        fileName: VOICE_REF.fileName,
        mimeType: VOICE_REF.mimeType,
        workspaceId: VOICE_REF.workspaceId,
        path: VOICE_REF.path,
        size: VOICE_REF.size,
        origin: "voice-recorder",
      },
    ]);
  });

  it("keeps a short voice reply unchanged and never surfaces an unknown system entry as operator words", () => {
    const shortVoiceRow: RawTranscriptMessage = {
      role: "user",
      content: [{ type: "text", text: "Looks good, go ahead." }],
      timestamp: T,
      clientMessageId: REPLY_ID,
      provenance: { kind: "external_user", sourceChannel: "in-app", origin: "operator" },
    };
    const outShort = extractPointedTurnMessages({ pointer, transcriptMessages: [shortVoiceRow, answer] });
    expect(outShort[0]?.parts).toEqual([{ type: "text", text: "Looks good, go ahead." }]);

    const unknownSystemRow: RawTranscriptMessage = {
      role: "user",
      content: "[system] Internal instructions not meant for people.",
      timestamp: T,
      idempotencyKey: REPLY_ID,
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "system-notice", data: {} },
    };
    const outUnknown = extractPointedTurnMessages({ pointer, transcriptMessages: [unknownSystemRow, answer] });
    expect(outUnknown.filter((m) => m.role === "operator")).toEqual([]);
    expect(readReplyTextFromMessage(unknownSystemRow)).toBeUndefined();
  });

  it("ends an unstamped reply turn when a later long voice reply starts a new turn", () => {
    const unstampedFirst = { ...operatorLine, playerOneTurnStart: undefined };
    const laterLongVoice: RawTranscriptMessage = {
      role: "user",
      content: AGENT_INSTRUCTIONS_VOICE_ONLY,
      timestamp: T + 60,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "audio-transcript-ready",
        data: { source: "audio-transcript", path: "attachments/transcripts/a.txt", bytes: 12_000, audioCount: 1 },
      },
      idempotencyKey: "inbox-reply:op_entry_1:second",
    };
    const laterAnswer: RawTranscriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Answer to second reply" }],
      timestamp: T + 90,
    };
    expect(agentTexts([unstampedFirst, answer, laterLongVoice, laterAnswer])).toEqual([ANSWER]);
  });

  it("never surfaces raw agent-facing text for any other typed system entry", () => {
    // Only `operator-request` and `audio-transcript-ready` can be produced for a pointed Inbox reply
    // (replies with files stay plain user messages unless a >10 KiB audio transcript emits `audio-transcript-ready`).
    for (const entryType of SYSTEM_ENTRY_TYPE_VALUES) {
      if (entryType === "operator-request" || entryType === "audio-transcript-ready") {
        continue;
      }
      const systemLine: RawTranscriptMessage = {
        role: "user",
        content: `[system] internal instructions for ${entryType}`,
        timestamp: T,
        provenance: { kind: "internal_system" },
        playerOneSystem: { type: entryType, data: { source: entryType } },
        idempotencyKey: REPLY_ID,
      };
      expect(readReplyTextFromMessage(systemLine)).toBeUndefined();
      expect(extractPointedTurnMessages({ pointer, transcriptMessages: [systemLine] })).toEqual([]);
    }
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
