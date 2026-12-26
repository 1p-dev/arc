import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  markInboxWritingSkillConfirmedForTests,
  resetInboxWritingGateForTests,
} from "../agents/tools/operator/inbox-writing-gate.js";
import { createQuestionsTool } from "../agents/tools/operator/questions.js";
import { resetOperatorConversationStateForTests } from "../channels/operator/conversation-state.js";
import type { InboxThreadPointer } from "../channels/operator/inbox-conversation-contract.js";
import {
  clearOperatorChannelAdapters,
  getOperatorInboxThread,
  replyToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge, isSameAgentSessionKey } from "../channels/operator/request-entries.js";
import { prepareWorkspaceAttachmentInput } from "../media-understanding/workspace-attachment-preprocessor.js";
import { clearNotificationChannelsForTests } from "../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { createInboxReplyBridge } from "./inbox-reply-bridge.js";
import { readChatHistoryPageAsync } from "./server-methods/chat-history-page.js";

/**
 * mai's gateway ran out of heap on 16 Dec 2026 reading an inbox thread pointer into a 215 MB transcript: every
 * pointer read decoded the whole file into one string. These tests count what the real bridge reads from disk for one
 * pointed turn of a transcript many times larger than a turn, so a whole-file read fails them however fast the box is.
 *
 * Warm index (the chat has been opened): the read is bounded in bytes. Cold index: the chat's own index builds in one
 * streaming pass, so the file is read once, but never as one string.
 */

// Restated rather than imported, so these tests also run, and fail, against a reader that has none of them.
const TOO_LONG_TEXT = "Thread too long to show here. Open the chat to read the rest of this turn.";
const CANDIDATE_ROWS = 50;

const SESSION_ID = "sid-big-chat";
const SESSION_KEY = "agent:alpha:subagent:child";
const T0 = Date.parse("2026-12-16T09:00:00.000Z");
const T_B = Date.parse("2026-12-16T11:00:00.000Z");
const T_C = Date.parse("2026-12-16T12:00:00.000Z");
const FILLER_BYTES = 16 * 1024 * 1024;
/** Ceiling for a warm read of one turn: its rows plus the candidate probes, nowhere near the file. */
const WARM_MAX_BYTES = 2 * 1024 * 1024;
/** Ceiling for any one read call on a cold read: the index streams in 256 KB chunks. */
const COLD_MAX_SINGLE_READ_BYTES = 1024 * 1024;

const mocks = vi.hoisted(() => ({ storePath: "" }));

vi.mock("./session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-utils.js")>();
  return {
    ...actual,
    loadSessionEntry: vi.fn((sessionKey: string) => ({
      cfg: {},
      entry: { sessionId: SESSION_ID, playerOneSessionVersion: 1 },
      canonicalKey: sessionKey,
      storePath: mocks.storePath,
    })),
  };
});

let dir = "";
let stateDir = "";
let transcriptSize = 0;
let bytesRead = 0;
let largestRead = 0;

function line(record: unknown): string {
  return `${JSON.stringify(record)}\n`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function userLine(id: string, clientMessageId: string, text: string, ms: number): string {
  return line({
    type: "message",
    id,
    timestamp: iso(ms),
    message: { role: "user", content: text, clientMessageId, timestamp: ms },
  });
}

function assistantLine(id: string, text: string, ms: number): string {
  return line({
    type: "message",
    id,
    timestamp: iso(ms),
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: ms },
  });
}

/**
 * Turn A at the head; ~16 MB of chat with a user turn every 50 rows; turn B, then a later turn; turn C last, whose
 * answer alone is bigger than a thread page.
 */
function writeBigTranscript(path: string): number {
  const parts: string[] = [
    line({ type: "session", version: 3, id: SESSION_ID, timestamp: iso(T0) }),
    userLine("u-a", "msg-op-a", "Turn A question", T0),
    assistantLine("a-a", "Answer A", T0 + 1),
  ];
  const fillerText = "x".repeat(4000);
  const fillerRows = Math.ceil(FILLER_BYTES / 4100);
  for (let i = 0; i < fillerRows; i += 1) {
    const ms = T0 + 1000 + i;
    parts.push(
      i % 50 === 0 ? userLine(`u-f${i}`, `msg-filler-${i}`, "Busy chat", ms) : assistantLine(`f${i}`, fillerText, ms),
    );
  }
  parts.push(
    userLine("u-b", "msg-op-b", "Turn B question", T_B),
    assistantLine("a-b", "Answer B", T_B + 1),
    userLine("u-later", "msg-later", "A later turn", T_B + 2),
    assistantLine("a-later", "Later answer", T_B + 3),
    userLine("u-c", "msg-op-c", "Turn C question", T_C),
  );
  for (let i = 0; i < 200; i += 1) {
    parts.push(assistantLine(`a-c${i}`, `Part ${i} ${fillerText}`, T_C + 1 + i));
  }
  const body = Buffer.from(parts.join(""));
  writeFileSync(path, body);
  return body.length;
}

