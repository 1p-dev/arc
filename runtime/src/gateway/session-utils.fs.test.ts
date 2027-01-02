import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { buildLargeTranscriptReferenceMessage } from "../media-understanding/workspace-attachment-preprocessor.js";
import { appendAttachmentManifestToText } from "../sessions/chat-attachment-manifest-codec.js";
import * as transcriptFile from "../sessions/transcript-file.js";
import * as lineStream from "../sessions/transcript-line-stream.js";
import { invalidateSessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import { archiveSessionTranscripts as archiveSessionTranscriptsLight } from "./session-archive.fs.js";
import { createToolSummaryPreviewTranscriptLines } from "./session-preview.test-helpers.js";
import { transcriptUsageScansSettledForTests } from "./session-transcript-usage.js";
import {
  archiveSessionTranscripts,
  purgeSessionTranscripts,
  restoreDeletedSessionTranscript,
  readFirstUserMessageFromTranscript,
  readLastMessagePreviewFromTranscript,
  readLatestSessionUsageFromTranscript,
  readSessionMessages,
  readSessionMessagesAsync,
  readSessionTitleFieldsFromTranscript,
  readSessionPreviewItemsFromTranscript,
  resolveSessionTranscriptCandidates,
} from "./session-utils.fs.js";

function registerTempSessionStore(prefix: string, assignPaths: (tmpDir: string, storePath: string) => void) {
  let dir = "";
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    assignPaths(dir, path.join(dir, "sessions.json"));
  });
  afterAll(() => {
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function writeTranscript(tmpDir: string, sessionId: string, lines: unknown[]): string {
  const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
  fs.writeFileSync(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"), "utf-8");
  return transcriptPath;
}

function buildBasicSessionTranscript(
  sessionId: string,
  userText = "Hello world",
  assistantText = "Hi there",
): unknown[] {
  return [
    { type: "session", version: 1, id: sessionId },
    { message: { role: "user", content: userText } },
    { message: { role: "assistant", content: assistantText } },
  ];
}

describe("readFirstUserMessageFromTranscript", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-fs-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  test("extracts first user text across supported content formats", () => {
    const cases = [
      {
        sessionId: "test-session-1",
        lines: [
          JSON.stringify({ type: "session", version: 1, id: "test-session-1" }),
          JSON.stringify({ message: { role: "user", content: "Hello world" } }),
          JSON.stringify({ message: { role: "assistant", content: "Hi there" } }),
        ],
        expected: "Hello world",
      },
      {
        sessionId: "test-session-2",
        lines: [
          JSON.stringify({ type: "session", version: 1, id: "test-session-2" }),
          JSON.stringify({
            message: {
              role: "user",
              content: [{ type: "text", text: "Array message content" }],
            },
          }),
        ],
        expected: "Array message content",
      },
      {
        sessionId: "test-session-2b",
        lines: [
          JSON.stringify({ type: "session", version: 1, id: "test-session-2b" }),
          JSON.stringify({
            message: {
              role: "user",
              content: [{ type: "input_text", text: "Input text content" }],
            },
          }),
        ],
        expected: "Input text content",
      },
    ] as const;

    for (const testCase of cases) {
      const transcriptPath = path.join(tmpDir, `${testCase.sessionId}.jsonl`);
      fs.writeFileSync(transcriptPath, testCase.lines.join("\n"), "utf-8");
      const result = readFirstUserMessageFromTranscript(testCase.sessionId, storePath);
      expect(result, testCase.sessionId).toBe(testCase.expected);
    }
  });
  test("skips non-user messages to find first user message", () => {
    const sessionId = "test-session-3";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "system", content: "System prompt" } }),
      JSON.stringify({ message: { role: "assistant", content: "Greeting" } }),
      JSON.stringify({ message: { role: "user", content: "First user question" } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readFirstUserMessageFromTranscript(sessionId, storePath);
    expect(result).toBe("First user question");
  });

  test("skips inter-session user messages by default", () => {
    const sessionId = "test-session-inter-session";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({
        message: {
          role: "user",
          content: "Forwarded by session tool",
          provenance: { kind: "inter_session", sourceTool: "sessions_send" },
        },
      }),
      JSON.stringify({
        message: { role: "user", content: "Real user message" },
      }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readFirstUserMessageFromTranscript(sessionId, storePath);
    expect(result).toBe("Real user message");
  });

  test("returns null when no user messages exist", () => {
    const sessionId = "test-session-4";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "system", content: "System prompt" } }),
      JSON.stringify({ message: { role: "assistant", content: "Greeting" } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readFirstUserMessageFromTranscript(sessionId, storePath);
    expect(result).toBeNull();
  });

  test("handles malformed JSON lines gracefully", () => {
    const sessionId = "test-session-5";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = ["not valid json", JSON.stringify({ message: { role: "user", content: "Valid message" } })];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readFirstUserMessageFromTranscript(sessionId, storePath);
    expect(result).toBe("Valid message");
  });

  test("returns null for empty content", () => {
    const sessionId = "test-session-8";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ message: { role: "user", content: "" } }),
      JSON.stringify({ message: { role: "user", content: "Second message" } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readFirstUserMessageFromTranscript(sessionId, storePath);
    expect(result).toBe("Second message");
  });
});

describe("readLastMessagePreviewFromTranscript", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-fs-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  // Security review of lane card-rulings, note 4: the chat lists draw a card's answer from its marker, so only the
  // runtime's stamped answer row keeps one; a typed one, a visitor's in a public chat included, is escaped.
  test("keeps a card's answer marker only on the runtime's stamped answer row", () => {
    const marker = '<!-- ui_response:ui_abcdefghijklmnopqrst {"action":"save","round":1,"revision":1,"values":{}} -->';
    const stamp = { uiId: "ui_abcdefghijklmnopqrst", round: 1, revision: 1, action: "save" };
    const write = (sessionId: string, message: Record<string, unknown>) =>
      fs.writeFileSync(path.join(tmpDir, `${sessionId}.jsonl`), JSON.stringify({ message }), "utf-8");
    write("last-typed-marker", { role: "user", content: `Card: save\n\n${marker}` });
    write("last-stamped-answer", { role: "user", content: `Card: save\n\n${marker}`, uiResponse: stamp });
    write("last-agent-marker", { role: "assistant", content: `Done.\n\n${marker}` });
    expect(readLastMessagePreviewFromTranscript("last-typed-marker", storePath)).toBe(
      `Card: save\n\n${marker.slice("<!-- ".length, -" -->".length)}`,
    );
    expect(readLastMessagePreviewFromTranscript("last-stamped-answer", storePath)).toBe(`Card: save\n\n${marker}`);
    expect(readLastMessagePreviewFromTranscript("last-agent-marker", storePath)).not.toContain("<!--");
  });

  // #78: the web chat shows what audio_say spoke in the voice quote, so a Speak back reply can carry no text of its own.
  test("previews a Speak back reply by what audio_say spoke when the reply adds no text", () => {
    const rows = [
      { message: { role: "user", content: "What changed?" } },
      {
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "audio_say", arguments: { text: "No tubes now." } }],
        },
      },
      { message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "{}" }] } },
      { message: { role: "assistant", content: [] } },
    ];
    fs.writeFileSync(
      path.join(tmpDir, "last-spoken-only.jsonl"),
      rows.map((row) => JSON.stringify(row)).join("\n"),
      "utf-8",
    );
    expect(readLastMessagePreviewFromTranscript("last-spoken-only", storePath)).toBe("No tubes now.");
  });

  test("returns null for empty file", () => {
    const sessionId = "test-last-empty";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath, "", "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBeNull();
  });

  test("returns the last user or assistant message from transcript", () => {
    const cases = [
      {
        sessionId: "test-last-user",
        lines: [
          JSON.stringify({ message: { role: "user", content: "First user" } }),
          JSON.stringify({ message: { role: "assistant", content: "First assistant" } }),
          JSON.stringify({ message: { role: "user", content: "Last user message" } }),
        ],
        expected: "Last user message",
      },
      {
        sessionId: "test-last-assistant",
        lines: [
          JSON.stringify({ message: { role: "user", content: "User question" } }),
          JSON.stringify({ message: { role: "assistant", content: "Final assistant reply" } }),
        ],
        expected: "Final assistant reply",
      },
    ] as const;

    for (const testCase of cases) {
      const transcriptPath = path.join(tmpDir, `${testCase.sessionId}.jsonl`);
      fs.writeFileSync(transcriptPath, testCase.lines.join("\n"), "utf-8");
      const result = readLastMessagePreviewFromTranscript(testCase.sessionId, storePath);
      expect(result).toBe(testCase.expected);
    }
  });

  test("skips system messages to find last user/assistant", () => {
    const sessionId = "test-last-skip-system";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ message: { role: "user", content: "Real last" } }),
      JSON.stringify({ message: { role: "system", content: "System at end" } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBe("Real last");
  });

  test("skips hidden internal-turn assistants in the last-message preview", () => {
    const sessionId = "test-last-skip-hidden-assistant";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ message: { role: "user", content: "Voice call started" } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: "Ready.",
          playerOneDisplay: {
            hidden: true,
            reason: "internal-system-entry-turn",
          },
        },
      }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBe("Voice call started");
  });

  test("returns null when no user/assistant messages exist", () => {
    const sessionId = "test-last-no-match";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "system", content: "Only system" } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBeNull();
  });

  test("handles malformed JSON lines gracefully (last preview)", () => {
    const sessionId = "test-last-malformed";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [JSON.stringify({ message: { role: "user", content: "Valid first" } }), "not valid json at end"];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBe("Valid first");
  });

  test("handles array/output_text content formats", () => {
    const cases = [
      {
        sessionId: "test-last-array",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Array content response" }],
        },
        expected: "Array content response",
      },
      {
        sessionId: "test-last-output-text",
        message: {
          role: "assistant",
          content: [{ type: "output_text", text: "Output text response" }],
        },
        expected: "Output text response",
      },
    ] as const;
    for (const testCase of cases) {
      const transcriptPath = path.join(tmpDir, `${testCase.sessionId}.jsonl`);
      fs.writeFileSync(transcriptPath, JSON.stringify({ message: testCase.message }), "utf-8");
      const result = readLastMessagePreviewFromTranscript(testCase.sessionId, storePath);
      expect(result, testCase.sessionId).toBe(testCase.expected);
    }
  });

  test("skips empty content to find previous message", () => {
    const sessionId = "test-last-skip-empty";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ message: { role: "assistant", content: "Has content" } }),
      JSON.stringify({ message: { role: "user", content: "" } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBe("Has content");
  });

  test("reads from end of large file (16KB window)", () => {
    const sessionId = "test-last-large";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const padding = JSON.stringify({ message: { role: "user", content: "x".repeat(500) } });
    const lines: string[] = [];
    for (let i = 0; i < 30; i++) {
      lines.push(padding);
    }
    lines.push(JSON.stringify({ message: { role: "assistant", content: "Last in large file" } }));
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBe("Last in large file");
  });

  test("handles valid UTF-8 content", () => {
    const sessionId = "test-last-utf8";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const validLine = JSON.stringify({
      message: { role: "user", content: "Valid UTF-8: 你好世界 🌍" },
    });
    fs.writeFileSync(transcriptPath, validLine, "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBe("Valid UTF-8: 你好世界 🌍");
  });

  test("strips inline directives from last preview text", () => {
    const sessionId = "test-last-strip-inline-directives";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({
        message: {
          role: "assistant",
          content: "Hello [[reply_to_current]] world [[audio_as_voice]]",
        },
      }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const result = readLastMessagePreviewFromTranscript(sessionId, storePath);
    expect(result).toBe("Hello  world");
  });

  test("strips chat-attachments blocks from last message preview and first user message, returning Attached file for file-only messages", () => {
    const manifest =
      '<chat-attachments>[{"workspaceId":"ws-1","path":"uploads/report.pdf","fileName":"report.pdf","mimeType":"application/pdf","size":1024}]</chat-attachments>';
    const truncated =
      '<chat-attachments>[{"workspaceId":"ws-1","path":"uploads/report.pdf","fileName":"report.pdf","mimeType":"application';

    const write = (sessionId: string, messages: Array<Record<string, unknown>>) => {
      fs.writeFileSync(
        path.join(tmpDir, `${sessionId}.jsonl`),
        messages.map((message) => JSON.stringify({ message })).join("\n"),
        "utf-8",
      );
    };

    write("last-words-and-file", [{ role: "user", content: `Review the report\n\n${manifest}` }]);
    write("last-file-only", [{ role: "user", content: manifest }]);
    write("last-assistant-file-only", [{ role: "assistant", content: [{ type: "text", text: manifest }] }]);
    write("last-truncated-words-and-file", [{ role: "user", content: `Look at this\n\n${truncated}` }]);
    write("last-truncated-file-only", [{ role: "user", content: truncated }]);

    expect(readLastMessagePreviewFromTranscript("last-words-and-file", storePath)).toBe("Review the report");
    expect(readSessionTitleFieldsFromTranscript("last-words-and-file", storePath)).toEqual({
      firstUserMessage: "Review the report",
      lastMessagePreview: "Review the report",
    });

    expect(readLastMessagePreviewFromTranscript("last-file-only", storePath)).toBe("Attached file");
    expect(readSessionTitleFieldsFromTranscript("last-file-only", storePath)).toEqual({
      firstUserMessage: "Attached file",
      lastMessagePreview: "Attached file",
    });

    expect(readLastMessagePreviewFromTranscript("last-assistant-file-only", storePath)).toBe("Attached file");
    expect(readLastMessagePreviewFromTranscript("last-truncated-words-and-file", storePath)).toBe("Look at this");
    expect(readLastMessagePreviewFromTranscript("last-truncated-file-only", storePath)).toBe("Attached file");
  });
});

describe("shared transcript read behaviors", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-fs-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  test("returns null for missing transcript files", () => {
    expect(readFirstUserMessageFromTranscript("missing-session", storePath)).toBeNull();
    expect(readLastMessagePreviewFromTranscript("missing-session", storePath)).toBeNull();
  });

  test("uses sessionFile overrides when provided", () => {
    const sessionId = "test-shared-custom";
    const firstPath = path.join(tmpDir, "custom-first.jsonl");
    const lastPath = path.join(tmpDir, "custom-last.jsonl");

    fs.writeFileSync(
      firstPath,
      [
        JSON.stringify({ type: "session", version: 1, id: sessionId }),
        JSON.stringify({ message: { role: "user", content: "Custom file message" } }),
      ].join("\n"),
      "utf-8",
    );
    fs.writeFileSync(
      lastPath,
      JSON.stringify({ message: { role: "assistant", content: "Custom file last" } }),
      "utf-8",
    );

    expect(readFirstUserMessageFromTranscript(sessionId, storePath, firstPath)).toBe("Custom file message");
    expect(readLastMessagePreviewFromTranscript(sessionId, storePath, lastPath)).toBe("Custom file last");
  });

  test("trims whitespace in extracted previews", () => {
    const firstSessionId = "test-shared-first-trim";
    const lastSessionId = "test-shared-last-trim";

    fs.writeFileSync(
      path.join(tmpDir, `${firstSessionId}.jsonl`),
      JSON.stringify({ message: { role: "user", content: "  Padded message  " } }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, `${lastSessionId}.jsonl`),
      JSON.stringify({ message: { role: "assistant", content: "  Padded response  " } }),
      "utf-8",
    );

    expect(readFirstUserMessageFromTranscript(firstSessionId, storePath)).toBe("Padded message");
    expect(readLastMessagePreviewFromTranscript(lastSessionId, storePath)).toBe("Padded response");
  });
});

describe("readSessionTitleFieldsFromTranscript cache", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-fs-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  test("returns cached values without re-reading when unchanged", () => {
    const sessionId = "test-cache-1";
    writeTranscript(tmpDir, sessionId, buildBasicSessionTranscript(sessionId));

    const readSpy = vi.spyOn(fs, "readSync");

    const first = readSessionTitleFieldsFromTranscript(sessionId, storePath);
    const readsAfterFirst = readSpy.mock.calls.length;
    expect(readsAfterFirst).toBeGreaterThan(0);

    const second = readSessionTitleFieldsFromTranscript(sessionId, storePath);
    expect(second).toEqual(first);
    expect(readSpy.mock.calls.length).toBe(readsAfterFirst);
    readSpy.mockRestore();
  });

  test("invalidates cache when transcript changes", () => {
    const sessionId = "test-cache-2";
    const transcriptPath = writeTranscript(tmpDir, sessionId, buildBasicSessionTranscript(sessionId, "First", "Old"));

    const readSpy = vi.spyOn(fs, "readSync");

    const first = readSessionTitleFieldsFromTranscript(sessionId, storePath);
    const readsAfterFirst = readSpy.mock.calls.length;
    expect(first.lastMessagePreview).toBe("Old");

    fs.appendFileSync(
      transcriptPath,
      `\n${JSON.stringify({ message: { role: "assistant", content: "New" } })}`,
      "utf-8",
    );

    const second = readSessionTitleFieldsFromTranscript(sessionId, storePath);
    expect(second.lastMessagePreview).toBe("New");
    expect(readSpy.mock.calls.length).toBeGreaterThan(readsAfterFirst);
    readSpy.mockRestore();
  });
});