function pointer(userMessageId: string, runId: string, at: number): InboxThreadPointer {
  return { sessionKey: SESSION_KEY, sessionId: SESSION_ID, runId, userMessageId, at: iso(at) };
}

function count(bytes: number): void {
  bytesRead += bytes;
  largestRead = Math.max(largestRead, bytes);
}

/**
 * Count every byte read from disk, through an async file handle (the old reader's `readFile`, the index's streaming
 * build) or `fs.readSync` (the index's row reads), and the largest single read.
 */
function countReads(): void {
  const realOpen = fs.promises.open.bind(fs.promises);
  vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
    const handle = await realOpen(...args);
    const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
    const readFile = handle.readFile.bind(handle) as (...a: unknown[]) => Promise<string | Buffer>;
    Object.assign(handle, {
      read: async (...a: unknown[]) => {
        const result = await read(...a);
        count(result.bytesRead);
        return result;
      },
      readFile: async (...a: unknown[]) => {
        const result = await readFile(...a);
        count(typeof result === "string" ? Buffer.byteLength(result) : result.length);
        return result;
      },
    });
    return handle;
  });
  const realReadSync = fs.readSync;
  vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
    const n = (realReadSync as (...a: unknown[]) => number)(...args);
    count(n);
    return n;
  }) as typeof fs.readSync);
  const realReadFileSync = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    const result = (realReadFileSync as (...a: unknown[]) => string | Buffer)(...args);
    count(typeof result === "string" ? Buffer.byteLength(result) : result.length);
    return result;
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
}

function resetCounts(): void {
  bytesRead = 0;
  largestRead = 0;
}

/** Open the chat the way the UI does, which builds its index. */
async function openChat(): Promise<void> {
  const page = await readChatHistoryPageAsync({ sessionKey: SESSION_KEY, limit: 1 });
  expect(page.ok).toBe(true);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "player-one-inbox-bounded-"));
  mocks.storePath = join(dir, "sessions.json");
  transcriptSize = writeBigTranscript(join(dir, `${SESSION_ID}.jsonl`));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "player-one-inbox-bounded-state-"));
  setOrchestrationDbPathForTests(join(stateDir, "orchestration.db"));
  setPlayerOneDbPathForTests(join(stateDir, "player-one.db"));
  getOrchestrationDb();
  resetCounts();
  countReads();
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(stateDir, { recursive: true, force: true });
});

function makeBridge() {
  return createInboxReplyBridge({ deliverSessionInput: vi.fn(), warn: vi.fn() });
}