describe("readSessionMessages", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-fs-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  test("includes synthetic compaction markers for compaction entries", () => {
    const sessionId = "test-session-compaction";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "user", content: "Hello" } }),
      JSON.stringify({
        type: "compaction",
        id: "comp-1",
        timestamp: "2026-02-07T00:00:00.000Z",
        summary: "Compacted history",
        firstKeptEntryId: "x",
        tokensBefore: 123,
      }),
      JSON.stringify({ message: { role: "assistant", content: "World" } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");

    const out = readSessionMessages(sessionId, storePath);
    expect(out).toHaveLength(3);
    const marker = out[1] as {
      role: string;
      content?: Array<{ text?: string }>;
      __playerOne?: { kind?: string; id?: string };
      timestamp?: number;
    };
    expect(marker.role).toBe("system");
    expect(marker.content?.[0]?.text).toBe("Compaction");
    expect(marker.__playerOne?.kind).toBe("compaction");
    expect(marker.__playerOne?.id).toBe("comp-1");
    expect(typeof marker.timestamp).toBe("number");
  });

  test("projects a displayed mid-turn custom record as one clean user message", () => {
    const sessionId = "test-session-mid-turn";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: "session", version: 1, id: sessionId }),
        JSON.stringify({
          type: "custom_message",
          id: "steer-1",
          parentId: null,
          customType: "player-one.mid_turn_message",
          display: false,
          content: "[Mid-turn message]\n\nprivate model context\n\nclean text",
          details: {
            source: "user",
            displayText: "clean text",
            clientMessageId: "send-steer-1",
            replyToMessage: true,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:researcher:main",
              sourceTool: "oc_agent_chat",
            },
            teamChat: {
              threadId: "thread-1",
              fromAgentId: "researcher",
              fromSessionKey: "agent:researcher:main",
              toAgentId: "main",
              toSessionKey: "agent:main:main",
              deliveryMode: "wake",
              direction: "incoming",
              runId: "run-1",
            },
          },
          timestamp: "2026-07-12T10:00:00.000Z",
        }),
      ].join("\n"),
      "utf-8",
    );

    const messages = readSessionMessages(sessionId, storePath);
    expect(messages).toEqual([
      expect.objectContaining({
        role: "user",
        content: "clean text",
        provenance: expect.objectContaining({
          kind: "inter_session",
          sourceSessionKey: "agent:researcher:main",
          sourceTool: "oc_agent_chat",
        }),
        teamChat: expect.objectContaining({
          threadId: "thread-1",
          direction: "incoming",
          runId: "run-1",
        }),
        __playerOne: {
          id: "steer-1",
          seq: 1,
          clientMessageId: "send-steer-1",
          replyToMessage: true,
        },
      }),
    ]);
  });

  test("projects a persisted client message id without changing user content", () => {
    const sessionId = "test-session-client-message-id";
    writeTranscript(tmpDir, sessionId, [
      { type: "session", version: 1, id: sessionId },
      {
        id: "user-1",
        message: {
          role: "user",
          content: "clean user text",
          clientMessageId: "send-user-1",
          replyToMessage: true,
        },
      },
    ]);

    const messages = readSessionMessages(sessionId, storePath);
    expect(messages).toEqual([
      expect.objectContaining({
        role: "user",
        content: "clean user text",
        __playerOne: {
          id: "user-1",
          seq: 1,
          clientMessageId: "send-user-1",
          replyToMessage: true,
        },
      }),
    ]);
    expect(messages[0]).not.toHaveProperty("clientMessageId");
    expect(messages[0]).not.toHaveProperty("replyToMessage");
  });

  test("reads cross-agent absolute sessionFile across store-root layouts", () => {
    const cases = [
      {
        sessionId: "cross-agent-default-root",
        sessionFile: path.join(tmpDir, "agents", "ops", "sessions", "cross-agent-default-root.jsonl"),
        wrongStorePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
        message: { role: "user", content: "from-ops" },
      },
      {
        sessionId: "cross-agent-custom-root",
        sessionFile: path.join(tmpDir, "custom", "agents", "ops", "sessions", "cross-agent-custom-root.jsonl"),
        wrongStorePath: path.join(tmpDir, "custom", "agents", "main", "sessions", "sessions.json"),
        message: { role: "assistant", content: "from-custom-ops" },
      },
    ] as const;

    for (const testCase of cases) {
      fs.mkdirSync(path.dirname(testCase.sessionFile), { recursive: true });
      fs.writeFileSync(
        testCase.sessionFile,
        [
          JSON.stringify({ type: "session", version: 1, id: testCase.sessionId }),
          JSON.stringify({ message: testCase.message }),
        ].join("\n"),
        "utf-8",
      );

      const out = readSessionMessages(testCase.sessionId, testCase.wrongStorePath, testCase.sessionFile);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject(testCase.message);
      expect((out[0] as { __playerOne?: { seq?: number } }).__playerOne?.seq).toBe(1);
    }
  });
});

describe("readSessionMessagesAsync", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-async-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const timestamp = "2026-02-07T00:00:00.000Z";
  const said = (role: "user" | "assistant", content: string) => ({ timestamp, message: { role, content } });
  const model = (modelId: string) => ({ type: "model_change", timestamp, provider: "anthropic", modelId });
  const effort = (thinkingLevel: string) => ({ type: "thinking_level_change", timestamp, thinkingLevel });
  const snapshot = (customType: string, data: Record<string, unknown>) => ({
    type: "custom",
    customType,
    timestamp,
    data,
  });
  const noticeToken = `rn_${"a1".repeat(12)}`;

  /** Every kind of line the reader shows, with switches written in both orders, and a run-notice link last. */
  function writeMixedTranscript(sessionId: string): void {
    const lines = [
      { type: "session", version: 1, id: sessionId },
      model("one"),
      effort("low"),
      said("user", "first"),
      said("assistant", "second"),
      effort("high"),
      model("two"),
      said("user", "third"),
      { type: "compaction", id: "comp-1", timestamp, summary: "earlier" },
      model("three"),
      effort("low"),
      said("assistant", "fourth"),
      effort("high"),
      {
        type: "custom_message",
        id: "steer-1",
        customType: "player-one.mid_turn_message",
        content: "model context",
        details: { displayText: "fifth" },
        timestamp,
      },
      snapshot("model-snapshot", { provider: "anthropic", modelId: "four" }),
      snapshot("thinking-snapshot", { thinkingLevel: "low" }),
      said("user", `call https://gateway.example/webhooks/${noticeToken} when done`),
    ].map((line) => JSON.stringify(line));
    fs.writeFileSync(
      path.join(tmpDir, `${sessionId}.jsonl`),
      `${lines.slice(0, 5).join("\r\n")}\r\n\nnot json\n${lines.slice(5).join("\n")}\n{"message":{"role":"user"`,
      "utf-8",
    );
  }

  test("gives the messages the sync reader gives, without reading the file in one go", async () => {
    const sessionId = "async-same-output";
    writeMixedTranscript(sessionId);
    const whole = readSessionMessages(sessionId, storePath);
    expect(whole).toHaveLength(11);

    const oneGoSync = vi.spyOn(transcriptFile, "readTranscriptFileSync");
    const oneGo = vi.spyOn(transcriptFile, "readTranscriptFile");
    expect(await readSessionMessagesAsync(sessionId, storePath)).toEqual(whole);
    expect(oneGoSync).not.toHaveBeenCalled();
    expect(oneGo).not.toHaveBeenCalled();
  });

  test("gives the sync reader's last messages at every limit", async () => {
    const sessionId = "async-every-limit";
    writeMixedTranscript(sessionId);
    const whole = readSessionMessages(sessionId, storePath);
    for (let limit = 1; limit <= whole.length + 1; limit += 1) {
      expect(await readSessionMessagesAsync(sessionId, storePath, undefined, { limit }), `limit ${limit}`).toEqual(
        whole.slice(-limit),
      );
    }
  });

  test.each([{ limit: undefined }, { limit: 1 }])("redacts a run-notice link (limit $limit)", async ({ limit }) => {
    const sessionId = "async-redacted";
    writeMixedTranscript(sessionId);

    const text = JSON.stringify(await readSessionMessagesAsync(sessionId, storePath, undefined, { limit }));

    expect(text).toContain("/webhooks/***");
    expect(text).not.toContain(noticeToken);
  });

  test("starts again when the read met the file half-written, though no rewrite was announced", async () => {
    const sessionId = "async-ended-early";
    const file = writeTranscript(tmpDir, sessionId, [said("user", "first"), said("assistant", "newest")]);
    const whole = fs.readFileSync(file);
    const read = lineStream.readTranscriptLinesOffLoop;
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementationOnce(async (...args) => {
      writeTranscript(tmpDir, sessionId, [said("user", "first")]);
      const scan = await read(...args);
      // The writer finishes between the last read and the stat that follows it.
      fs.writeFileSync(file, whole);
      return { ...scan, snapshotAfter: scan.snapshotAfter && { ...scan.snapshotAfter, size: whole.length } };
    });

    expect(await readSessionMessagesAsync(sessionId, storePath)).toMatchObject([
      { role: "user", content: "first" },
      { role: "assistant", content: "newest" },
    ]);
  });

  test("starts again when the transcript is cut back during the read, though no rewrite was announced", async () => {
    const sessionId = "async-cut-back";
    const kept = said("user", "kept");
    const file = writeTranscript(tmpDir, sessionId, [kept, said("assistant", "cut")]);
    const read = lineStream.readTranscriptLinesOffLoop;
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementationOnce((filePath, onLine, options) =>
      read(
        filePath,
        (line) => {
          onLine(line);
          fs.truncateSync(file, Buffer.byteLength(JSON.stringify(kept)));
        },
        options,
      ),
    );

    expect(await readSessionMessagesAsync(sessionId, storePath)).toMatchObject([{ role: "user", content: "kept" }]);
  });

  test("starts again when the transcript is rewritten in place during the read", async () => {
    const sessionId = "async-rewritten";
    const file = writeTranscript(tmpDir, sessionId, [said("user", "old")]);
    const read = lineStream.readTranscriptLinesOffLoop;
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementationOnce(async (...args) => {
      const scan = await read(...args);
      writeTranscript(tmpDir, sessionId, [said("user", "new"), said("assistant", "next")]);
      invalidateSessionTranscriptMutation({ path: file, reason: "rewrite" });
      return scan;
    });

    expect(await readSessionMessagesAsync(sessionId, storePath)).toMatchObject([
      { role: "user", content: "new" },
      { role: "assistant", content: "next" },
    ]);
  });

  test("answers with what it read when a reset moves the transcript away during the read", async () => {
    const sessionId = "async-moved-away";
    const file = writeTranscript(tmpDir, sessionId, [said("user", "kept")]);
    const read = lineStream.readTranscriptLinesOffLoop;
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementationOnce(async (...args) => {
      const scan = await read(...args);
      fs.renameSync(file, `${file}.reset.1`);
      invalidateSessionTranscriptMutation({ path: file, reason: "replace" });
      return scan;
    });

    expect(await readSessionMessagesAsync(sessionId, storePath)).toMatchObject([{ role: "user", content: "kept" }]);
  });

  test("answers nothing when a reset moves the transcript away before it is opened", async () => {
    const sessionId = "async-gone-at-open";
    const file = writeTranscript(tmpDir, sessionId, [said("user", "old")]);
    const read = lineStream.readTranscriptLinesOffLoop;
    vi.spyOn(lineStream, "readTranscriptLinesOffLoop").mockImplementationOnce((...args) => {
      fs.renameSync(file, `${file}.reset.1`);
      return read(...args);
    });

    expect(await readSessionMessagesAsync(sessionId, storePath)).toEqual([]);
  });

  test("answers nothing for a chat with no transcript", async () => {
    expect(await readSessionMessagesAsync("async-missing", storePath, undefined, { limit: 5 })).toEqual([]);
  });
});

// Switch-marker dividers: a squiggle only on a VALUE change after conversation
// has begun; a simultaneous model+effort change folds into ONE model divider
// that carries the level. The runtime's paged reader implements the same
// semantics; keep its chat-history-index tests in lockstep with these.
//
// Seq numbering: every marker RECORD consumes one seq slot even when its
// display item is suppressed or folded away — the same basis as the paged
// index and mutation resolvers through sessions/transcript-records.ts. The seq
// pins below guard that parity: a reader that skips suppressed markers when
// numbering makes the UI's fork/rewind/delete seqs resolve off-target.
describe("readSessionMessages switch-marker dividers", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-markers-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  const userMsg = (text: string) => ({ message: { role: "user", content: text } });
  const assistantMsg = (text: string) => ({ message: { role: "assistant", content: text } });
  const piModel = (provider: string, modelId: string) => ({
    type: "model_change",
    provider,
    modelId,
  });
  const piThinking = (thinkingLevel: string) => ({ type: "thinking_level_change", thinkingLevel });
  const snapModel = (provider: string, modelId: string, credentialType?: string, initiatedBy?: "agent" | "auto") => ({
    type: "custom",
    customType: "model-snapshot",
    data: {
      timestamp: 1748772000000,
      provider,
      modelApi: "x",
      modelId,
      ...(credentialType ? { credentialType } : {}),
      ...(initiatedBy ? { initiatedBy } : {}),
    },
  });
  const snapThinking = (thinkingLevel: string) => ({
    type: "custom",
    customType: "thinking-snapshot",
    data: { timestamp: 1748772000000, thinkingLevel },
  });
  const kinds = (messages: unknown[]) =>
    messages.map((m) => (m as { __playerOne?: { kind?: string } }).__playerOne?.kind);
  const seqs = (messages: unknown[]) => messages.map((m) => (m as { __playerOne?: { seq?: number } }).__playerOne?.seq);

  function readLines(sessionId: string, lines: unknown[]): unknown[] {
    fs.writeFileSync(
      path.join(tmpDir, `${sessionId}.jsonl`),
      lines.map((line) => JSON.stringify(line)).join("\n"),
      "utf-8",
    );
    return readSessionMessages(sessionId, storePath);
  }

  test("session-open overrides followed by same-value run snapshots render no divider", () => {
    const out = readLines("markers-new-chat", [
      { type: "session", version: 1, id: "markers-new-chat" },
      piModel("xai", "grok-4.3"),
      piThinking("low"),
      snapModel("xai", "grok-4.3"),
      snapThinking("low"),
      userMsg("hello"),
      assistantMsg("hi"),
    ]);
    expect(kinds(out)).toEqual([undefined, undefined]);
    // The four suppressed baseline markers occupy seqs 1..4.
    expect(seqs(out)).toEqual([5, 6]);
  });

  test("simultaneous model+effort change folds into one model divider carrying the level", () => {
    const out = readLines("markers-simultaneous", [
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("low"),
      userMsg("one"),
      assistantMsg("two"),
      snapModel("xai", "grok-4.3", "oauth"),
      snapThinking("high"),
      userMsg("three"),
    ]);
    expect(kinds(out)).toEqual([undefined, undefined, "model_change", undefined]);
    // Baselines at 1..2; divider carries the model record's seq 5; the folded
    // thinking record keeps slot 6 invisibly.
    expect(seqs(out)).toEqual([3, 4, 5, 7]);
    const divider = out[2] as {
      content?: Array<{ text?: string }>;
      __playerOne?: {
        modelId?: string;
        credentialType?: string;
        thinkingLevel?: string;
      };
    };
    expect(divider.__playerOne?.modelId).toBe("grok-4.3");
    expect(divider.__playerOne?.credentialType).toBe("oauth");
    expect(divider.__playerOne?.thinkingLevel).toBe("high");
    expect(divider.content?.[0]?.text).toBe("Switched to grok-4.3 · effort high");
  });

  test("model-only switch is stamped with the level already in effect", () => {
    const out = readLines("markers-model-only", [
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      userMsg("one"),
      assistantMsg("two"),
      snapModel("openai", "gpt-5.5"),
      userMsg("three"),
    ]);
    expect(kinds(out)).toEqual([undefined, undefined, "model_change", undefined]);
    expect(seqs(out)).toEqual([3, 4, 5, 6]);
    const divider = out[2] as {
      content?: Array<{ text?: string }>;
      __playerOne?: { thinkingLevel?: string };
    };
    expect(divider.__playerOne?.thinkingLevel).toBe("medium");
    expect(divider.content?.[0]?.text).toBe("Switched to gpt-5.5 · effort medium");
  });

  // #331: the agent can switch its own model through its `models` tool, and is
  // deliberately not stopped from doing so. The divider is the only surface an
  // operator reliably sees, so it has to name the actor.
  test("an agent-initiated switch names the agent", () => {
    const out = readLines("markers-model-by-agent", [
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      userMsg("one"),
      assistantMsg("two"),
      snapModel("cloud-ollama", "deepseek-v4-flash", undefined, "agent"),
      userMsg("three"),
    ]);
    expect(kinds(out)).toEqual([undefined, undefined, "model_change", undefined]);
    const divider = out[2] as {
      content?: Array<{ text?: string }>;
      __playerOne?: { initiatedBy?: string };
    };
    expect(divider.__playerOne?.initiatedBy).toBe("agent");
    expect(divider.content?.[0]?.text).toBe("Switched to deepseek-v4-flash · effort medium · by the agent");
  });

  test("a switch Auto chose says so", () => {
    const out = readLines("markers-model-by-auto", [
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      userMsg("one"),
      assistantMsg("two"),
      snapModel("openai", "gpt-5.5", undefined, "auto"),
      userMsg("three"),
    ]);
    const divider = out[2] as { content?: Array<{ text?: string }>; __playerOne?: { initiatedBy?: string } };
    expect(divider.__playerOne?.initiatedBy).toBe("auto");
    expect(divider.content?.[0]?.text).toBe("Switched to gpt-5.5 · effort medium · chosen by Auto");
  });

  test("an operator switch stays unattributed", () => {
    const out = readLines("markers-model-by-operator", [
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      userMsg("one"),
      assistantMsg("two"),
      snapModel("openai", "gpt-5.5"),
      userMsg("three"),
    ]);
    const divider = out[2] as {
      content?: Array<{ text?: string }>;
      __playerOne?: { initiatedBy?: string };
    };
    expect(divider.__playerOne?.initiatedBy).toBeUndefined();
    expect(divider.content?.[0]?.text).toBe("Switched to gpt-5.5 · effort medium");
  });

  test("a pi-native model_change record can never carry an actor", () => {
    // Only the runner's snapshot knows who asked; pi writes its own records.
    const out = readLines("markers-model-pi-native", [
      piModel("anthropic", "claude-opus-4-8"),
      userMsg("one"),
      assistantMsg("two"),
      piModel("openai", "gpt-5.5"),
      userMsg("three"),
    ]);
    const divider = out.find(
      (m) => (m as { __playerOne?: { kind?: string } }).__playerOne?.kind === "model_change",
    ) as {
      content?: Array<{ text?: string }>;
      __playerOne?: { initiatedBy?: string };
    };
    expect(divider.__playerOne?.initiatedBy).toBeUndefined();
    expect(divider.content?.[0]?.text).toBe("Switched to gpt-5.5");
  });

  test("effort-only change still renders its own divider", () => {
    const out = readLines("markers-effort-only", [
      snapThinking("low"),
      userMsg("one"),
      assistantMsg("two"),
      snapThinking("medium"),
      userMsg("three"),
    ]);
    expect(kinds(out)).toEqual([undefined, undefined, "thinking_level_change", undefined]);
    expect(seqs(out)).toEqual([2, 3, 4, 5]);
    expect((out[2] as { __playerOne?: { thinkingLevel?: string } }).__playerOne?.thinkingLevel).toBe("medium");
  });

  test("pi-native thinking-then-model order (no messages between) also folds into one divider", () => {
    const out = readLines("markers-reverse-order", [
      piModel("anthropic", "claude-opus-4-8"),
      piThinking("low"),
      userMsg("one"),
      assistantMsg("two"),
      piThinking("high"),
      piModel("xai", "grok-4.3"),
      userMsg("three"),
    ]);
    expect(kinds(out)).toEqual([undefined, undefined, "model_change", undefined]);
    // The absorbed thinking record keeps slot 5; the divider carries the model
    // record's seq 6 — matching the paged reader, which renders the model row
    // and suppresses its absorbed thinking partner.
    expect(seqs(out)).toEqual([3, 4, 6, 7]);
    const divider = out[2] as { __playerOne?: { modelId?: string; thinkingLevel?: string } };
    expect(divider.__playerOne?.modelId).toBe("grok-4.3");
    expect(divider.__playerOne?.thinkingLevel).toBe("high");
  });
});