describe("an inbox reply with a picture larger than one history row may be", () => {
  it("is read back with its answer, by the picture's name", async () => {
    const workspace = join(stateDir, "alpha-workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "shot.png"), Buffer.alloc(200_000, 1));
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, agentId, kind)
         VALUES ('ws-alpha', 'ws-alpha', 'ws-alpha', NULL, ?, 0, ?, ?, 'alpha', 'agent')`,
      )
      .run(workspace, iso(T0), iso(T0));
    const picture = {
      workspaceId: "ws-alpha",
      path: "shot.png",
      fileName: "shot.png",
      mimeType: "image/png",
      size: 200_000,
    };
    const queued: DeliverSessionInputParams[] = [];
    const bridge = createInboxReplyBridge({
      deliverSessionInput: (params) => {
        queued.push(params);
        return { status: "queued", deliveryId: "d-picture" } as never;
      },
      warn: vi.fn(),
    });
    await bridge.deliverReplyTurn!({
      sessionKey: SESSION_KEY,
      idempotencyKey: "msg-op-picture",
      steerMode: "defer",
      operatorText: "",
      entryContextText: "[Inbox Entry req-1]",
      attachments: [picture],
      data: { requestId: "req-1", event: "reply", via: "in-app" } as never,
    });
    const input = queued[0].input as { text: string; attachments?: (typeof picture)[] };

    // The row the turn stores: what the queue prepares goes into it as bytes.
    const prepared = await prepareWorkspaceAttachmentInput({
      deliveryId: "d-picture",
      sessionKey: SESSION_KEY,
      message: input.text,
      attachments: input.attachments ?? [],
      cfg: { agents: { list: [{ id: "alpha", workspace }] } },
    });
    const bytes = prepared.attachments.map(({ content, mimeType }) => ({ type: "image", data: content, mimeType }));
    const content = [{ type: "text", text: prepared.message }, ...bytes];
    writeFileSync(
      join(dir, "sid-picture.jsonl"),
      line({ type: "session", version: 3, id: "sid-picture", timestamp: iso(T0) }) +
        line({
          type: "message",
          id: "u-picture",
          timestamp: iso(T0),
          message: { role: "user", content, clientMessageId: "msg-op-picture", timestamp: T0 },
        }) +
        assistantLine("a-picture", "I see it.", T0 + 1),
    );

    const messages = await bridge.readThreadTurn!({
      ...pointer("msg-op-picture", "run-picture", T0),
      sessionId: "sid-picture",
    });
    const { size: _size, ...named } = picture;
    expect(messages).toMatchObject([
      { role: "operator", parts: [{ type: "image", ...named }] },
      { role: "agent", parts: [{ type: "text", text: "I see it." }] },
    ]);
  });
});

describe("inbox thread pointer reads on a large transcript", () => {
  it("reads one pointed turn from a warm index without reading the transcript", async () => {
    await openChat();
    resetCounts();

    const messages = await makeBridge().readThreadTurn!(pointer("msg-op-b", "run-b", T_B));

    expect(messages).toMatchObject([
      { role: "operator", id: "msg-op-b", runId: "run-b", parts: [{ type: "text", text: "Turn B question" }] },
      { role: "agent", runId: "run-b", parts: [{ type: "text", text: "Answer B" }] },
    ]);
    expect(transcriptSize).toBeGreaterThan(FILLER_BYTES);
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThan(WARM_MAX_BYTES);
  });

  it("finds a turn at the head of the transcript from a warm index without reading the transcript", async () => {
    await openChat();
    resetCounts();

    const messages = await makeBridge().readThreadTurn!(pointer("msg-op-a", "run-a", T0));

    expect(messages).toMatchObject([
      { role: "operator", parts: [{ type: "text", text: "Turn A question" }] },
      { role: "agent", parts: [{ type: "text", text: "Answer A" }] },
    ]);
    expect(bytesRead).toBeLessThan(WARM_MAX_BYTES);
  });

  it("on a cold index streams the transcript once in small reads, never as one string", async () => {
    const messages = await makeBridge().readThreadTurn!(pointer("msg-op-b", "run-b", T_B));

    expect(messages).toMatchObject([
      { role: "operator", parts: [{ type: "text", text: "Turn B question" }] },
      { role: "agent", parts: [{ type: "text", text: "Answer B" }] },
    ]);
    expect(largestRead).toBeGreaterThan(0);
    expect(largestRead).toBeLessThanOrEqual(COLD_MAX_SINGLE_READ_BYTES);
    // One build pass plus the turn's rows: the file is not read again per pointer.
    expect(bytesRead).toBeLessThan(transcriptSize + WARM_MAX_BYTES);
  });

  it("notes a turn too long for one page instead of reading on", async () => {
    await openChat();
    resetCounts();

    const messages = await makeBridge().readThreadTurn!(pointer("msg-op-c", "run-c", T_C));

    expect(messages[0]).toMatchObject({ role: "operator", parts: [{ type: "text", text: "Turn C question" }] });
    const agent = messages[1];
    expect(agent?.role).toBe("agent");
    expect(agent?.parts.at(-1)).toEqual({ type: "text", text: TOO_LONG_TEXT });
    expect(agent?.parts.length).toBeLessThan(201);
    expect(bytesRead).toBeLessThan(WARM_MAX_BYTES);
  });

  it("notes a pointer the candidate window cannot reach rather than walking the chat", async () => {
    await openChat();
    resetCounts();

    // Stamped at the head, so the window holds the first user turns only; this id is nowhere in them.
    const messages = await makeBridge().readThreadTurn!(pointer("msg-not-near", "run-x", T0));

    expect(messages).toEqual([
      { id: "run-x:agent", role: "agent", at: iso(T0), runId: "run-x", parts: [{ type: "text", text: TOO_LONG_TEXT }] },
    ]);
    expect(CANDIDATE_ROWS).toBeLessThan(Math.ceil(FILLER_BYTES / 4100 / 50));
    expect(bytesRead).toBeLessThan(WARM_MAX_BYTES);
  });

  it("shares one read between concurrent reads of the same pointer", async () => {
    await openChat();
    const bridge = makeBridge();
    resetCounts();
    await bridge.readThreadTurn!(pointer("msg-op-b", "run-b", T_B));
    const single = bytesRead;

    resetCounts();
    const [first, second] = await Promise.all([
      bridge.readThreadTurn!(pointer("msg-op-b", "run-b", T_B)),
      bridge.readThreadTurn!(pointer("msg-op-b", "run-b", T_B)),
    ]);

    expect(second).toEqual(first);
    expect(bytesRead).toBe(single);
    expect(single).toBeLessThan(WARM_MAX_BYTES);
  });
});

describe("operator inbox callers read pointed turns through the bounded bridge read", () => {
  let uninstallBridge: (() => void) | undefined;

  beforeEach(() => {
    resetOperatorConversationStateForTests();
    clearNotificationChannelsForTests();
    setOperatorConfigReader(() => ({
      channels: {},
      routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
    }));
    setOperatorOutboundSender(async () => ({ ok: true }));
    // The asking chat has loaded the inbox-writing skill, as `questions` requires before it writes an entry.
    resetInboxWritingGateForTests();
    markInboxWritingSkillConfirmedForTests(SESSION_KEY);
    const bridge = makeBridge();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async () => {},
      // Every reply lands on turn B, a recent turn near the end of the big transcript.
      deliverReplyTurn: async () => ({
        delivered: true,
        runId: "run-b",
        userMessageId: "msg-op-b",
        sessionId: SESSION_ID,
      }),
      resolveReplySession: async () => ({
        ok: true,
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        changed: false,
        createdFresh: false,
      }),
      inspectReplyTarget: ({ agentId }) => ({ agentId, agentName: agentId, live: true }),
      readThreadTurn: bridge.readThreadTurn,
      getBodyCard: () => null,
      recordCardResponse: () => true,
      canReplyToSession: (asking, target) => isSameAgentSessionKey(asking, target),
      chatTitle: () => "Alpha Chat",
    });
    // The reply mints its pointer now; the turn it points at was written at T_B. Only Date is faked: the reads
    // yield through real setImmediate.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T_B);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetInboxWritingGateForTests();
    uninstallBridge?.();
    uninstallBridge = undefined;
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    resetOperatorConversationStateForTests();
  });

  async function askAndReplyOnce(): Promise<string> {
    const tool = createQuestionsTool("alpha", SESSION_KEY, { agentId: "alpha", sessionKey: SESSION_KEY }, async () => ({
      ok: true,
    }));
    const res = await tool.execute("call-1", {
      action: "ask",
      question: "Approve the plan?",
      options: ["Yes", "No"],
      expiresInMinutes: 60,
    });
    const requestId = String((JSON.parse(res.content[0].text) as { requestId: unknown }).requestId);
    const first = await replyToOperatorRequest({ requestId, message: "First reply", via: "in-app" });
    expect(first.ok).toBe(true);
    return requestId;
  }

  it("a reply reads the entry's earlier pointed turns without reading the transcript", async () => {
    const requestId = await askAndReplyOnce();
    await openChat();
    resetCounts();

    const second = await replyToOperatorRequest({ requestId, message: "Second reply", via: "in-app" });

    expect(second.ok).toBe(true);
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThan(WARM_MAX_BYTES);
  });

  it("operator.inboxThread reads the pointed turn without reading the transcript", async () => {
    const requestId = await askAndReplyOnce();
    await openChat();
    resetCounts();

    const thread = await getOperatorInboxThread(requestId);

    expect(thread.ok).toBe(true);
    if (thread.ok) {
      expect(thread.thread.messages).toMatchObject([
        { role: "operator", parts: [{ type: "text", text: "Turn B question" }] },
        { role: "agent", parts: [{ type: "text", text: "Answer B" }] },
      ]);
    }
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThan(WARM_MAX_BYTES);
  });
});