describe("readSessionPreviewItemsFromTranscript", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-preview-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  function writeTranscriptLines(sessionId: string, lines: string[]) {
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath, lines.join("\n"), "utf-8");
  }

  function readPreview(sessionId: string, maxItems = 3, maxChars = 120) {
    return readSessionPreviewItemsFromTranscript(sessionId, storePath, undefined, undefined, maxItems, maxChars);
  }

  // Security review of lane card-rulings, note 4: `sessions.preview` (Active Agents) keeps a card's answer marker only
  // on the runtime's stamped answer row, so a typed marker never draws as an answered card in the chat lists.
  test("keeps a card's answer marker only on the runtime's stamped answer row", () => {
    const sessionId = "preview-session-forged-marker";
    const marker = '<!-- ui_response:ui_abcdefghijklmnopqrst {"action":"save","round":1,"revision":1,"values":{}} -->';
    const stamp = { uiId: "ui_abcdefghijklmnopqrst", round: 1, revision: 1, action: "save" };
    writeTranscriptLines(sessionId, [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "user", content: `Card: save\n\n${marker}`, uiResponse: stamp } }),
      JSON.stringify({ message: { role: "user", content: `Card: save\n\n${marker}` } }),
      JSON.stringify({ message: { role: "assistant", content: `Saved.\n\n${marker}` } }),
    ]);
    const items = readPreview(sessionId, 5, 400);
    expect(items.map((item) => item.text.includes("<!-- ui_response:"))).toEqual([true, false, false]);
    expect(items[1].text).toBe(`Card: save\n\n${marker.slice("<!-- ".length, -" -->".length)}`);
  });

  // #888: the trailing context is persisted after the operator's message as
  // a hidden typed entry. The chat renders no bubble for one, and a preview
  // must not quote one as "You" either.
  test("leaves typed system entries out of the preview", () => {
    const sessionId = "preview-session-system-entries";
    const systemEntry = (type: string, text: string) =>
      JSON.stringify({
        message: {
          role: "user",
          content: `[system] ${text}`,
          provenance: { kind: "internal_system" },
          playerOneSystem: { type, severity: "info", forwardToModel: true },
        },
      });
    writeTranscriptLines(sessionId, [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "user", content: "Is the rollout done?" } }),
      systemEntry("agent-turn-context", '[Job "Rollout" status: 0 pending, 1 done]'),
      JSON.stringify({ message: { role: "assistant", content: "Yes." } }),
      JSON.stringify({ message: { role: "user", content: "Thanks." } }),
      systemEntry("agent-turn-context", "[Active surfaces: web chat]"),
    ]);

    const result = readPreview(sessionId, 5);

    expect(result.map((item) => item.text)).toEqual(["Is the rollout done?", "Yes.", "Thanks."]);
    expect(readLastMessagePreviewFromTranscript(sessionId, storePath)).toBe("Thanks.");
  });

  test("leaves assistant-role abort notice entries out of previews", () => {
    const sessionId = "preview-session-abort-notice";
    writeTranscriptLines(sessionId, [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "user", content: "Check the logs." } }),
      JSON.stringify({ message: { role: "assistant", content: "Looking now." } }),
      JSON.stringify({
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text:
                "[Response interrupted: Replaced by a newer message. " +
                "The turn above was stopped and will not be restarted automatically.]",
            },
          ],
          playerOneSystem: {
            type: "abort",
            severity: "info",
            forwardToModel: true,
            data: { reason: "superseded", interruptedAt: 1700000000000 },
          },
        },
      }),
    ]);

    const result = readPreview(sessionId, 5, 80);

    expect(result.map((item) => item.text)).toEqual(["Check the logs.", "Looking now."]);
    expect(readLastMessagePreviewFromTranscript(sessionId, storePath)).toBe("Looking now.");
  });

  test("strips delayed queued message banners only when inter-session provenance is recorded, before truncating", () => {
    const banner =
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (2 h 30 min ago); crossed gateway restart. Verify it is still current before acting.]";
    const body = "Please send the updated quarterly invoice to the accounting team before Friday afternoon.";
    const manifest =
      '<chat-attachments>[{"workspaceId":"ws-1","path":"uploads/invoice.pdf","fileName":"invoice.pdf","mimeType":"application/pdf","size":2048}]</chat-attachments>';

    const interSessionId = "preview-delayed-inter-session";
    writeTranscriptLines(interSessionId, [
      JSON.stringify({ type: "session", version: 1, id: interSessionId }),
      JSON.stringify({
        message: {
          role: "user",
          content: `${banner}\n\n${body}`,
          provenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:planner:main",
            sourceChannel: "webchat",
            sourceTool: "teammate",
          },
        },
      }),
    ]);

    // Truncated to 60 chars: must slice the message body, not the 135-char banner.
    const interItems = readPreview(interSessionId, 3, 60);
    expect(interItems).toEqual([{ role: "user", text: `${body.slice(0, 57)}...` }]);
    expect(readLastMessagePreviewFromTranscript(interSessionId, storePath)).toBe(body);

    // Incoming teamChat provenance without explicit inter_session provenance is stripped too.
    const teamChatId = "preview-delayed-incoming-team-chat";
    writeTranscriptLines(teamChatId, [
      JSON.stringify({ type: "session", version: 1, id: teamChatId }),
      JSON.stringify({
        message: {
          role: "user",
          content: `${banner}\n\n${manifest}`,
          teamChat: { direction: "incoming", fromAgentId: "planner", toAgentId: "main" },
        },
      }),
    ]);
    expect(readLastMessagePreviewFromTranscript(teamChatId, storePath)).toBe("Attached file");

    // A person typing or pasting the exact banner in an ordinary user row keeps their text verbatim.
    const pastedId = "preview-pasted-delayed-banner";
    writeTranscriptLines(pastedId, [
      JSON.stringify({ type: "session", version: 1, id: pastedId }),
      JSON.stringify({
        message: {
          role: "user",
          content: `${banner}\n\n${body}`,
        },
      }),
    ]);
    const pastedItems = readPreview(pastedId, 3, 400);
    expect(pastedItems).toEqual([{ role: "user", text: `${banner}\n\n${body}` }]);
    expect(readLastMessagePreviewFromTranscript(pastedId, storePath)).toBe(`${banner}\n\n${body}`);
  });

  test("strips long-recording agent instructions from titles and previews while keeping pasted text intact", () => {
    const voiceRef = {
      workspaceId: "ws-main",
      path: "voice/long-note.webm",
      fileName: "long-note.webm",
      mimeType: "audio/webm",
      size: 64_000,
      origin: "voice-recorder" as const,
    };
    const transcriptPath = "attachments/transcripts/audio-transcript-preview-1.txt";
    const withWords = buildLargeTranscriptReferenceMessage({
      userMessage: appendAttachmentManifestToText("Draft the client summary.", [voiceRef]),
      relativePath: transcriptPath,
      transcriptBytes: 14_200,
    });
    const wordless = buildLargeTranscriptReferenceMessage({
      userMessage: appendAttachmentManifestToText("", [voiceRef]),
      relativePath: transcriptPath,
      transcriptBytes: 14_200,
    });
    const pasted = buildLargeTranscriptReferenceMessage({
      userMessage: "Quoted line:",
      relativePath: transcriptPath,
      transcriptBytes: 14_200,
    });

    const wordsSession = "preview-long-recording-words";
    writeTranscriptLines(wordsSession, [
      JSON.stringify({ type: "session", version: 1, id: wordsSession }),
      JSON.stringify({ message: { role: "user", content: withWords } }),
    ]);
    expect(readFirstUserMessageFromTranscript(wordsSession, storePath)).toBe("Draft the client summary.");
    expect(readLastMessagePreviewFromTranscript(wordsSession, storePath)).toBe("Draft the client summary.");
    const wordsPreview = readPreview(wordsSession, 3, 400);
    expect(wordsPreview[0]?.text).not.toContain("The attached audio transcript is saved at");
    expect(wordsPreview[0]?.text).not.toContain("summarise_file");

    const wordlessSession = "preview-long-recording-wordless";
    writeTranscriptLines(wordlessSession, [
      JSON.stringify({ type: "session", version: 1, id: wordlessSession }),
      JSON.stringify({ message: { role: "user", content: wordless } }),
    ]);
    expect(readFirstUserMessageFromTranscript(wordlessSession, storePath)).toBe("Attached file");
    expect(readLastMessagePreviewFromTranscript(wordlessSession, storePath)).toBe("Attached file");
    expect(readPreview(wordlessSession, 3, 400)).toEqual([{ role: "user", text: "Attached file" }]);

    const pastedSession = "preview-long-recording-pasted";
    writeTranscriptLines(pastedSession, [
      JSON.stringify({ type: "session", version: 1, id: pastedSession }),
      JSON.stringify({ message: { role: "user", content: pasted } }),
    ]);
    expect(readLastMessagePreviewFromTranscript(pastedSession, storePath)).toBe(pasted);
    expect(readPreview(pastedSession, 3, 400)).toEqual([{ role: "user", text: pasted }]);
  });

  test("shows Attached file for file-only messages and strips attachment manifests before truncating previews", () => {
    const reportRef = {
      workspaceId: "ws-main",
      path: "uploads/quarterly-report.pdf",
      fileName: "quarterly-report.pdf",
      mimeType: "application/pdf",
      size: 8192,
    };
    const chartRef = {
      workspaceId: "ws-main",
      path: "media/generated/chart.png",
      fileName: "chart.png",
      mimeType: "image/png",
      size: 16_384,
    };
    const fileOnlySession = "preview-file-only-and-words";
    writeTranscriptLines(fileOnlySession, [
      JSON.stringify({ type: "session", version: 1, id: fileOnlySession }),
      JSON.stringify({ message: { role: "user", content: appendAttachmentManifestToText("", [reportRef]) } }),
      JSON.stringify({
        message: { role: "user", content: appendAttachmentManifestToText("Please review the summary.", [reportRef]) },
      }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "text", text: appendAttachmentManifestToText("", [chartRef]) }],
        },
      }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "text", text: appendAttachmentManifestToText("Here is the chart.", [chartRef]) }],
        },
      }),
    ]);

    expect(readPreview(fileOnlySession, 10, 60)).toEqual([
      { role: "user", text: "Attached file" },
      { role: "user", text: "Please review the summary." },
      { role: "assistant", text: "Attached file" },
      { role: "assistant", text: "Here is the chart." },
    ]);

    const literalProseSession = "preview-literal-manifest-tag";
    const literalUser = "Why did <chat-attachments> appear in the preview?";
    const literalAssistant = "The <chat-attachments>example</chat-attachments> tag is only metadata.";
    writeTranscriptLines(literalProseSession, [
      JSON.stringify({ type: "session", version: 1, id: literalProseSession }),
      JSON.stringify({ message: { role: "user", content: literalUser } }),
      JSON.stringify({ message: { role: "assistant", content: literalAssistant } }),
    ]);
    expect(readPreview(literalProseSession, 5, 200)).toEqual([
      { role: "user", text: literalUser },
      { role: "assistant", text: literalAssistant },
    ]);
  });

  test("drops tool calls and keeps only the conversation", () => {
    const sessionId = "preview-session";
    const lines = createToolSummaryPreviewTranscriptLines(sessionId);
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId);

    // The tool-call turn is dropped; what remains is the readable exchange.
    expect(result.map((item) => item.role)).toEqual(["user", "assistant", "assistant"]);
    expect(result.map((item) => item.text)).toEqual(["Hello", "Hi", "Forecast ready"]);
    expect(result.some((item) => item.role === "tool")).toBe(false);
    expect(result.some((item) => item.text.includes("call weather"))).toBe(false);
  });

  test("drops tool calls from tool_use/tool_call blocks and the toolName field", () => {
    const sessionId = "preview-session-tools";
    const lines = [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({ message: { role: "assistant", content: "Hi" } }),
      JSON.stringify({
        message: {
          role: "assistant",
          toolName: "camera",
          content: [
            { type: "tool_use", name: "read" },
            { type: "tool_call", name: "write" },
          ],
        },
      }),
      JSON.stringify({ message: { role: "assistant", content: "Done" } }),
    ];
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId);

    expect(result.map((item) => item.role)).toEqual(["assistant", "assistant"]);
    expect(result.map((item) => item.text)).toEqual(["Hi", "Done"]);
    // No tool-call text ("call ...", tool names) leaks into the preview.
    expect(result.some((item) => /call|camera|read|write/.test(item.text))).toBe(false);
  });

  test("strips inline reasoning tags from assistant text", () => {
    const sessionId = "preview-reasoning-inline";
    const lines = [
      JSON.stringify({ message: { role: "user", content: "What is 2+2?" } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: "<think>let me add them: 2 and 2</think>The answer is 4.",
        },
      }),
    ];
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId);

    expect(result.map((item) => item.role)).toEqual(["user", "assistant"]);
    expect(result[1]?.text).toBe("The answer is 4.");
    expect(result[1]?.text).not.toContain("let me add");
  });

  test("drops reasoning-only and tool_result messages", () => {
    const sessionId = "preview-reasoning-blocks";
    const lines = [
      JSON.stringify({ message: { role: "user", content: "Run it" } }),
      JSON.stringify({
        message: { role: "assistant", content: [{ type: "thinking", thinking: "deliberating" }] },
      }),
      JSON.stringify({
        message: { role: "tool", content: [{ type: "tool_result", output: "exit 0" }] },
      }),
      JSON.stringify({ message: { role: "assistant", content: "All done." } }),
    ];
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId);

    expect(result.map((item) => item.role)).toEqual(["user", "assistant"]);
    expect(result.map((item) => item.text)).toEqual(["Run it", "All done."]);
    expect(result.some((item) => item.text.includes("thinking") || item.text.includes("tool_result"))).toBe(false);
  });

  test("drops toolResult turns and thinking/toolCall blocks in the real transcript shape", () => {
    // Mirrors how mai actually stores turns: tool output rides in a `toolResult`
    // role on a plain text block; assistant turns mix thinking + text + toolCall.
    const sessionId = "preview-real-shape";
    const lines = [
      JSON.stringify({
        message: { role: "user", content: [{ type: "text", text: "check the web" }] },
      }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private chain of thought", thinkingSignature: "sig" },
            { type: "text", text: "On it, let me look that up." },
            { type: "toolCall", id: "t1", name: "web_fetch", arguments: { url: "x" } },
          ],
        },
      }),
      JSON.stringify({
        message: {
          role: "toolResult",
          content: [
            {
              type: "text",
              text: '{ "url": "https://example.com", "body": "secret tool output" }',
            },
          ],
        },
      }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "more reasoning" },
            { type: "text", text: "Here is the answer." },
          ],
        },
      }),
    ];
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId);

    expect(result.map((item) => item.role)).toEqual(["user", "assistant", "assistant"]);
    expect(result.map((item) => item.text)).toEqual([
      "check the web",
      "On it, let me look that up.",
      "Here is the answer.",
    ]);
    // No tool output, reasoning, or tool-call plumbing leaks through.
    const joined = result.map((item) => item.text).join(" | ");
    expect(joined).not.toContain("secret tool output");
    expect(joined).not.toContain("chain of thought");
    expect(joined).not.toContain("web_fetch");
    expect(result.some((item) => item.role === "tool" || item.role === "other")).toBe(false);
  });

  test("keeps a genuine media-only turn", () => {
    const sessionId = "preview-media-only";
    const lines = [
      JSON.stringify({
        message: { role: "user", content: [{ type: "image", source: { type: "url", url: "x" } }] },
      }),
    ];
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId, 1, 120);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ role: "user", text: "[image]" });
  });

  test("truncates preview text to max chars", () => {
    const sessionId = "preview-truncate";
    const longText = "a".repeat(60);
    const lines = [JSON.stringify({ message: { role: "assistant", content: longText } })];
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId, 1, 24);

    expect(result).toHaveLength(1);
    expect(result[0]?.text.length).toBe(24);
    expect(result[0]?.text.endsWith("...")).toBe(true);
  });

  test("strips inline directives from preview items", () => {
    const sessionId = "preview-strip-inline-directives";
    const lines = [
      JSON.stringify({
        message: {
          role: "assistant",
          content: "A [[reply_to:abc-123]] B [[audio_as_voice]]",
        },
      }),
    ];
    writeTranscriptLines(sessionId, lines);
    const result = readPreview(sessionId, 1, 120);

    expect(result).toHaveLength(1);
    expect(result[0]?.text).toBe("A  B");
  });
});

describe("readLatestSessionUsageFromTranscript", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-session-usage-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  test("returns the latest assistant usage snapshot and skips delivery mirrors", () => {
    const sessionId = "usage-session";
    writeTranscript(tmpDir, sessionId, [
      { type: "session", version: 1, id: sessionId },
      {
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-5.4",
          usage: {
            input: 1200,
            output: 300,
            cacheRead: 50,
            cost: { total: 0.0042 },
          },
        },
      },
      {
        message: {
          role: "assistant",
          provider: "player-one",
          model: "delivery-mirror",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
    ]);

    expect(readLatestSessionUsageFromTranscript(sessionId, storePath)).toEqual({
      modelProvider: "openai",
      model: "gpt-5.4",
      inputTokens: 1200,
      outputTokens: 300,
      cacheRead: 50,
      totalTokens: 1250,
      totalTokensFresh: true,
      costUsd: 0.0042,
    });
  });

  test("aggregates assistant usage across the full transcript and keeps the latest context snapshot", () => {
    const sessionId = "usage-aggregate";
    writeTranscript(tmpDir, sessionId, [
      { type: "session", version: 1, id: sessionId },
      {
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          usage: {
            input: 1_800,
            output: 400,
            cacheRead: 600,
            cost: { total: 0.0055 },
          },
        },
      },
      {
        message: {
          role: "assistant",
          usage: {
            input: 2_400,
            output: 250,
            cacheRead: 900,
            cost: { total: 0.006 },
          },
        },
      },
    ]);

    const snapshot = readLatestSessionUsageFromTranscript(sessionId, storePath);
    expect(snapshot).toMatchObject({
      modelProvider: "anthropic",
      model: "claude-sonnet-4-6",
      inputTokens: 4200,
      outputTokens: 650,
      cacheRead: 1500,
      totalTokens: 3300,
      totalTokensFresh: true,
    });
    expect(snapshot?.costUsd).toBeCloseTo(0.0115, 8);
  });

  test("reads earlier assistant usage beyond one bounded read, once it has been summed off the loop", async () => {
    const sessionId = "usage-full-transcript";
    const filler = "x".repeat(20_000);
    writeTranscript(tmpDir, sessionId, [
      { type: "session", version: 1, id: sessionId },
      {
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-5.4",
          usage: {
            input: 1_000,
            output: 200,
            cacheRead: 100,
            cost: { total: 0.0042 },
          },
        },
      },
      ...Array.from({ length: 80 }, () => ({ message: { role: "user", content: filler } })),
      {
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-5.4",
          usage: {
            input: 500,
            output: 150,
            cacheRead: 50,
            cost: { total: 0.0021 },
          },
        },
      },
    ]);

    // The last model and total are known at once; the sums only when all of it was read.
    expect(readLatestSessionUsageFromTranscript(sessionId, storePath, undefined, undefined, { scan: true })).toEqual({
      modelProvider: "openai",
      model: "gpt-5.4",
      totalTokens: 550,
      totalTokensFresh: true,
    });
    await transcriptUsageScansSettledForTests();
    const snapshot = readLatestSessionUsageFromTranscript(sessionId, storePath);
    expect(snapshot).toMatchObject({
      modelProvider: "openai",
      model: "gpt-5.4",
      inputTokens: 1500,
      outputTokens: 350,
      cacheRead: 150,
      totalTokens: 550,
      totalTokensFresh: true,
    });
    expect(snapshot?.costUsd).toBeCloseTo(0.0063, 8);
  });

  test("returns null when the transcript has no assistant usage snapshot", () => {
    const sessionId = "usage-empty";
    writeTranscript(tmpDir, sessionId, [
      { type: "session", version: 1, id: sessionId },
      { message: { role: "user", content: "hello" } },
      { message: { role: "assistant", content: "hi" } },
    ]);

    expect(readLatestSessionUsageFromTranscript(sessionId, storePath)).toBeNull();
  });

  test("ignores acp-runtime and gateway-injected placeholder models and keeps the latest real turn model", () => {
    const sessionId = "usage-placeholders";
    writeTranscript(tmpDir, sessionId, [
      { type: "session", version: 1, id: sessionId },
      { message: { role: "assistant", provider: "antigravity", model: "claude-opus-5-5" } },
      { message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon" } },
      { message: { role: "assistant", provider: "player-one", model: "acp-runtime" } },
      { message: { role: "assistant", provider: "player-one", model: "gateway-injected" } },
    ]);

    expect(readLatestSessionUsageFromTranscript(sessionId, storePath)).toEqual({
      modelProvider: "antigravity",
      model: "gemini-4-neon",
    });

    const placeholderOnlyId = "usage-placeholder-only";
    writeTranscript(tmpDir, placeholderOnlyId, [
      { type: "session", version: 1, id: placeholderOnlyId },
      { message: { role: "assistant", provider: "player-one", model: "acp-runtime" } },
    ]);
    expect(readLatestSessionUsageFromTranscript(placeholderOnlyId, storePath)).toBeNull();
  });
});

describe("resolveSessionTranscriptCandidates", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("fallback candidate uses PLAYER_ONE_HOME instead of os.homedir()", () => {
    vi.stubEnv("PLAYER_ONE_HOME", "/srv/player-one-home");
    vi.stubEnv("HOME", "/home/other");

    const candidates = resolveSessionTranscriptCandidates("sess-1", undefined);
    const fallback = candidates[candidates.length - 1];
    expect(fallback).toBe(path.join(path.resolve("/srv/player-one-home"), ".1p", "sessions", "sess-1.jsonl"));
  });
});

describe("resolveSessionTranscriptCandidates safety", () => {
  test("keeps cross-agent absolute sessionFile for standard and custom store roots", () => {
    const cases = [
      {
        storePath: "/tmp/player-one/agents/main/sessions/sessions.json",
        sessionFile: "/tmp/player-one/agents/ops/sessions/sess-safe.jsonl",
      },
      {
        storePath: "/srv/custom/agents/main/sessions/sessions.json",
        sessionFile: "/srv/custom/agents/ops/sessions/sess-safe.jsonl",
      },
    ] as const;

    for (const testCase of cases) {
      const candidates = resolveSessionTranscriptCandidates("sess-safe", testCase.storePath, testCase.sessionFile);
      expect(candidates.map((value) => path.resolve(value))).toContain(path.resolve(testCase.sessionFile));
    }
  });

  test("drops unsafe session IDs instead of producing traversal paths", () => {
    const candidates = resolveSessionTranscriptCandidates(
      "../etc/passwd",
      "/tmp/player-one/agents/main/sessions/sessions.json",
    );

    expect(candidates).toEqual([]);
  });

  test("drops unsafe sessionFile candidates and keeps safe fallbacks", () => {
    const storePath = "/tmp/player-one/agents/main/sessions/sessions.json";
    const candidates = resolveSessionTranscriptCandidates("sess-safe", storePath, "../../etc/passwd");
    const normalizedCandidates = candidates.map((value) => path.resolve(value));
    const expectedFallback = path.resolve(path.dirname(storePath), "sess-safe.jsonl");

    expect(candidates.some((value) => value.includes("etc/passwd"))).toBe(false);
    expect(normalizedCandidates).toContain(expectedFallback);
  });

  test("prefers the current sessionId transcript before a stale sessionFile candidate", () => {
    const storePath = "/tmp/player-one/agents/main/sessions/sessions.json";
    const candidates = resolveSessionTranscriptCandidates(
      "11111111-1111-4111-8111-111111111111",
      storePath,
      "/tmp/player-one/agents/main/sessions/22222222-2222-4222-8222-222222222222.jsonl",
    );

    expect(candidates[0]).toBe(
      path.resolve("/tmp/player-one/agents/main/sessions/11111111-1111-4111-8111-111111111111.jsonl"),
    );
    expect(candidates).toContain(
      path.resolve("/tmp/player-one/agents/main/sessions/22222222-2222-4222-8222-222222222222.jsonl"),
    );
  });

  test("keeps explicit custom sessionFile ahead of synthesized fallback", () => {
    const storePath = "/tmp/player-one/agents/main/sessions/sessions.json";
    const sessionFile = "/tmp/player-one/agents/main/sessions/custom-transcript.jsonl";
    const candidates = resolveSessionTranscriptCandidates(
      "11111111-1111-4111-8111-111111111111",
      storePath,
      sessionFile,
    );

    expect(candidates[0]).toBe(path.resolve(sessionFile));
  });

  test("keeps custom topic-like transcript paths ahead of synthesized fallback", () => {
    const storePath = "/tmp/player-one/agents/main/sessions/sessions.json";
    const sessionFile = "/tmp/player-one/agents/main/sessions/custom-topic-notes.jsonl";
    const candidates = resolveSessionTranscriptCandidates(
      "11111111-1111-4111-8111-111111111111",
      storePath,
      sessionFile,
    );

    expect(candidates[0]).toBe(path.resolve(sessionFile));
  });

  test("keeps forked transcript paths ahead of synthesized fallback", () => {
    const storePath = "/tmp/player-one/agents/main/sessions/sessions.json";
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const sessionFile =
      "/tmp/player-one/agents/main/sessions/2026-03-23T16-30-00-000Z_11111111-1111-4111-8111-111111111111.jsonl";
    const candidates = resolveSessionTranscriptCandidates(sessionId, storePath, sessionFile);

    expect(candidates[0]).toBe(path.resolve(sessionFile));
  });

  test("keeps timestamped custom transcript paths ahead of synthesized fallback", () => {
    const storePath = "/tmp/player-one/agents/main/sessions/sessions.json";
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const sessionFile = "/tmp/player-one/agents/main/sessions/2026-03-23T16-30-00-000Z_notes.jsonl";
    const candidates = resolveSessionTranscriptCandidates(sessionId, storePath, sessionFile);

    expect(candidates[0]).toBe(path.resolve(sessionFile));
  });

  test("still treats generated topic transcripts from another session as stale", () => {
    const storePath = "/tmp/player-one/agents/main/sessions/sessions.json";
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const staleSessionFile =
      "/tmp/player-one/agents/main/sessions/22222222-2222-4222-8222-222222222222-topic-thread.jsonl";
    const candidates = resolveSessionTranscriptCandidates(sessionId, storePath, staleSessionFile);

    expect(candidates[0]).toBe(
      path.resolve("/tmp/player-one/agents/main/sessions/11111111-1111-4111-8111-111111111111.jsonl"),
    );
    expect(candidates).toContain(path.resolve(staleSessionFile));
  });
});

describe("archiveSessionTranscripts", () => {
  let tmpDir: string;
  let storePath: string;

  registerTempSessionStore("player-one-archive-test-", (nextTmpDir, nextStorePath) => {
    tmpDir = nextTmpDir;
    storePath = nextStorePath;
  });

  beforeAll(() => {
    vi.stubEnv("PLAYER_ONE_HOME", tmpDir);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  test("archives transcript from default and explicit sessionFile paths", () => {
    const cases = [
      {
        sessionId: "sess-archive-1",
        transcriptPath: path.join(tmpDir, "sess-archive-1.jsonl"),
        args: { sessionId: "sess-archive-1", storePath, reason: "reset" as const },
      },
      {
        sessionId: "sess-archive-2",
        transcriptPath: path.join(tmpDir, "custom-transcript.jsonl"),
        args: {
          sessionId: "sess-archive-2",
          storePath: undefined,
          sessionFile: path.join(tmpDir, "custom-transcript.jsonl"),
          reason: "reset" as const,
        },
      },
    ] as const;

    for (const testCase of cases) {
      fs.writeFileSync(testCase.transcriptPath, '{"type":"session"}\n', "utf-8");
      const archived = archiveSessionTranscripts(testCase.args);
      expect(archived).toHaveLength(1);
      expect(archived[0]).toContain(".reset.");
      expect(fs.existsSync(testCase.transcriptPath)).toBe(false);
      expect(fs.existsSync(archived[0])).toBe(true);
    }
  });

  test("returns empty array when no transcript files exist", () => {
    const archived = archiveSessionTranscripts({
      sessionId: "nonexistent-session",
      storePath,
      reason: "reset",
    });

    expect(archived).toEqual([]);
  });

  test("skips files that do not exist and archives only existing ones", () => {
    const sessionId = "sess-archive-3";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath, '{"type":"session"}\n', "utf-8");

    const archived = archiveSessionTranscripts({
      sessionId,
      storePath,
      sessionFile: "/nonexistent/path/file.jsonl",
      reason: "deleted",
    });

    expect(archived).toHaveLength(1);
    expect(archived[0]).toContain(".deleted.");
    expect(fs.existsSync(transcriptPath)).toBe(false);
  });

  test("purges live and archived transcript variants without touching similar files", () => {
    const sessionId = "sess-purge-1";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const deletedArchive = `${transcriptPath}.deleted.2026-07-18T120000.000Z`;
    const resetArchive = `${transcriptPath}.reset.2026-07-18T120100.000Z`;
    const similarPath = `${transcriptPath}.deleted-copy`;
    for (const filePath of [transcriptPath, deletedArchive, resetArchive, similarPath]) {
      fs.writeFileSync(filePath, '{"type":"session"}\n', "utf-8");
    }

    const purged = purgeSessionTranscripts({ sessionId, storePath });

    expect(new Set(purged)).toEqual(new Set([transcriptPath, deletedArchive, resetArchive]));
    expect(fs.existsSync(transcriptPath)).toBe(false);
    expect(fs.existsSync(deletedArchive)).toBe(false);
    expect(fs.existsSync(resetArchive)).toBe(false);
    expect(fs.existsSync(similarPath)).toBe(true);
  });

  // #167's hostile test: a link swapped in for a transcript (anything running as the gateway's user can make one in
  // the sessions folder). The delete for good unlinked, and the archive renamed, the file it pointed to, out of the
  // folder. Each now acts on the link itself.
  describe("with a link in a transcript's place", () => {
    let outside = "";
    beforeAll(() => {
      outside = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-transcript-link-outside-"));
    });
    afterAll(() => {
      fs.rmSync(outside, { recursive: true, force: true });
    });

    /** A file out of the sessions folder, named as the transcript would be, and a link to it in its place. */
    function linkedTranscript(sessionId: string, linkName = `${sessionId}.jsonl`) {
      const target = path.join(outside, `${sessionId}.jsonl`);
      fs.writeFileSync(target, "keep me", "utf-8");
      fs.writeFileSync(`${target}.deleted.2026-07-18T120000.000Z`, "keep me too", "utf-8");
      const link = path.join(tmpDir, linkName);
      fs.symlinkSync(target, link);
      return { target, link };
    }

    test("a delete for good removes the link and every variant in the folder, never the file it points to", () => {
      const sessionId = "sess-link-purge";
      const { target, link } = linkedTranscript(sessionId);
      const archivedLink = path.join(tmpDir, `${sessionId}.jsonl.reset.2026-07-18T120000.000Z`);
      fs.symlinkSync(target, archivedLink);

      const purged = purgeSessionTranscripts({ sessionId, storePath });

      const inFolder = (file: string) => path.join(fs.realpathSync(tmpDir), path.basename(file));
      expect(new Set(purged)).toEqual(new Set([inFolder(link), inFolder(archivedLink)]));
      expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.lstatSync(archivedLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(target, "utf-8")).toBe("keep me");
      expect(fs.readFileSync(`${target}.deleted.2026-07-18T120000.000Z`, "utf-8")).toBe("keep me too");
    });

    test("an archive renames the link, never the file it points to", () => {
      const sessionId = "sess-link-archive";
      const { target, link } = linkedTranscript(sessionId);

      const archived = archiveSessionTranscripts({ sessionId, storePath, reason: "deleted" });

      expect(archived).toHaveLength(1);
      expect(path.dirname(archived[0])).toBe(fs.realpathSync(tmpDir));
      expect(fs.lstatSync(archived[0]).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(target, "utf-8")).toBe("keep me");
      expect(fs.readdirSync(outside).filter((name) => name.startsWith(sessionId))).toEqual([
        `${sessionId}.jsonl`,
        `${sessionId}.jsonl.deleted.2026-07-18T120000.000Z`,
      ]);
    });

    test("the light archive used by the session store renames the link too", () => {
      const sessionId = "sess-link-archive-light";
      const { target } = linkedTranscript(sessionId);

      const archived = archiveSessionTranscriptsLight({ sessionId, storePath, reason: "reset" });

      expect(archived).toHaveLength(1);
      expect(fs.lstatSync(archived[0]).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, "utf-8")).toBe("keep me");
      expect(fs.readdirSync(outside).filter((name) => name.startsWith(sessionId))).toEqual([
        `${sessionId}.jsonl`,
        `${sessionId}.jsonl.deleted.2026-07-18T120000.000Z`,
      ]);
    });
  });

  test("restores the newest deleted archive without replacing a live transcript", () => {
    const sessionId = "sess-restore-deleted";
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const older = `${transcriptPath}.deleted.2026-07-18T120000.000Z`;
    const newer = `${transcriptPath}.deleted.2026-07-18T130000.000Z`;
    fs.writeFileSync(older, "older", "utf-8");
    fs.writeFileSync(newer, "newer", "utf-8");

    expect(restoreDeletedSessionTranscript({ sessionId, storePath })).toBe(newer);
    expect(fs.readFileSync(transcriptPath, "utf-8")).toBe("newer");
    expect(fs.existsSync(older)).toBe(true);

    expect(restoreDeletedSessionTranscript({ sessionId, storePath })).toBeUndefined();
    expect(fs.readFileSync(transcriptPath, "utf-8")).toBe("newer");
  });
});
