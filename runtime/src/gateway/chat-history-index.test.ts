import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { publishSessionTranscriptAppend } from "../sessions/transcript-mutations.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  dropIndex,
  findRecordedTranscriptTruncation,
  getIndexHeadersBySessionIds,
  getMessageOffsetIndexCacheStatsForTests,
  getSessionTranscriptStats,
  listIndexHeaders,
  NOTHING_BELOW_MAX_BYTES,
  NOTHING_BELOW_MAX_ROWS,
  readHistoryPage,
  readHistoryPageAsync,
  recordSessionTranscriptMutation,
} from "./chat-history-index.js";
import { CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES } from "./chat-history-policy.js";
import { getCompactionReport } from "./compaction-reports-store.js";
import { __setMaxChatHistoryMessagesBytesForTest } from "./server-constants.js";

// The byte-offset reader and mutation resolver share transcript-records.ts as
// the authority for positional `seq`: parsed messages, displayed mid-turn customs,
// compactions, and native/custom model or thinking markers each occupy one
// slot; blank, unparseable, hidden, and other metadata lines do not. These
// tests pin both the numbering and the gateway-shaped projections.

let tmpDir: string;
let transcriptPath: string;
let dbPath: string;
const SESSION = "test-session";
const MUTATION_EPOCH = "gateway-chat-history-index-unit-test";

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "offset-index-"));
  dbPath = nodePath.join(tmpDir, "test.db");
  setPlayerOneDbPathForTests(dbPath);
  transcriptPath = nodePath.join(tmpDir, "transcript.jsonl");
});

afterEach(() => {
  __setMaxChatHistoryMessagesBytesForTest();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

type Entry = Record<string, unknown>;

function msg(id: string, parentId: string | null, role: string, text: string): Entry {
  return {
    id,
    parentId,
    type: "message",
    message: { role, content: [{ type: "text", text }], timestamp: "2026-06-01T10:00:00.000Z" },
  };
}

function assistantWithUsage(
  id: string,
  parentId: string | null,
  text: string,
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
): Entry {
  const entry = msg(id, parentId, "assistant", text);
  (entry.message as Record<string, unknown>).usage = usage;
  return entry;
}

function sessionHeader(playerOneSessionVersion?: number): Entry {
  return {
    type: "session",
    version: 3,
    id: SESSION,
    timestamp: "2026-07-15T10:00:00.000Z",
    ...(playerOneSessionVersion !== undefined ? { playerOneSessionVersion } : {}),
  };
}

function largeMessages(count: number, textLength: number): Entry[] {
  return Array.from({ length: count }, (_, index) =>
    msg(
      `large-${index + 1}`,
      index === 0 ? null : `large-${index}`,
      index % 2 === 0 ? "user" : "assistant",
      `${String(index + 1).padStart(3, "0")}:${"x".repeat(textLength)}`,
    ),
  );
}

/** Write transcript lines, joined with the given newline (default LF). */
function writeTranscript(entries: (Entry | string)[], newline = "\n"): void {
  const lines = entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e)));
  nodeFs.writeFileSync(transcriptPath, lines.join(newline) + newline, "utf8");
}

function transcriptSnapshot(path = transcriptPath): {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  birthtimeNs: string;
  dev: string;
  ino: string;
} {
  const stat = nodeFs.statSync(path, { bigint: true });
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    birthtimeNs: stat.birthtimeNs.toString(),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
}

function appendWithCertificate(
  entry: Entry,
  generation: number,
  options?: { appendSha256?: string; epoch?: string },
): void {
  const from = transcriptSnapshot();
  const bytes = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
  nodeFs.appendFileSync(transcriptPath, bytes);
  const to = transcriptSnapshot();
  recordSessionTranscriptMutation({
    kind: "append",
    path: transcriptPath,
    epoch: options?.epoch ?? MUTATION_EPOCH,
    generation,
    from,
    to,
    byteStart: from.size,
    byteEnd: to.size,
    appendSha256: options?.appendSha256 ?? createHash("sha256").update(bytes).digest("hex"),
    entryId: textFromUnknown(entry.id ?? `entry-${generation}`),
    entryType: textFromUnknown(entry.type ?? "message"),
  });
}

function seqs(messages: unknown[]): number[] {
  return messages.map((m) => (m as { __playerOne?: { seq?: number } }).__playerOne?.seq ?? -1);
}
function roles(messages: unknown[]): string[] {
  return messages.map((m) => (m as { role?: string }).role ?? "?");
}

describe("gateway chat history index seq-equivalence with readSessionMessages", () => {
  it("returns transcript statistics from the memory-bounded locator index", async () => {
    writeTranscript([
      sessionHeader(),
      msg("e1", null, "user", "hello"),
      msg("e2", "e1", "assistant", "hi"),
      { type: "session_info", note: "not a history item" },
      {
        type: "compaction",
        id: "c1",
        timestamp: "2026-06-01T10:01:00.000Z",
        summary: "checkpoint",
      },
      msg("e3", "c1", "assistant", "after compaction"),
    ]);

    expect(
      await getSessionTranscriptStats({
        sessionId: SESSION,
        transcriptPath,
        sessionKey: "agent:main:aa:stats",
      }),
    ).toEqual({
      transcriptBytes: nodeFs.statSync(transcriptPath).size,
      itemCount: 4,
      messageCount: 3,
      compactionCount: 1,
    });
  });

  it("numbers items 1..N, skipping blank and non-item lines, counting compaction", () => {
    writeTranscript([
      msg("e1", null, "user", "hello"),
      msg("e2", "e1", "assistant", "hi"),
      "", // blank line -> skipped
      msg("e3", "e2", "toolResult", "tool output"),
      { type: "session_info", note: "not a message or compaction" }, // skipped, no seq
      {
        type: "compaction",
        id: "c1",
        timestamp: "2026-06-01T10:01:00.000Z",
        firstKeptEntryId: "e2",
      },
      msg("e4", "c1", "assistant", "after compaction"),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    expect(page.totalCount).toBe(5);
    expect(page.messages).toHaveLength(5);
    expect(seqs(page.messages)).toEqual([1, 2, 3, 4, 5]);
    expect(roles(page.messages)).toEqual(["user", "assistant", "toolResult", "system", "assistant"]);
    // The compaction item is the synthetic system divider at seq 4.
    const compaction = page.messages[3] as {
      role: string;
      __playerOne?: { kind?: string; id?: string };
    };
    expect(compaction.role).toBe("system");
    expect(compaction.__playerOne?.kind).toBe("compaction");
    expect(compaction.__playerOne?.id).toBe("c1");
    expect(page.hasMore).toBe(false);
    expect(page.oldestSeq).toBe(1);
  });

  it("captures a native compaction report via write-through during a full rebuild", () => {
    writeTranscript([
      msg("e1", null, "user", "hello"),
      msg("e2", "e1", "assistant", "hi"),
      {
        type: "compaction",
        id: "c-full",
        timestamp: "2026-06-01T10:01:00.000Z",
        summary: "Full-build report text.",
        details: {
          operationId: "op-full",
          coveredRange: {
            firstEntryId: "e1",
            lastEntryId: "e2",
            firstTurnNo: 1,
            lastTurnNo: 1,
            fromTs: 1_000,
            toTs: 2_000,
          },
        },
      },
      msg("e4", "c-full", "assistant", "after compaction"),
    ]);

    readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      sessionKey: "agent:main:write-through-full",
    });

    expect(getCompactionReport("agent:main:write-through-full", "op-full")).toMatchObject({
      operationId: "op-full",
      compactionEntryId: "c-full",
      report: "Full-build report text.",
      coveredRange: expect.objectContaining({ firstEntryId: "e1", lastEntryId: "e2" }),
    });
  });

  it("captures a native compaction report via write-through during an append-extend", () => {
    const sessionKey = "agent:main:write-through-append";
    writeTranscript([msg("e1", null, "user", "hello"), msg("e2", "e1", "assistant", "hi")]);
    readHistoryPage(SESSION, transcriptPath, { limit: 100, sessionKey });

    appendWithCertificate(
      {
        type: "compaction",
        id: "c-append",
        timestamp: "2026-06-01T10:02:00.000Z",
        summary: "Append-extend report text.",
        details: {
          operationId: "op-append",
          coveredRange: { firstEntryId: "e1", lastEntryId: "e2", fromTs: 1_000, toTs: 2_000 },
        },
      },
      1,
    );

    readHistoryPage(SESSION, transcriptPath, { limit: 1, sessionKey });

    expect(getCompactionReport(sessionKey, "op-append")).toMatchObject({
      operationId: "op-append",
      compactionEntryId: "c-append",
      report: "Append-extend report text.",
    });
  });

  it("paginates backward by `before` cursor", () => {
    writeTranscript([
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      msg("e3", "e2", "user", "three"),
      msg("e4", "e3", "assistant", "four"),
      msg("e5", "e4", "user", "five"),
    ]);

    const latest = readHistoryPage(SESSION, transcriptPath, { limit: 2 });
    expect(seqs(latest.messages)).toEqual([4, 5]);
    expect(latest.hasMore).toBe(true);
    expect(latest.oldestSeq).toBe(4);
    expect(latest.totalCount).toBe(5);

    const mid = readHistoryPage(SESSION, transcriptPath, { limit: 2, before: 4 });
    expect(seqs(mid.messages)).toEqual([2, 3]);
    expect(mid.hasMore).toBe(true);
    expect(mid.oldestSeq).toBe(2);

    const first = readHistoryPage(SESSION, transcriptPath, { limit: 2, before: 2 });
    expect(seqs(first.messages)).toEqual([1]);
    expect(first.hasMore).toBe(false);
    expect(first.oldestSeq).toBe(1);
  });

  it("reconstructs message content faithfully from byte offsets", () => {
    const first = msg("e1", null, "user", "first message body");
    (first.message as Record<string, unknown>).clientMessageId = "send-e1";
    (first.message as Record<string, unknown>).replyToMessage = true;
    writeTranscript([first, msg("e2", "e1", "assistant", "second message body")]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const m0 = page.messages[0] as {
      content: { type: string; text: string }[];
      __playerOne?: { clientMessageId?: string; replyToMessage?: boolean };
    };
    expect(m0.content[0].text).toBe("first message body");
    expect(m0.__playerOne?.clientMessageId).toBe("send-e1");
    expect(m0.__playerOne?.replyToMessage).toBe(true);
    expect(m0).not.toHaveProperty("clientMessageId");
    expect(m0).not.toHaveProperty("replyToMessage");
    const m1 = page.messages[1] as { content: { type: string; text: string }[] };
    expect(m1.content[0].text).toBe("second message body");
  });

  it("applies the same display sanitisation as core chat history", () => {
    const entry = msg(
      "e1",
      null,
      "user",
      "[WhatsApp 2026-01-24 13:36] hello [[reply_to_current]] world\n[message_id: abc123]",
    );
    (entry.message as Record<string, unknown>).details = { internal: "not-for-wire" };
    writeTranscript([entry]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const message = page.messages[0] as {
      content?: Array<{ text?: string }>;
      details?: unknown;
    };
    expect(message.content?.[0]?.text?.replace(/\s+/g, " ").trim()).toBe("hello world");
    expect(message).not.toHaveProperty("details");
  });

  it("indexes a displayed mid-turn custom as one clean user message", () => {
    writeTranscript([
      msg("e1", null, "assistant", "working"),
      {
        id: "s1",
        parentId: "e1",
        type: "custom_message",
        customType: "player-one.mid_turn_message",
        display: false,
        content: "model-only envelope and metadata",
        details: {
          source: "inter_session",
          displayText: "change direction",
          clientMessageId: "send-s1",
          playerOneTurn: 4,
          replyToMessage: true,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:researcher:worker",
            sourceTool: "teammate",
          },
          teamChat: {
            threadId: "thread-1",
            fromAgentId: "researcher",
            fromSessionKey: "agent:researcher:worker",
            toAgentId: "main",
            toSessionKey: "agent:main:main",
            deliveryMode: "wake",
            direction: "incoming",
          },
        },
        timestamp: "2026-07-12T10:00:00.000Z",
      },
      msg("e2", "s1", "assistant", "changed"),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(page.totalCount).toBe(3);
    expect(page.messages[1]).toMatchObject({
      role: "user",
      content: "change direction",
      provenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:researcher:worker",
        sourceTool: "teammate",
      },
      teamChat: {
        threadId: "thread-1",
        fromAgentId: "researcher",
        fromSessionKey: "agent:researcher:worker",
        toAgentId: "main",
        toSessionKey: "agent:main:main",
        deliveryMode: "wake",
        direction: "incoming",
      },
      __playerOne: {
        id: "s1",
        seq: 2,
        turnNo: 4,
        clientMessageId: "send-s1",
        replyToMessage: true,
      },
    });
  });

  it("rebuilds (renumbering seqs) when a middle message is deleted", () => {
    writeTranscript([
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      msg("e3", "e2", "user", "three"),
    ]);
    let page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(page.totalCount).toBe(3);

    // Delete the middle line -> file shrinks -> stat-validation forces a rebuild.
    writeTranscript([msg("e1", null, "user", "one"), msg("e3", "e2", "user", "three")]);
    page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(page.totalCount).toBe(2);
    expect(seqs(page.messages)).toEqual([1, 2]);
    const texts = page.messages.map((m) => (m as { content: { text: string }[] }).content[0].text);
    expect(texts).toEqual(["one", "three"]);
  });

  it("extends the index on append (fast path) without losing earlier items", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    let page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(page.totalCount).toBe(2);

    // Append a new turn -> file grows -> append fast-path.
    nodeFs.appendFileSync(transcriptPath, JSON.stringify(msg("e3", "e2", "user", "three")) + "\n", "utf8");
    page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(page.totalCount).toBe(3);
    expect(seqs(page.messages)).toEqual([1, 2, 3]);
    expect((page.messages[2] as { content: { text: string }[] }).content[0].text).toBe("three");
  });

  it("indexes correctly with CRLF line endings", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")], "\r\n");
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(page.totalCount).toBe(2);
    expect(seqs(page.messages)).toEqual([1, 2]);
    expect((page.messages[0] as { content: { text: string }[] }).content[0].text).toBe("one");
    expect((page.messages[1] as { content: { text: string }[] }).content[0].text).toBe("two");
  });

  it("returns an empty page for a missing transcript", () => {
    const page = readHistoryPage(SESSION, nodePath.join(tmpDir, "does-not-exist.jsonl"), {
      limit: 100,
    });
    expect(page.totalCount).toBe(0);
    expect(page.messages).toHaveLength(0);
    expect(page.hasMore).toBe(false);
    expect(page.oldestSeq).toBeNull();
  });
});

describe("gateway chat history index forward cursor lineage", () => {
  it("preserves lineage across a proven append and returns a bounded raw delta", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(initial.lineage).toEqual(expect.any(String));
    expect(initial.throughSeq).toBe(2);
    expect(initial.resetRequired).toBe(false);

    nodeFs.appendFileSync(
      transcriptPath,
      [msg("e3", "e2", "user", "three"), msg("e4", "e3", "assistant", "four"), msg("e5", "e4", "user", "five")]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      "utf8",
    );

    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 2,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    expect(seqs(delta.messages)).toEqual([3, 4]);
    expect(delta.latestSeq).toBe(5);
    expect(delta.throughSeq).toBe(4);
    expect(delta.hasMore).toBe(true);
    expect(delta.lineage).toBe(initial.lineage);
    expect(delta.resetRequired).toBe(false);
    expect(delta.resetReason).toBeUndefined();
  });

  it("streams a large growth without allocating the complete tail", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    const appendedCount = 4_000;
    const appended = Array.from({ length: appendedCount }, (_, index) =>
      msg(
        `large-${index}`,
        index === 0 ? "e2" : `large-${index - 1}`,
        index % 2 === 0 ? "user" : "assistant",
        `${index}:${"x".repeat(256)}`,
      ),
    );
    const payload = appended.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    const growthBytes = Buffer.byteLength(payload);
    expect(growthBytes).toBeGreaterThan(1 << 20);
    nodeFs.appendFileSync(transcriptPath, payload, "utf8");

    const allocSpy = vi.spyOn(Buffer, "alloc");
    let delta: ReturnType<typeof readHistoryPage>;
    let largestAllocation = 0;
    try {
      delta = readHistoryPage(SESSION, transcriptPath, {
        limit: 7,
        after: initial.latestSeq,
        afterLineage: initial.lineage!,
      });
      largestAllocation = Math.max(0, ...allocSpy.mock.calls.map(([size]) => size));
    } finally {
      allocSpy.mockRestore();
    }

    expect(largestAllocation).toBeLessThanOrEqual(1 << 18);
    expect(seqs(delta!.messages)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(delta!.latestSeq).toBe(2 + appendedCount);
    expect(delta!.throughSeq).toBe(9);
    expect(delta!.lineage).toBe(initial.lineage);
    expect(delta!.resetRequired).toBe(false);
  });

  it("replaces one oversized row before allocating or returning its body", () => {
    const marker = "must-not-cross-the-wire";
    const toolResult = msg("e2", "e1", "toolResult", `${marker}:${"x".repeat(140_000)}`);
    Object.assign(toolResult.message as Record<string, unknown>, {
      toolCallId: "call-skills-load",
      toolName: "skills_load",
      isError: false,
    });
    writeTranscript([msg("e1", null, "user", "small"), toolResult]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const placeholder = page.messages[1] as {
      role?: string;
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
      content?: Array<{ text?: string }>;
      __playerOne?: { seq?: number; truncated?: boolean; reason?: string; bytes?: number };
    };

    expect(page.messages).toHaveLength(2);
    expect(placeholder).toMatchObject({
      role: "toolResult",
      toolCallId: "call-skills-load",
      toolName: "skills_load",
      isError: false,
      content: [{ text: "[chat.history omitted: message too large]" }],
      __playerOne: { seq: 2, truncated: true, reason: "oversized" },
    });
    expect(placeholder.__playerOne?.bytes).toBeGreaterThan(128 * 1024);
    expect(JSON.stringify(page.messages)).not.toContain(marker);
    expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThan(4_096);
  });

  it("does not allocate an unindexed byte gap between selected messages", () => {
    writeTranscript([
      msg("e1", null, "user", "before gap"),
      { type: "debug_metadata", payload: "x".repeat(4 * 1024 * 1024) },
      msg("e2", "e1", "assistant", "after gap"),
    ]);
    const first = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(seqs(first.messages)).toEqual([1, 2]);

    const allocSpy = vi.spyOn(Buffer, "alloc");
    let second: ReturnType<typeof readHistoryPage>;
    let largestAllocation = 0;
    try {
      second = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
      largestAllocation = Math.max(0, ...allocSpy.mock.calls.map(([size]) => size));
    } finally {
      allocSpy.mockRestore();
    }

    expect(seqs(second!.messages)).toEqual([1, 2]);
    expect(largestAllocation).toBeLessThan(128 * 1024);
  });

  it("keeps the oldest prefix and an exact continuation cursor at the forward byte cap", () => {
    writeTranscript(largeMessages(70, 110_000));

    const first = readHistoryPage(SESSION, transcriptPath, { limit: 70, after: 0 });
    const firstSeqs = seqs(first.messages);
    expect(firstSeqs.length).toBeGreaterThan(0);
    expect(firstSeqs.length).toBeLessThan(70);
    expect(firstSeqs).toEqual(Array.from({ length: firstSeqs.length }, (_, index) => index + 1));
    expect(first.hasMore).toBe(true);
    expect(first.throughSeq).toBe(firstSeqs.at(-1));
    expect(Buffer.byteLength(JSON.stringify(first.messages))).toBeLessThanOrEqual(6 * 1024 * 1024);

    const next = readHistoryPage(SESSION, transcriptPath, {
      limit: 70,
      after: first.throughSeq,
      afterLineage: first.lineage!,
    });
    expect(seqs(next.messages)[0]).toBe(first.throughSeq + 1);
  });

  it("keeps the newest suffix and a gap-free older cursor at the backward byte cap", () => {
    writeTranscript(largeMessages(70, 110_000));

    const latest = readHistoryPage(SESSION, transcriptPath, { limit: 70 });
    const latestSeqs = seqs(latest.messages);
    expect(latestSeqs.length).toBeGreaterThan(0);
    expect(latestSeqs.length).toBeLessThan(70);
    expect(latestSeqs.at(-1)).toBe(70);
    expect(latestSeqs).toEqual(
      Array.from({ length: latestSeqs.length }, (_, index) => 70 - latestSeqs.length + index + 1),
    );
    expect(latest.hasMore).toBe(true);
    expect(latest.oldestSeq).toBe(latestSeqs[0]);
    expect(Buffer.byteLength(JSON.stringify(latest.messages))).toBeLessThanOrEqual(6 * 1024 * 1024);

    const older = readHistoryPage(SESSION, transcriptPath, {
      limit: 70,
      before: latest.oldestSeq!,
    });
    expect(seqs(older.messages).at(-1)).toBe(latest.oldestSeq! - 1);
  });

  it("rotates lineage on rewrite and rejects the old forward cursor", () => {
    writeTranscript([
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      msg("e3", "e2", "user", "three"),
    ]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    writeTranscript([msg("replacement", null, "user", "rewritten")]);
    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });

    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
    expect(reset.latestSeq).toBe(1);
    expect(reset.throughSeq).toBe(1);
  });

  it("rejects rewrite-plus-growth when only the old tail stayed unchanged", () => {
    const original = [
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      msg("e3", "e2", "user", "three"),
    ];
    writeTranscript(original);
    const oldSize = nodeFs.statSync(transcriptPath).size;
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    // "one" -> "six" preserves every old byte offset and the old final line.
    // The extra row makes the file look like growth to a stat-only detector.
    writeTranscript([msg("e1", null, "user", "six"), original[1], original[2], msg("e4", "e3", "assistant", "four")]);
    expect(nodeFs.statSync(transcriptPath).size).toBeGreaterThan(oldSize);

    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
    expect(reset.latestSeq).toBe(4);
  });

  it("preserves lineage when a cryptographically empty prefix only grows", () => {
    nodeFs.writeFileSync(transcriptPath, "", "utf8");
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(initial.latestSeq).toBe(0);
    expect(initial.lineage).toEqual(expect.any(String));

    nodeFs.appendFileSync(transcriptPath, JSON.stringify(msg("e1", null, "user", "one")) + "\n", "utf8");
    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: 0,
      afterLineage: initial.lineage!,
    });
    expect(seqs(delta.messages)).toEqual([1]);
    expect(delta.lineage).toBe(initial.lineage);
    expect(delta.resetRequired).toBe(false);
    expect(delta.throughSeq).toBe(1);
  });

  it("rejects mutation inside an itemless prefix before growth", () => {
    writeTranscript([{ type: "session", note: "old" }]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(initial.latestSeq).toBe(0);

    writeTranscript([{ type: "session", note: "new" }, msg("e1", null, "user", "one")]);
    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: 0,
      afterLineage: initial.lineage!,
    });

    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
    expect(reset.latestSeq).toBe(1);
  });

  it("rotates lineage on a same-size rewrite", () => {
    // Pin the mtime on BOTH writes instead of restoring it after the second.
    // utimesSync round-trips through the filesystem's own timestamp precision,
    // so replaying a captured mtimeMs can land a millisecond low (seen on WSL2)
    // and the size+floored-mtime key this test needs to hold identical drifts.
    const pinnedMtime = new Date(1_700_000_000_000);
    writeTranscript([msg("e1", null, "user", "one")]);
    nodeFs.utimesSync(transcriptPath, pinnedMtime, pinnedMtime);
    const initialStat = nodeFs.statSync(transcriptPath);
    const initialMtimeFloor = Math.floor(initialStat.mtimeMs);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    writeTranscript([msg("e1", null, "user", "six")]);
    // Restore the old millisecond-level mtime key. The former size+floored-
    // mtime detector missed this class; exact ctime/mtime identity must not.
    nodeFs.utimesSync(transcriptPath, pinnedMtime, pinnedMtime);
    const rewrittenStat = nodeFs.statSync(transcriptPath);
    expect(rewrittenStat.size).toBe(initialStat.size);
    expect(Math.floor(rewrittenStat.mtimeMs)).toBe(initialMtimeFloor);
    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });

    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
  });

  it("rotates lineage when a transcript is truncated to an empty file", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    nodeFs.truncateSync(transcriptPath, 0);
    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });

    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
    expect(reset.latestSeq).toBe(0);
    expect(reset.throughSeq).toBe(0);
  });

  it("rotates lineage when growth ends in an incomplete JSONL record", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    nodeFs.appendFileSync(transcriptPath, JSON.stringify(msg("e3", "e2", "user", "incomplete")), "utf8");

    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
  });

  it("rejects a cursor ahead of the current transcript", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: 3,
      afterLineage: initial.lineage!,
    });

    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("cursor_ahead");
    expect(reset.latestSeq).toBe(2);
    expect(reset.throughSeq).toBe(2);
  });
});

describe("gateway chat history locator windows", () => {
  const entryTs = Date.parse("2026-06-01T10:00:00.000Z");

  it("centres an entry window and returns durable item metadata", () => {
    const entries = Array.from({ length: 7 }, (_, index) =>
      msg(
        `e${index + 1}`,
        index === 0 ? null : `e${index}`,
        index % 2 === 0 ? "user" : "assistant",
        `message ${index + 1}`,
      ),
    );
    (entries[3].message as Record<string, unknown>).playerOneTurn = 4;
    writeTranscript(entries);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 3,
      sessionKey: "agent:main:main",
      aroundEntryId: "e4",
      aroundTs: entryTs,
    });

    expect(seqs(page.messages)).toEqual([3, 4, 5]);
    expect(page).not.toHaveProperty("resolution");
    expect(page.messages[1]).toMatchObject({
      __playerOne: { id: "e4", seq: 4, ts: entryTs, turnNo: 4 },
    });
  });

  it("treats a timestamp fingerprint mismatch as gone", () => {
    writeTranscript([msg("e1", null, "user", "one")]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 3,
      sessionKey: "agent:main:main",
      aroundEntryId: "e1",
      aroundTs: entryTs + 1,
    });

    expect(page.messages).toEqual([]);
    expect(page.resolution).toEqual({ state: "gone", reason: "timestamp_mismatch" });
  });

  it("keeps a found report endpoint with a mismatched timestamp gone", () => {
    writeTranscript([
      msg("e1", null, "user", "one"),
      {
        type: "custom",
        id: "report-entry-mismatch",
        parentId: "compaction-entry-mismatch",
        timestamp: "2026-06-01T10:05:00.000Z",
        customType: "player-one.compaction_report",
        data: {
          operationId: "operation-mismatch",
          compactionEntryId: "compaction-entry-mismatch",
          coveredRange: {
            firstEntryId: "e1",
            lastEntryId: "removed-last",
            fromTs: entryTs,
            toTs: entryTs + 10,
          },
          report: "The endpoint is covered only for its real timestamp.",
        },
      },
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 3,
      sessionKey: "agent:main:report-endpoint-mismatch",
      aroundEntryId: "e1",
      aroundTs: entryTs + 1,
    });

    expect(page.messages).toEqual([]);
    expect(page.resolution).toEqual({ state: "gone", reason: "timestamp_mismatch" });
  });

  it("chases aliases before a direct old-id row after a full rebuild", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "old")]);
    readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    recordSessionTranscriptMutation({
      kind: "entry_remap",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      remaps: [{ oldEntryId: "e2", newEntryId: "e2-new" }],
    });
    nodeFs.appendFileSync(transcriptPath, `${JSON.stringify(msg("e2-new", "e1", "assistant", "rewritten"))}\n`, "utf8");
    dropIndex(SESSION);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 1,
      aroundEntryId: "e2",
      aroundTs: entryTs,
    });

    expect(seqs(page.messages)).toEqual([3]);
    expect(page.messages[0]).toMatchObject({
      content: [{ type: "text", text: "rewritten" }],
      __playerOne: { id: "e2-new", seq: 3, ts: entryTs },
    });
    expect(page.resolvedEntryId).toBe("e2-new");
  });

  it("uses a bounded byte-offset scan for a partially enriched row", () => {
    writeTranscript([
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      msg("e3", "e2", "user", "three"),
    ]);
    readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    getPlayerOneDb()
      .prepare(
        `UPDATE chat_history_offsets SET entryId = NULL
          WHERE sessionId = ? AND seq = 2`,
      )
      .run(SESSION);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 1,
      aroundEntryId: "e2",
      aroundTs: entryTs,
    });

    expect(seqs(page.messages)).toEqual([2]);
    expect(
      getPlayerOneDb()
        .prepare(
          `SELECT entryId FROM chat_history_offsets
            WHERE sessionId = ? AND seq = 2`,
        )
        .get(SESSION),
    ).toEqual({ entryId: "e2" });
  });

  it("returns unindexed when the bounded fallback cannot cover every null row", () => {
    const entries = Array.from({ length: 70 }, (_, index) =>
      msg(`e${index + 1}`, index === 0 ? null : `e${index}`, "user", `message ${index + 1}`),
    );
    writeTranscript(entries);
    readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    getPlayerOneDb().prepare(`UPDATE chat_history_offsets SET entryId = NULL WHERE sessionId = ?`).run(SESSION);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 1,
      sessionKey: "agent:main:main",
      aroundEntryId: "e1",
    });

    expect(page.messages).toEqual([]);
    expect(page.resolution).toEqual({
      state: "unindexed",
      reason: "locator_index_incomplete",
    });
    expect(
      getPlayerOneDb().prepare(`SELECT state FROM session_locator_state WHERE sessionKey = ?`).get("agent:main:main"),
    ).toEqual({ state: "stale" });
  });

  it("attributes a turn range through the record before the next stamped turn", () => {
    const first = msg("e1", null, "user", "turn one");
    (first.message as Record<string, unknown>).playerOneTurn = 1;
    const second = msg("e4", "e3", "user", "turn two");
    (second.message as Record<string, unknown>).playerOneTurn = 2;
    const third = msg("e6", "e5", "user", "turn three");
    (third.message as Record<string, unknown>).playerOneTurn = 3;
    writeTranscript([
      first,
      msg("e2", "e1", "assistant", "reply one"),
      msg("e3", "e2", "toolResult", "tool one"),
      second,
      msg("e5", "e4", "assistant", "reply two"),
      third,
      msg("e7", "e6", "assistant", "reply three"),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      turnRange: { from: 1, to: 2 },
    });

    expect(seqs(page.messages)).toEqual([1, 2, 3, 4, 5]);
    expect(page.messages[0]).toMatchObject({ __playerOne: { turnNo: 1 } });
    expect(page.messages[3]).toMatchObject({ __playerOne: { turnNo: 2 } });
  });

  it("reports unlabelled legacy turn ranges as unavailable instead of gone", () => {
    writeTranscript([
      sessionHeader(),
      msg("e1", null, "user", "legacy turn one"),
      msg("e2", "e1", "assistant", "legacy reply one"),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      sessionKey: "agent:main:legacy",
      turnRange: { from: 1, to: 2 },
    });

    expect(page.messages).toEqual([]);
    expect(page.resolution).toEqual({
      state: "unindexed",
      reason: "legacy_turns_unlabelled",
    });
  });

  it("does not silently skip unlabelled legacy turns in a mixed range", () => {
    const labelled = msg("e3", "e2", "user", "first labelled turn");
    (labelled.message as Record<string, unknown>).playerOneTurn = 2;
    writeTranscript([
      sessionHeader(),
      msg("e1", null, "user", "legacy turn"),
      msg("e2", "e1", "assistant", "legacy reply"),
      labelled,
      msg("e4", "e3", "assistant", "labelled reply"),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      sessionKey: "agent:main:mixed-legacy",
      turnRange: { from: 1, to: 2 },
    });

    expect(page.messages).toEqual([]);
    expect(page.resolution).toEqual({
      state: "unindexed",
      reason: "legacy_turns_unlabelled",
    });
  });

  it("distinguishes recorded truncation from a generic missing entry", () => {
    writeTranscript([msg("kept", null, "assistant", "kept")]);
    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      reason: "truncate",
      firstKeptEntryId: "kept",
      removedRange: {
        firstEntryId: "removed-first",
        lastEntryId: "removed-last",
        fromTs: entryTs - 10,
        toTs: entryTs + 10,
      },
    });

    const truncated = readHistoryPage(SESSION, transcriptPath, {
      limit: 3,
      aroundEntryId: "removed-middle",
      aroundTs: entryTs,
    });
    const missing = readHistoryPage(SESSION, transcriptPath, {
      limit: 3,
      aroundEntryId: "never-existed",
      aroundTs: entryTs + 100,
    });

    expect(truncated.resolution).toEqual({ state: "gone", reason: "truncated" });
    expect(missing.resolution).toEqual({ state: "gone" });
  });

  it("repairs report coverage on rebuild and classifies an interior miss as summarised", () => {
    writeTranscript([
      msg("kept", null, "assistant", "kept"),
      {
        type: "compaction",
        id: "compaction-entry",
        timestamp: "2026-06-01T10:05:00.000Z",
        summary: "The removed range was compacted.",
        details: {
          operationId: "operation-1",
          coveredRange: {
            firstEntryId: "removed-first",
            lastEntryId: "removed-last",
            fromTs: entryTs - 10,
            toTs: entryTs + 10,
          },
        },
      },
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 3,
      sessionKey: "agent:main:report-covered",
      aroundEntryId: "removed-interior",
      aroundTs: entryTs,
    });

    expect(page.messages).toEqual([]);
    expect(page.resolution).toEqual({
      state: "summarised",
      compaction: {
        operationId: "operation-1",
        compactionEntryId: "compaction-entry",
      },
    });
    expect(
      getPlayerOneDb()
        .prepare(
          `SELECT operationId FROM compaction_reports
            WHERE sessionKey = ?`,
        )
        .all("agent:main:report-covered"),
    ).toEqual([{ operationId: "operation-1" }]);
  });

  it("keeps centred windows byte-bounded while retaining the anchor", () => {
    __setMaxChatHistoryMessagesBytesForTest(1_200);
    writeTranscript(
      Array.from({ length: 7 }, (_, index) =>
        msg(`e${index + 1}`, index === 0 ? null : `e${index}`, "user", `${index + 1}:${"x".repeat(420)}`),
      ),
    );

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 7,
      aroundEntryId: "e4",
      aroundTs: entryTs,
    });

    expect(seqs(page.messages)).toContain(4);
    expect(Buffer.byteLength(JSON.stringify(page.messages), "utf8")).toBeLessThanOrEqual(1_200);
  });

  it("lists stored headers without touching missing transcript files", () => {
    writeTranscript([msg("e1", null, "user", "one")]);
    readHistoryPage("a-session", transcriptPath, { limit: 1 });
    const otherPath = nodePath.join(tmpDir, "other.jsonl");
    nodeFs.writeFileSync(otherPath, `${JSON.stringify(msg("e2", null, "user", "two"))}\n`);
    readHistoryPage("b-session", otherPath, { limit: 1 });
    nodeFs.rmSync(transcriptPath);

    const first = listIndexHeaders(undefined, 1);
    const second = listIndexHeaders(first.nextCursor, 1);

    expect(first.headers).toEqual([expect.objectContaining({ sessionId: "a-session", lineage: expect.any(String) })]);
    expect(first.headers[0]?.rev).toEqual(expect.any(String));
    expect(first.nextCursor).toBe("a-session");
    expect(second.headers).toEqual([expect.objectContaining({ sessionId: "b-session", lineage: expect.any(String) })]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("resolves exact stored headers without rebuilding or reading transcripts", () => {
    writeTranscript([msg("e1", null, "user", "one")]);
    readHistoryPage("a-session", transcriptPath, { limit: 1 });
    const otherPath = nodePath.join(tmpDir, "other-exact.jsonl");
    nodeFs.writeFileSync(otherPath, `${JSON.stringify(msg("e2", null, "user", "two"))}\n`);
    readHistoryPage("b-session", otherPath, { limit: 1 });
    const rowsBefore = getPlayerOneDb()
      .prepare(
        `SELECT sessionId, lineage, updatedAt FROM chat_history_index
          WHERE sessionId IN ('a-session', 'b-session')
          ORDER BY sessionId`,
      )
      .all();
    nodeFs.rmSync(transcriptPath);
    nodeFs.rmSync(otherPath);

    const headers = getIndexHeadersBySessionIds(["b-session", "missing-session", "a-session", "b-session", " "]);

    expect(headers).toEqual([
      {
        sessionId: "b-session",
        rev: expect.any(String),
        lineage: expect.any(String),
      },
      {
        sessionId: "a-session",
        rev: expect.any(String),
        lineage: expect.any(String),
      },
    ]);
    expect(
      getPlayerOneDb()
        .prepare(
          `SELECT sessionId, lineage, updatedAt FROM chat_history_index
            WHERE sessionId IN ('a-session', 'b-session')
            ORDER BY sessionId`,
        )
        .all(),
    ).toEqual(rowsBefore);
  });

  it("still resolves a revision for a header whose lineage is null", () => {
    // #522. A null lineage used to `continue` past the whole row, so the caller
    // got no header and fell back to a SECOND revision implementation whose
    // last field is hard-coded empty where this one carries prefixDigest. The
    // two could never be equal, and the search indexer compares them to decide
    // whether a session can be skipped -- so those sessions re-read forever,
    // silently. Lineage being unknown says nothing about the revision.
    writeTranscript([msg("e1", null, "user", "one")]);
    readHistoryPage("lineage-less", transcriptPath, { limit: 1 });
    getPlayerOneDb().prepare(`UPDATE chat_history_index SET lineage = NULL WHERE sessionId = ?`).run("lineage-less");

    const headers = getIndexHeadersBySessionIds(["lineage-less"]);

    expect(headers).toHaveLength(1);
    expect(headers[0].lineage).toBeNull();
    expect(headers[0].rev).toEqual(expect.any(String));
    // The revision must be the real one, not the degraded form the caller would
    // otherwise have computed for itself: that ends in an empty field.
    expect(headers[0].rev).toContain(":sample-v1:");
    expect(headers[0].rev.endsWith(":")).toBe(false);
  });
});

describe("gateway chat history index certified append fast path", () => {
  it("persists entry ids and turn stamps through full builds and certified appends", () => {
    const first = msg("e1", null, "user", "one");
    (first.message as Record<string, unknown>).playerOneTurn = 7;
    writeTranscript([first]);

    readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const second = msg("e2", "e1", "user", "two");
    (second.message as Record<string, unknown>).playerOneTurn = 8;
    appendWithCertificate(second, 1);
    readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    expect(
      getPlayerOneDb()
        .prepare(
          `SELECT seq, entryId, turnNo FROM chat_history_offsets
            WHERE sessionId = ? ORDER BY seq`,
        )
        .all(SESSION),
    ).toEqual([
      { seq: 1, entryId: "e1", turnNo: 7 },
      { seq: 2, entryId: "e2", turnNo: 8 },
    ]);
    expect(
      getPlayerOneDb().prepare(`SELECT schemaVersion FROM chat_history_index WHERE sessionId = ?`).get(SESSION),
    ).toEqual({ schemaVersion: 7 });
  });

  it("applies suffix entry-id remaps and retains a bounded alias chain", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    recordSessionTranscriptMutation({
      kind: "entry_remap",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      remaps: [{ oldEntryId: "e2", newEntryId: "e2-next" }],
    });
    recordSessionTranscriptMutation({
      kind: "entry_remap",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 2,
      remaps: [{ oldEntryId: "e2-next", newEntryId: "e2-latest" }],
    });

    expect(
      getPlayerOneDb()
        .prepare(
          `SELECT entryId FROM chat_history_offsets
            WHERE sessionId = ? AND seq = 2`,
        )
        .get(SESSION),
    ).toEqual({ entryId: "e2-latest" });
    expect(
      getPlayerOneDb()
        .prepare(
          `SELECT oldEntryId, newEntryId, ts FROM entry_aliases
            WHERE sessionId = ? ORDER BY oldEntryId`,
        )
        .all(SESSION),
    ).toEqual([
      {
        oldEntryId: "e2",
        newEntryId: "e2-next",
        ts: Date.parse("2026-06-01T10:00:00.000Z"),
      },
      {
        oldEntryId: "e2-next",
        newEntryId: "e2-latest",
        ts: Date.parse("2026-06-01T10:00:00.000Z"),
      },
    ]);
  });

  it("records bounded truncation descriptors for current-process miss classification", () => {
    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      reason: "truncate",
      firstKeptEntryId: "kept",
      removedRange: {
        firstEntryId: "removed-first",
        lastEntryId: "removed-last",
        fromTs: 100,
        toTs: 200,
      },
    });

    expect(
      findRecordedTranscriptTruncation({
        transcriptPath,
        entryId: "removed-middle",
        timestampMs: 150,
      }),
    ).toEqual({
      firstKeptEntryId: "kept",
      removedRange: {
        firstEntryId: "removed-first",
        lastEntryId: "removed-last",
        fromTs: 100,
        toTs: 200,
      },
    });
    expect(
      findRecordedTranscriptTruncation({
        transcriptPath,
        entryId: "removed-first",
      }),
    ).not.toBeNull();
    expect(
      findRecordedTranscriptTruncation({
        transcriptPath,
        entryId: "other",
        timestampMs: 250,
      }),
    ).toBeNull();

    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 2,
      reason: "reset",
    });
    expect(
      findRecordedTranscriptTruncation({
        transcriptPath,
        entryId: "removed-first",
      }),
    ).toBeNull();
  });

  it("extends a cached SHA-256 state across a contiguous certificate chain", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();

    appendWithCertificate(msg("e3", "e2", "user", "three"), 1);
    appendWithCertificate(msg("e4", "e3", "assistant", "four"), 2);
    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfter = getMessageOffsetIndexCacheStatsForTests();

    expect(seqs(delta.messages)).toEqual([3, 4]);
    expect(delta.lineage).toBe(initial.lineage);
    expect(delta.resetRequired).toBe(false);
    expect(statsAfter.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits + 1);
    expect(statsAfter.fallbackPrefixBytesHashed).toBe(statsBefore.fallbackPrefixBytesHashed);
    const persisted = getPlayerOneDb()
      .prepare(`SELECT prefixDigest FROM chat_history_index WHERE sessionId = ?`)
      .get(SESSION) as { prefixDigest: string };
    const fullBytes = nodeFs.readFileSync(transcriptPath);
    const sampleBytes = Math.min(4096, fullBytes.length);
    const headSha = createHash("sha256").update(fullBytes.subarray(0, sampleBytes)).digest("hex");
    const tailSha = createHash("sha256")
      .update(fullBytes.subarray(fullBytes.length - sampleBytes))
      .digest("hex");
    expect(persisted.prefixDigest).toBe(`sample-v1:${headSha}:${tailSha}`);
  });

  it("carries the certified Hash state forward across separate reads", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();

    appendWithCertificate(msg("e3", "e2", "user", "three"), 1);
    const first = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfterFirst = getMessageOffsetIndexCacheStatsForTests();
    appendWithCertificate(msg("e4", "e3", "assistant", "four"), 2);
    const second = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: first.latestSeq,
      afterLineage: first.lineage!,
    });
    const statsAfterSecond = getMessageOffsetIndexCacheStatsForTests();

    expect(seqs(first.messages)).toEqual([3]);
    expect(seqs(second.messages)).toEqual([4]);
    expect(statsAfterFirst.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits + 1);
    expect(statsAfterSecond.certifiedAppendHits).toBe(statsAfterFirst.certifiedAppendHits + 1);
    expect(statsAfterFirst.fallbackPrefixBytesHashed).toBe(statsBefore.fallbackPrefixBytesHashed);
    expect(statsAfterSecond.fallbackPrefixBytesHashed).toBe(statsAfterFirst.fallbackPrefixBytesHashed);
  });

  it("falls back to the complete prefix proof when a suffix hash is wrong", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const initialSize = nodeFs.statSync(transcriptPath).size;
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();

    appendWithCertificate(msg("e3", "e2", "user", "three"), 1, {
      appendSha256: "0".repeat(64),
    });
    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfter = getMessageOffsetIndexCacheStatsForTests();

    expect(seqs(delta.messages)).toEqual([3]);
    expect(delta.lineage).toBe(initial.lineage);
    expect(statsAfter.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits);
    expect(statsAfter.fallbackPrefixBytesHashed).toBe(statsBefore.fallbackPrefixBytesHashed + initialSize);
  });

  it("rotates lineage when a corrupt suffix certificate accompanies a rewritten prefix", () => {
    const second = msg("e2", "e1", "assistant", "two");
    writeTranscript([msg("e1", null, "user", "one"), second]);
    const certifiedFrom = transcriptSnapshot();
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    // Forge the strongest adversarial shape the consumer can receive: a chain
    // anchored at the old snapshot but a bad suffix hash over a file whose old
    // prefix was also rewritten. The failed suffix proof must force the full
    // prefix proof, which then rotates lineage.
    writeTranscript([msg("e1", null, "user", "six"), second]);
    const appended = Buffer.from(`${JSON.stringify(msg("e3", "e2", "user", "three"))}\n`, "utf8");
    nodeFs.appendFileSync(transcriptPath, appended);
    const certifiedTo = transcriptSnapshot();
    recordSessionTranscriptMutation({
      kind: "append",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      from: certifiedFrom,
      to: certifiedTo,
      byteStart: certifiedFrom.size,
      byteEnd: certifiedTo.size,
      appendSha256: "0".repeat(64),
      entryId: "e3",
      entryType: "message",
    });

    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
  });

  it("falls back when the mutation generations contain a gap", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const initialSize = nodeFs.statSync(transcriptPath).size;
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();

    appendWithCertificate(msg("e3", "e2", "user", "three"), 1);
    appendWithCertificate(msg("e4", "e3", "assistant", "four"), 3);
    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfter = getMessageOffsetIndexCacheStatsForTests();

    expect(seqs(delta.messages)).toEqual([3, 4]);
    expect(delta.lineage).toBe(initial.lineage);
    expect(statsAfter.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits);
    expect(statsAfter.fallbackPrefixBytesHashed).toBe(statsBefore.fallbackPrefixBytesHashed + initialSize);
  });

  it("drops the persisted lineage after an explicit mutation invalidation", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();

    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      reason: "reset",
    });
    expect(
      getPlayerOneDb().prepare(`SELECT lineage FROM chat_history_index WHERE sessionId = ?`).get(SESSION),
    ).toBeUndefined();

    appendWithCertificate(msg("e3", "e2", "user", "three"), 2);
    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfter = getMessageOffsetIndexCacheStatsForTests();

    expect(reset.messages).toEqual([]);
    expect(reset.latestSeq).toBe(3);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
    expect(statsAfter.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits);
  });

  it("keeps the persisted index and lineage on unseeded_append, proving the prefix and appending incrementally", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const initialSize = nodeFs.statSync(transcriptPath).size;
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();

    nodeFs.appendFileSync(transcriptPath, `${JSON.stringify(msg("e3", "e2", "user", "three"))}\n`, "utf8");
    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      reason: "unseeded_append",
    });

    expect(getPlayerOneDb().prepare(`SELECT lineage FROM chat_history_index WHERE sessionId = ?`).get(SESSION)).toEqual(
      { lineage: initial.lineage },
    );

    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfter = getMessageOffsetIndexCacheStatsForTests();

    expect(seqs(delta.messages)).toEqual([3]);
    expect(delta.lineage).toBe(initial.lineage);
    expect(delta.resetRequired).toBe(false);
    expect(statsAfter.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits);
    expect(statsAfter.fallbackPrefixBytesHashed).toBe(statsBefore.fallbackPrefixBytesHashed + initialSize);
  });

  it("rebuilds and rotates lineage after unseeded_append when the persisted prefix digest mismatches", () => {
    const second = msg("e2", "e1", "assistant", "two");
    writeTranscript([msg("e1", null, "user", "one"), second]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();

    // Rewrite the existing prefix while growing the file so size > header.fileSize,
    // then emit unseeded_append. Dropping in-memory trust must force the persisted
    // SHA-256 prefix check, which catches the mismatch and falls back to buildFull.
    writeTranscript([msg("e1", null, "user", "six"), second, msg("e3", "e2", "user", "three")]);
    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: transcriptPath,
      epoch: MUTATION_EPOCH,
      generation: 1,
      reason: "unseeded_append",
    });

    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfter = getMessageOffsetIndexCacheStatsForTests();

    expect(reset.messages).toEqual([]);
    expect(reset.latestSeq).toBe(3);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
    expect(statsAfter.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits);

    const rebuilt = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(
      rebuilt.messages.map((item) => {
        const content = (item as { content?: Array<{ text?: string }> }).content;
        return content?.[0]?.text;
      }),
    ).toEqual(["six", "two", "three"]);
  });

  it("falls back when the exact old Hash state was evicted", () => {
    writeTranscript([msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const initialSize = nodeFs.statSync(transcriptPath).size;

    for (let index = 0; index < 513; index += 1) {
      const path = nodePath.join(tmpDir, `evict-hash-${index}.jsonl`);
      nodeFs.writeFileSync(path, `${JSON.stringify(msg(`evict-${index}`, null, "user", "one"))}\n`, "utf8");
      readHistoryPage(`evict-session-${index}`, path, { limit: 1 });
    }
    const statsBefore = getMessageOffsetIndexCacheStatsForTests();
    appendWithCertificate(msg("e3", "e2", "user", "three"), 1);
    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfter = getMessageOffsetIndexCacheStatsForTests();

    expect(seqs(delta.messages)).toEqual([3]);
    expect(delta.lineage).toBe(initial.lineage);
    expect(statsAfter.certifiedAppendHits).toBe(statsBefore.certifiedAppendHits);
    expect(statsAfter.fallbackPrefixBytesHashed).toBe(statsBefore.fallbackPrefixBytesHashed + initialSize);
  });

  it("does not let a later valid append certificate hide an out-of-band rewrite", () => {
    const second = msg("e2", "e1", "assistant", "two");
    writeTranscript([msg("e1", null, "user", "one"), second]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });

    // The runtime would observe this changed snapshot as the `from` state for
    // its later append. It therefore cannot bridge the index's old snapshot.
    writeTranscript([msg("e1", null, "user", "six"), second]);
    appendWithCertificate(msg("e3", "e2", "user", "three"), 1);
    const reset = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });

    expect(reset.messages).toEqual([]);
    expect(reset.resetRequired).toBe(true);
    expect(reset.resetReason).toBe("history_rewritten");
    expect(reset.lineage).not.toBe(initial.lineage);
  });

  it("bounds both the Hash-state LRU and mutation rings", () => {
    for (let index = 0; index < 520; index += 1) {
      const path = nodePath.join(tmpDir, `hash-lru-${index}.jsonl`);
      nodeFs.writeFileSync(path, `${JSON.stringify(msg(`lru-${index}`, null, "user", "one"))}\n`, "utf8");
      readHistoryPage(`lru-session-${index}`, path, { limit: 1 });
    }
    expect(getMessageOffsetIndexCacheStatsForTests().hashStates).toBeLessThanOrEqual(512);

    const boundsEpoch = "gateway-chat-history-index-bounds-test";
    const ringPath = nodePath.join(tmpDir, "bounded-ring.jsonl");
    const syntheticSnapshot = (size: number) => ({
      size,
      mtimeNs: String(size),
      ctimeNs: String(size),
      birthtimeNs: "1",
      dev: "1",
      ino: "1",
    });
    for (let index = 0; index < 300; index += 1) {
      recordSessionTranscriptMutation({
        kind: "append",
        path: ringPath,
        epoch: boundsEpoch,
        generation: index + 1,
        from: syntheticSnapshot(index),
        to: syntheticSnapshot(index + 1),
        byteStart: index,
        byteEnd: index + 1,
        appendSha256: "0".repeat(64),
        entryId: `entry-${index}`,
        entryType: "message",
      });
    }
    expect(getMessageOffsetIndexCacheStatsForTests()).toMatchObject({
      mutationPaths: 1,
      certificates: 256,
      hashStates: 0,
    });

    for (let index = 0; index < 140; index += 1) {
      recordSessionTranscriptMutation({
        kind: "append",
        path: nodePath.join(tmpDir, `ring-path-${index}.jsonl`),
        epoch: boundsEpoch,
        generation: 1,
        from: syntheticSnapshot(0),
        to: syntheticSnapshot(1),
        byteStart: 0,
        byteEnd: 1,
        appendSha256: "0".repeat(64),
        entryId: `path-entry-${index}`,
        entryType: "message",
      });
    }
    const bounded = getMessageOffsetIndexCacheStatsForTests();
    expect(bounded.mutationPaths).toBe(128);
    expect(bounded.certificates).toBeLessThanOrEqual(128 * 256);
  });
});

// Marker rendering mirrors the core reader's semantics (session-utils.fs.ts):
// a divider only on a VALUE change after conversation has begun. Baseline-only
// suppression regressed on sessions created with model/effort overrides — pi
// writes native marker records at session open, and the first run used to add
// same-value snapshots right behind them, which rendered as spurious
// top-of-chat banners (operator bug 2026-07-05).
describe("gateway chat history index switch-marker rendering", () => {
  const piModel = (provider: string, modelId: string): Entry => ({
    type: "model_change",
    provider,
    modelId,
    timestamp: "2026-06-01T09:59:00.000Z",
  });
  const piThinking = (thinkingLevel: string): Entry => ({
    type: "thinking_level_change",
    thinkingLevel,
    timestamp: "2026-06-01T09:59:00.000Z",
  });
  const snapModel = (
    provider: string,
    modelId: string,
    credentialType?: string,
    initiatedBy?: "agent" | "auto",
  ): Entry => ({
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
  const snapThinking = (thinkingLevel: string): Entry => ({
    type: "custom",
    customType: "thinking-snapshot",
    data: { timestamp: 1748772000000, thinkingLevel },
  });
  const kinds = (messages: unknown[]): (string | undefined)[] =>
    messages.map((m) => (m as { __playerOne?: { kind?: string } }).__playerOne?.kind);

  it("renders no divider for session-open overrides followed by same-value run snapshots", () => {
    writeTranscript([
      { type: "session", id: "s1" },
      piModel("xai", "grok-4.3"),
      piThinking("low"),
      snapModel("xai", "grok-4.3"),
      snapThinking("low"),
      msg("e1", null, "user", "hello"),
      msg("e2", "e1", "assistant", "hi"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(roles(page.messages)).toEqual(["user", "assistant"]);
  });

  it("advances throughSeq across a forward range containing only suppressed markers", () => {
    writeTranscript([piModel("xai", "grok-4.3"), piThinking("low")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 1,
      after: 0,
      afterLineage: initial.lineage!,
    });

    expect(delta.messages).toEqual([]);
    expect(delta.oldestSeq).toBeNull();
    expect(delta.latestSeq).toBe(2);
    expect(delta.throughSeq).toBe(1);
    expect(delta.hasMore).toBe(true);
    expect(delta.resetRequired).toBe(false);
  });

  it("renders an effort divider only on a real level change mid-conversation", () => {
    writeTranscript([
      snapThinking("low"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapThinking("medium"),
      msg("e3", "e2", "user", "three"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(kinds(page.messages)).toEqual([undefined, undefined, "thinking_level_change", undefined]);
    const divider = page.messages[2] as {
      content: { text: string }[];
      __playerOne?: { thinkingLevel?: string };
    };
    expect(divider.__playerOne?.thinkingLevel).toBe("medium");
    expect(divider.content[0].text).toBe("Effort → medium");
  });

  it("folds a simultaneous model+effort change into ONE model divider carrying the level", () => {
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("low"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapModel("xai", "grok-4.3", "oauth"), // runner order: model first,
      snapThinking("high"), //          thinking right behind it
      msg("e3", "e2", "user", "three"),
      msg("e4", "e3", "assistant", "four"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(kinds(page.messages)).toEqual([undefined, undefined, "model_change", undefined, undefined]);
    const divider = page.messages[2] as {
      content: { text: string }[];
      __playerOne?: { modelId?: string; credentialType?: string; thinkingLevel?: string };
    };
    expect(divider.__playerOne?.modelId).toBe("grok-4.3");
    expect(divider.__playerOne?.credentialType).toBe("oauth");
    expect(divider.__playerOne?.thinkingLevel).toBe("high");
    expect(divider.content[0].text).toBe("Switched to grok-4.3 · effort high");
  });

  it("suppresses the absorbed thinking marker even when a page boundary splits the pair", () => {
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"), // seq 1 (baseline)
      snapThinking("low"), //                        seq 2 (baseline)
      msg("e1", null, "user", "one"), //             seq 3
      msg("e2", "e1", "assistant", "two"), //        seq 4
      snapModel("xai", "grok-4.3"), //               seq 5 (renders)
      snapThinking("high"), //                       seq 6 (absorbed by 5)
      msg("e3", "e2", "user", "three"), //           seq 7
      msg("e4", "e3", "assistant", "four"), //       seq 8
    ]);
    // Page covering only [6..8]: the absorbed thinking marker must stay
    // invisible even though its model partner (seq 5) is outside the range.
    const tail = readHistoryPage(SESSION, transcriptPath, { limit: 3 });
    expect(kinds(tail.messages)).toEqual([undefined, undefined]);
    // Page covering [5..6]: the model divider renders with the level stamped
    // from its adjacent absorbed partner.
    const mid = readHistoryPage(SESSION, transcriptPath, { limit: 2, before: 7 });
    expect(kinds(mid.messages)).toEqual(["model_change"]);
    expect((mid.messages[0] as { __playerOne?: { thinkingLevel?: string } }).__playerOne?.thinkingLevel).toBe("high");
  });

  it("stamps a model-only switch with the level already in effect", () => {
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapModel("openai", "gpt-5.5"),
      msg("e3", "e2", "user", "three"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(kinds(page.messages)).toEqual([undefined, undefined, "model_change", undefined]);
    const divider = page.messages[2] as {
      content: { text: string }[];
      __playerOne?: { thinkingLevel?: string };
    };
    expect(divider.__playerOne?.thinkingLevel).toBe("medium");
    expect(divider.content[0].text).toBe("Switched to gpt-5.5 · effort medium");
  });

  // #331. This reader and session-utils.fs.ts must produce byte-identical
  // divider text; the fs twin of these cases lives in session-utils.fs.test.ts.
  it("names the agent on an agent-initiated switch", () => {
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapModel("cloud-ollama", "deepseek-v4-flash", undefined, "agent"),
      msg("e3", "e2", "user", "three"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(kinds(page.messages)).toEqual([undefined, undefined, "model_change", undefined]);
    const divider = page.messages[2] as {
      content: { text: string }[];
      __playerOne?: { initiatedBy?: string };
    };
    expect(divider.__playerOne?.initiatedBy).toBe("agent");
    expect(divider.content[0].text).toBe("Switched to deepseek-v4-flash · effort medium · by the agent");
  });

  it("says so on a switch Auto chose", () => {
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapModel("openai", "gpt-5.5", undefined, "auto"),
      msg("e3", "e2", "user", "three"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const divider = page.messages[2] as { content: { text: string }[]; __playerOne?: { initiatedBy?: string } };
    expect(divider.__playerOne?.initiatedBy).toBe("auto");
    expect(divider.content[0].text).toBe("Switched to gpt-5.5 · effort medium · chosen by Auto");
  });

  it("leaves an operator switch unattributed", () => {
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("medium"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapModel("openai", "gpt-5.5"),
      msg("e3", "e2", "user", "three"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const divider = page.messages[2] as {
      content: { text: string }[];
      __playerOne?: { initiatedBy?: string };
    };
    expect(divider.__playerOne?.initiatedBy).toBeUndefined();
    expect(divider.content[0].text).toBe("Switched to gpt-5.5 · effort medium");
  });

  it("keeps duplicate same-value markers invisible mid-conversation", () => {
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"),
      msg("e1", null, "user", "one"),
      snapModel("anthropic", "claude-opus-4-8"), // duplicate — must not render
      msg("e2", "e1", "assistant", "two"),
    ]);
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(roles(page.messages)).toEqual(["user", "assistant"]);
  });

  // Regression (operator bug 2026-07-06): suppressed session-open markers occupy
  // seqs 1..K but render nothing; a backward page landing on that all-suppressed
  // prefix must NOT return a spuriously-empty page (which stranded the client's
  // load-older floor). The reader walks past it and reports hasMore correctly.
  it("walks past a suppressed session-open marker prefix without a spurious empty page", () => {
    // seqs: 1 model, 2 thinking (both baseline, suppressed), 3..7 real turns.
    writeTranscript([
      snapModel("xai", "grok-4.3"),
      snapThinking("low"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      msg("e3", "e2", "user", "three"),
      msg("e4", "e3", "assistant", "four"),
      msg("e5", "e4", "user", "five"),
    ]);
    // Page back to just after the prefix: range [1..2] is all suppressed, so the
    // reader must walk older — but there is nothing older, so it reports empty +
    // hasMore:false (the terminal "start of history" state) rather than looping.
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 2, before: 3 });
    expect(page.messages).toHaveLength(0);
    expect(page.hasMore).toBe(false);
    expect(page.oldestSeq).toBeNull();
  });

  it("does not lose real older messages that sit below a suppressed marker", () => {
    // A marker between real turns: [msg1, msg2, marker(change), msg3...]. Paging
    // with a small limit must still surface msg1/msg2, never skip them because an
    // intermediate window rendered only the (now-visible) marker.
    writeTranscript([
      snapModel("anthropic", "claude-opus-4-8"),
      snapThinking("low"),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapThinking("high"), // a real change → renders as a divider
      msg("e3", "e2", "user", "three"),
      msg("e4", "e3", "assistant", "four"),
    ]);
    // Walk the whole history in pages of 2 (newest→oldest) and rebuild the full
    // oldest→newest list of real message texts. Each page is oldest-first, so
    // prepend the whole page in order.
    let seen: string[] = [];
    let before: number | undefined;
    for (let i = 0; i < 10; i++) {
      const page = readHistoryPage(SESSION, transcriptPath, { limit: 2, before });
      const pageTexts = page.messages
        .map((m) => (m as { content?: { text?: string }[] }).content?.[0]?.text)
        .filter((t): t is string => typeof t === "string" && !t.startsWith("Effort") && !t.startsWith("Switched"));
      seen = [...pageTexts, ...seen];
      if (!page.hasMore || page.oldestSeq == null) {
        break;
      }
      before = page.oldestSeq;
    }
    expect(seen).toEqual(["one", "two", "three", "four"]);
  });
});

describe("gateway chat history index", () => {
  it("pages backwards on the shared positional sequence", () => {
    writeTranscript([
      msg("one", null, "user", "one"),
      { type: "session_info", note: "not addressable" },
      msg("two", "one", "assistant", "two"),
      {
        type: "compaction",
        id: "compact",
        timestamp: "2026-07-13T10:01:00.000Z",
      },
      msg("three", "compact", "assistant", "three"),
    ]);

    const latest = readHistoryPage(SESSION, transcriptPath, { limit: 2 });
    expect(seqs(latest.messages)).toEqual([3, 4]);
    expect(latest).toMatchObject({ totalCount: 4, oldestSeq: 3, hasMore: true });

    const older = readHistoryPage(SESSION, transcriptPath, {
      limit: 2,
      before: latest.oldestSeq ?? undefined,
    });
    expect(seqs(older.messages)).toEqual([1, 2]);
    expect(older).toMatchObject({ oldestSeq: 1, hasMore: false });
  });

  it("preserves lineage across a certified append and returns only the forward delta", () => {
    writeTranscript([msg("one", null, "user", "one")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 50 });
    const before = transcriptSnapshot();
    const appended = msg("two", "one", "assistant", "two");
    const bytes = Buffer.from(`${JSON.stringify(appended)}\n`, "utf8");
    nodeFs.appendFileSync(transcriptPath, bytes);
    const after = transcriptSnapshot();
    expect(
      publishSessionTranscriptAppend({
        path: transcriptPath,
        from: before,
        to: after,
        byteStart: before.size,
        byteEnd: after.size,
        appendSha256: createHash("sha256").update(bytes).digest("hex"),
        entryId: "two",
        entryType: "message",
      }),
    ).not.toBeNull();

    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      after: initial.latestSeq,
      afterLineage: initial.lineage ?? undefined,
    });
    expect(delta.lineage).toBe(initial.lineage);
    expect(seqs(delta.messages)).toEqual([2]);
    expect(delta).toMatchObject({ throughSeq: 2, latestSeq: 2, resetRequired: false });
    expect(getMessageOffsetIndexCacheStatsForTests().certifiedAppendHits).toBeGreaterThan(0);
  });

  it("rotates lineage and rejects an old cursor after transcript replacement", () => {
    writeTranscript([msg("one", null, "user", "one"), msg("two", "one", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 50 });
    const replacement = nodePath.join(tmpDir, "replacement.jsonl");
    nodeFs.writeFileSync(replacement, `${JSON.stringify(msg("new", null, "user", "replacement"))}\n`, "utf8");
    nodeFs.renameSync(replacement, transcriptPath);

    const delta = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      after: initial.latestSeq,
      afterLineage: initial.lineage ?? undefined,
    });
    expect(delta.lineage).not.toBe(initial.lineage);
    expect(delta).toMatchObject({
      messages: [],
      resetRequired: true,
      resetReason: "history_rewritten",
    });
  });

  it("rejects an old backward cursor after transcript replacement", () => {
    writeTranscript([msg("one", null, "user", "one"), msg("two", "one", "assistant", "two")]);
    const initial = readHistoryPage(SESSION, transcriptPath, { limit: 50 });
    const replacement = nodePath.join(tmpDir, "replacement-backward.jsonl");
    nodeFs.writeFileSync(replacement, `${JSON.stringify(msg("new", null, "user", "replacement"))}\n`, "utf8");
    nodeFs.renameSync(replacement, transcriptPath);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      before: initial.latestSeq + 1,
      beforeLineage: initial.lineage ?? undefined,
    });
    expect(page.lineage).not.toBe(initial.lineage);
    expect(page).toMatchObject({
      messages: [],
      resetRequired: true,
      resetReason: "history_rewritten",
    });
  });

  it("applies a caller-selected byte budget before returning a forward page", () => {
    writeTranscript([
      msg("one", null, "user", "x".repeat(700)),
      msg("two", "one", "assistant", "y".repeat(700)),
      msg("three", "two", "assistant", "z".repeat(700)),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      after: 0,
      maxBytes: 1200,
    });
    expect(page.messages).toHaveLength(1);
    expect(page).toMatchObject({ throughSeq: 1, latestSeq: 3, hasMore: true });
    expect(Buffer.byteLength(JSON.stringify(page.messages), "utf8")).toBeLessThanOrEqual(1200);
  });

  // The chat-open path is a backward page: its byte budget must spend itself on
  // the NEWEST messages and drop the oldest, leaving load-older a cursor.
  it("keeps the newest messages when a byte budget truncates a backward page", () => {
    writeTranscript([
      msg("one", null, "user", "x".repeat(700)),
      msg("two", "one", "assistant", "y".repeat(700)),
      msg("three", "two", "assistant", "z".repeat(700)),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: 1200 });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({ __playerOne: { seq: 3 } });
    expect(page).toMatchObject({ hasMore: true, oldestSeq: 3, latestSeq: 3 });
    expect(Buffer.byteLength(JSON.stringify(page.messages), "utf8")).toBeLessThanOrEqual(1200);
  });

  it("returns a bounded placeholder instead of reading an oversized row body", () => {
    writeTranscript([msg("large", null, "assistant", "x".repeat(CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES + 1024))]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50 });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({
      role: "assistant",
      __playerOne: { seq: 1, truncated: true, reason: "oversized" },
    });
    expect(Buffer.byteLength(JSON.stringify(page.messages), "utf8")).toBeLessThan(
      CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
    );
  });
});

// A chat opens on a backward page under a byte budget (sessions.messages.open).
// A large reply (an HTML demo, a big tool result) can spend that budget on its
// own; the window must still carry the prompt that opened the reply's turn, or
// the chat paints a reply with nothing above it and the prompt pops in when
// load-older pages it a moment later.
describe("gateway chat history index turn-aligned backward windows", () => {
  const TS = "2026-06-01T10:00:00.000Z";
  const toolCall = (id: string, parentId: string, callId: string): Entry => ({
    id,
    parentId,
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "notes.txt" } }],
      timestamp: TS,
    },
  });
  const toolResult = (id: string, parentId: string, callId: string, text: string): Entry => ({
    id,
    parentId,
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: TS,
    },
  });
  // The trailing turn context the runtime writes after the turn's input: a
  // typed system entry, stored as a user row, that is not the prompt.
  const turnContext = (id: string, parentId: string): Entry => ({
    id,
    parentId,
    type: "message",
    message: {
      role: "user",
      content: [{ type: "text", text: "[system] Context for this turn." }],
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "agent-turn-context" },
      timestamp: TS,
    },
  });
  const bigReply = (id: string, parentId: string, size = 4_000): Entry =>
    msg(id, parentId, "assistant", `<!doctype html>${"x".repeat(size)}`);
  // A typed system entry of any type, stored the way the runtime writes one.
  const systemEntry = (id: string, parentId: string, type: string, text: string): Entry => ({
    id,
    parentId,
    type: "message",
    message: {
      role: "user",
      content: [{ type: "text", text: `[system] ${text}` }],
      provenance: { kind: "internal_system" },
      playerOneSystem: { type, severity: "info", forwardToModel: true },
      timestamp: TS,
    },
  });

  /** A byte budget that holds the newest `count` messages and not one more.
   * The reader counts a page as its JSON array, which is what this measures.
   * The slack keeps the newest message whole: a row whose stored line is
   * larger than the page budget is replaced by the oversized placeholder, and
   * the stored line carries a little more than the message. Every row in these
   * transcripts is larger than the slack, so the next older one cannot fit. */
  const BUDGET_SLACK = 120;
  function budgetForNewest(count: number): number {
    const all = readHistoryPage(SESSION, transcriptPath, { limit: 100 }).messages;
    return Buffer.byteLength(JSON.stringify(all.slice(-count)), "utf8") + BUDGET_SLACK;
  }

  it("carries the prompt of the turn the budget cut, past the trailing turn context", () => {
    writeTranscript([
      msg("e1", null, "user", "what did we decide?"),
      msg("e2", "e1", "assistant", "we decided to ship"),
      msg("e3", "e2", "user", "build me a demo page"),
      turnContext("e4", "e3"),
      toolCall("e5", "e4", "call-1"),
      toolResult("e6", "e5", "call-1", "the notes"),
      bigReply("e7", "e6"),
    ]);
    const budget = budgetForNewest(1);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([3, 4, 5, 6, 7]);
    expect(page.messages[0]).toMatchObject({ role: "user", content: [{ text: "build me a demo page" }] });
    expect(page).toMatchObject({ oldestSeq: 3, hasMore: true, throughSeq: 7 });
    const bytes = Buffer.byteLength(JSON.stringify(page.messages), "utf8");
    expect(bytes).toBeGreaterThan(budget);
    expect(bytes).toBeLessThanOrEqual(budget + Math.floor(budget / 2));

    // Load-older continues from exactly where the window starts: no gap, no
    // duplicate, and the earlier turn arrives whole.
    const older = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      before: page.oldestSeq!,
      beforeLineage: page.lineage!,
    });
    expect(seqs(older.messages)).toEqual([1, 2]);
    expect(older).toMatchObject({ oldestSeq: 1, hasMore: false });
    expect([...seqs(older.messages), ...seqs(page.messages)]).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("reports no more history when the turn start is the first row", () => {
    writeTranscript([msg("e1", null, "user", "make a page"), bigReply("e2", "e1")]);
    const budget = budgetForNewest(1);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([1, 2]);
    expect(page).toMatchObject({ oldestSeq: 1, hasMore: false });
  });

  it("stops at a steer sent mid-turn, which is a prompt of its own", () => {
    writeTranscript([
      msg("e1", null, "user", "start"),
      toolCall("e2", "e1", "call-1"),
      {
        id: "s1",
        parentId: "e2",
        type: "custom_message",
        customType: "player-one.mid_turn_message",
        display: false,
        content: "model-only envelope",
        details: { source: "operator", displayText: "make it blue", playerOneTurn: 2 },
        timestamp: TS,
      },
      toolResult("e3", "s1", "call-1", "the notes"),
      bigReply("e4", "e3"),
    ]);
    const budget = budgetForNewest(1);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([3, 4, 5]);
    expect(page.messages[0]).toMatchObject({ role: "user", content: "make it blue" });
    expect(page).toMatchObject({ oldestSeq: 3, hasMore: true });
  });

  // A coordinator chat is mostly callback turns: a job finishes, the chat
  // shows its card, and the agent replies to it. The card is that reply's
  // prompt, so the window stops on it rather than swallowing the turn before.
  it("stops at a callback that opened the turn, not at the prompt before it", () => {
    writeTranscript([
      msg("e1", null, "user", "research the options"),
      msg("e2", "e1", "assistant", "I have started a job for that"),
      systemEntry("e3", "e2", "job-completion", "The research job finished."),
      bigReply("e4", "e3"),
    ]);
    const budget = budgetForNewest(1);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([3, 4]);
    expect(page).toMatchObject({ oldestSeq: 3, hasMore: true });

    const older = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      before: page.oldestSeq!,
      beforeLineage: page.lineage!,
    });
    expect(seqs(older.messages)).toEqual([1, 2]);
    expect(older.hasMore).toBe(false);
  });

  it("keeps the callback card of a reply in a chain of callback turns", () => {
    const entries: Entry[] = [msg("e1", null, "user", "run the five jobs")];
    let parent = "e1";
    for (let job = 1; job <= 5; job += 1) {
      entries.push(systemEntry(`j${job}`, parent, "job-completion", `Job ${job} finished.`));
      entries.push(
        job === 5 ? bigReply(`r${job}`, `j${job}`) : msg(`r${job}`, `j${job}`, "assistant", `job ${job} is done`),
      );
      parent = `r${job}`;
    }
    writeTranscript(entries);
    const budget = budgetForNewest(1);

    // The operator's prompt is ten rows back, out of the allowance; the
    // reply's own card is one row back.
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([10, 11]);
    expect(page).toMatchObject({ oldestSeq: 10, hasMore: true });
  });

  it("passes over typed entries that resume the reply already under way", () => {
    writeTranscript([
      msg("e1", null, "user", "build the site"),
      msg("e2", "e1", "assistant", "running the build"),
      systemEntry("e3", "e2", "exec-event", "The build finished."),
      systemEntry("e4", "e3", "tool-call-recovery", "Retry the rejected tool call."),
      bigReply("e5", "e4"),
    ]);
    const budget = budgetForNewest(1);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([1, 2, 3, 4, 5]);
    expect(page).toMatchObject({ oldestSeq: 1, hasMore: false });
  });

  it("keeps the plain cut when the turn start is more rows back than the allowance", () => {
    const entries: Entry[] = [msg("e1", null, "user", "refactor everything")];
    let parent = "e1";
    for (let call = 1; call <= 6; call += 1) {
      entries.push(toolCall(`c${call}`, parent, `call-${call}`));
      entries.push(toolResult(`r${call}`, `c${call}`, `call-${call}`, `result ${call}`));
      parent = `r${call}`;
    }
    // A reply large enough that the byte allowance would cover every row of
    // the turn, so only the row allowance stops the walk.
    entries.push(bigReply("final", parent, 20_000));
    writeTranscript(entries);
    const budget = budgetForNewest(1);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([14]);
    expect(page).toMatchObject({ oldestSeq: 14, hasMore: true });

    const older = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      before: page.oldestSeq!,
      beforeLineage: page.lineage!,
    });
    expect(seqs(older.messages)).toEqual(Array.from({ length: 13 }, (_, index) => index + 1));
    expect(older.hasMore).toBe(false);
  });

  it("keeps the plain cut when reaching the turn start would overshoot the byte allowance", () => {
    writeTranscript([
      msg("e1", null, "user", "read the big file"),
      toolCall("e2", "e1", "call-1"),
      toolResult("e3", "e2", "call-1", "y".repeat(3_000)),
      bigReply("e4", "e3"),
    ]);
    const budget = budgetForNewest(1);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([4]);
    expect(page).toMatchObject({ oldestSeq: 4, hasMore: true });
    expect(Buffer.byteLength(JSON.stringify(page.messages), "utf8")).toBeLessThanOrEqual(budget);

    const older = readHistoryPage(SESSION, transcriptPath, {
      limit: 50,
      before: page.oldestSeq!,
      beforeLineage: page.lineage!,
    });
    expect(seqs(older.messages)).toEqual([1, 2, 3]);
  });

  it("never reads past the requested range for the turn start", () => {
    writeTranscript([
      msg("e1", null, "user", "make a page"),
      msg("e2", "e1", "assistant", "on it"),
      bigReply("e3", "e2"),
    ]);
    const budget = budgetForNewest(1);

    // `limit: 2` asks for seqs 2..3; the prompt at seq 1 lies outside it.
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 2, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([3]);
    expect(page).toMatchObject({ oldestSeq: 3, hasMore: true });
  });

  it("never passes the server's own history frame ceiling", () => {
    writeTranscript([msg("e1", null, "user", "make a page"), bigReply("e2", "e1")]);
    const ceiling = budgetForNewest(1);
    __setMaxChatHistoryMessagesBytesForTest(ceiling);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50 });
    expect(seqs(page.messages)).toEqual([2]);
    expect(page).toMatchObject({ oldestSeq: 2, hasMore: true });
    expect(Buffer.byteLength(JSON.stringify(page.messages), "utf8")).toBeLessThanOrEqual(ceiling);
  });

  it("leaves forward pages to their plain byte cut", () => {
    writeTranscript([msg("e1", null, "user", "make a page"), bigReply("e2", "e1"), msg("e3", "e2", "user", "thanks")]);
    const all = readHistoryPage(SESSION, transcriptPath, { limit: 100 }).messages;
    const budget = Buffer.byteLength(JSON.stringify(all.slice(0, 2)), "utf8");

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, after: 0, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([1, 2]);
    expect(page).toMatchObject({ throughSeq: 2, hasMore: true });
  });
});

// A session opens with model and effort markers that render nothing. A window
// whose oldest row is the first prompt must not report more history for them:
// the client would fetch a page that comes back empty, and the chat holds its
// reveal until it does.
describe("gateway chat history index: nothing renders below the window", () => {
  const TS = "2026-06-01T10:00:00.000Z";
  const piModel = (provider: string, modelId: string): Entry => ({
    type: "model_change",
    provider,
    modelId,
    timestamp: TS,
  });
  const piThinking = (thinkingLevel: string): Entry => ({
    type: "thinking_level_change",
    thinkingLevel,
    timestamp: TS,
  });
  const snapModel = (provider: string, modelId: string, pad?: string): Entry => ({
    type: "custom",
    customType: "model-snapshot",
    data: { timestamp: 1748772000000, provider, modelApi: "x", modelId, ...(pad ? { pad } : {}) },
  });
  const snapThinking = (thinkingLevel: string): Entry => ({
    type: "custom",
    customType: "thinking-snapshot",
    data: { timestamp: 1748772000000, thinkingLevel },
  });
  /** The session-open prefix as the runner writes it: the session's own
   * overrides, then the first run's snapshots of the same values. */
  const openPrefix = (): Entry[] => [
    piModel("xai", "grok-4.3"),
    piThinking("low"),
    snapModel("xai", "grok-4.3"),
    snapThinking("low"),
  ];
  const olderFrom = (page: { oldestSeq: number | null; lineage?: string | null }, limit = 50) =>
    readHistoryPage(SESSION, transcriptPath, {
      limit,
      before: page.oldestSeq!,
      beforeLineage: page.lineage ?? undefined,
    });

  it("reports no more history when only the marker prefix lies below the first prompt", () => {
    writeTranscript([
      ...openPrefix(),
      msg("e1", null, "user", "one"), //       seq 5
      msg("e2", "e1", "assistant", "two"), //  seq 6
      msg("e3", "e2", "user", "three"), //     seq 7
      msg("e4", "e3", "assistant", "four"), // seq 8
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 4 });
    expect(seqs(page.messages)).toEqual([5, 6, 7, 8]);
    expect(page).toMatchObject({ oldestSeq: 5, hasMore: false, throughSeq: 8 });

    // Load-older from the window agrees: nothing renders below it.
    const older = olderFrom(page);
    expect(older.messages).toEqual([]);
    expect(older).toMatchObject({ oldestSeq: null, hasMore: false });
  });

  it("reports no more history when the turn alignment reaches the first prompt", () => {
    writeTranscript([
      ...openPrefix(),
      msg("e1", null, "user", "make a page"), //                              seq 5
      msg("e2", "e1", "assistant", `<!doctype html>${"x".repeat(4_000)}`), // seq 6
    ]);
    const all = readHistoryPage(SESSION, transcriptPath, { limit: 100 }).messages;
    const budget = Buffer.byteLength(JSON.stringify(all.slice(-1)), "utf8") + 120;

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 50, maxBytes: budget });
    expect(seqs(page.messages)).toEqual([5, 6]);
    expect(page).toMatchObject({ oldestSeq: 5, hasMore: false });
    expect(olderFrom(page)).toMatchObject({ messages: [], hasMore: false });
  });

  it("keeps more history when one older row renders", () => {
    writeTranscript([
      ...openPrefix(),
      msg("e1", null, "user", "earlier"), //  seq 5
      msg("e2", "e1", "user", "now"), //      seq 6
      msg("e3", "e2", "assistant", "ok"), //  seq 7
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 2 });
    expect(seqs(page.messages)).toEqual([6, 7]);
    expect(page).toMatchObject({ oldestSeq: 6, hasMore: true });

    // The load-older page that row arrives on has only the prefix below it.
    const older = olderFrom(page, 1);
    expect(seqs(older.messages)).toEqual([5]);
    expect(older).toMatchObject({ oldestSeq: 5, hasMore: false });
  });

  it("keeps more history when the rows below pass the row allowance", () => {
    const markers = Array.from({ length: NOTHING_BELOW_MAX_ROWS + 1 }, () => snapModel("xai", "grok-4.3"));
    writeTranscript([...markers, msg("e1", null, "user", "one"), msg("e2", "e1", "assistant", "two")]);
    const promptSeq = NOTHING_BELOW_MAX_ROWS + 2;

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 2 });
    expect(seqs(page.messages)).toEqual([promptSeq, promptSeq + 1]);
    expect(page).toMatchObject({ oldestSeq: promptSeq, hasMore: true });

    // As before the check existed: load-older walks the markers to an empty page.
    expect(olderFrom(page)).toMatchObject({ messages: [], hasMore: false });
  });

  it("keeps more history when the rows below pass the byte allowance", () => {
    const pad = "p".repeat(Math.ceil(NOTHING_BELOW_MAX_BYTES / 2));
    writeTranscript([
      snapModel("xai", "grok-4.3", pad),
      snapModel("xai", "grok-4.3", pad),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 2 });
    expect(seqs(page.messages)).toEqual([3, 4]);
    expect(page).toMatchObject({ oldestSeq: 3, hasMore: true });
    expect(olderFrom(page)).toMatchObject({ messages: [], hasMore: false });
  });

  it("leaves an entry window to its plain range", () => {
    writeTranscript([
      ...openPrefix(),
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      msg("e3", "e2", "user", "three"),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, {
      limit: 3,
      sessionKey: "agent:main:main",
      aroundEntryId: "e2",
      aroundTs: Date.parse(TS),
    });
    expect(seqs(page.messages)).toEqual([5, 6, 7]);
    expect(page.hasMore).toBe(true);
  });
});

describe("gateway chat history usage ledger", () => {
  it("derives cumulative assistant usage and resets it after compaction", () => {
    writeTranscript([
      sessionHeader(1),
      msg("u1", null, "user", "first prompt"),
      assistantWithUsage("a1", "u1", "first reply", {
        input: 100,
        output: 20,
        cacheRead: 300,
        cacheWrite: 40,
      }),
      msg("u2", "a1", "user", "second prompt"),
      assistantWithUsage("a2", "u2", "second reply", {
        input: 10,
        output: 5,
        cacheRead: 20,
        cacheWrite: 0,
      }),
      {
        type: "compaction",
        id: "compact",
        timestamp: "2026-07-15T10:05:00.000Z",
      },
      assistantWithUsage("a3", "compact", "after compaction", {
        input: 7,
        output: 3,
        cacheRead: 11,
        cacheWrite: 2,
      }),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const ledgers = page.messages
      .filter((message) => (message as { role?: string }).role === "assistant")
      .map((message) => (message as { __playerOne?: { usageLedger?: unknown } }).__playerOne?.usageLedger);

    expect(page.playerOneSessionVersion).toBe(1);
    expect(ledgers).toEqual([
      {
        version: 1,
        epoch: 0,
        sinceCompaction: { input: 100, output: 20, cacheRead: 300, cacheWrite: 40 },
      },
      {
        version: 1,
        epoch: 0,
        sinceCompaction: { input: 110, output: 25, cacheRead: 320, cacheWrite: 40 },
      },
      {
        version: 1,
        epoch: 1,
        sinceCompaction: { input: 7, output: 3, cacheRead: 11, cacheWrite: 2 },
      },
    ]);
  });

  // A coding harness's last reply row of a turn carries the turn's usage in a field of its own, since its `usage` is none
  // (`sessions/harness-turn-usage.ts`); the footer's ledger counts it, once, and not what a malformed field says.
  it("counts a harness turn's usage field in the ledger, and ignores one that is not a token count", () => {
    const harnessRow = (id: string, parentId: string, field: unknown) => {
      const entry = assistantWithUsage(id, parentId, "done", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      (entry.message as Record<string, unknown>).harnessTurnUsage = field;
      return entry;
    };
    writeTranscript([
      sessionHeader(1),
      msg("u1", null, "user", "first prompt"),
      harnessRow("a1", "u1", { calls: 3, input: 500, output: 70, cacheRead: 9000, cacheWrite: 10, costUsd: 0.2 }),
      msg("u2", "a1", "user", "second prompt"),
      harnessRow("a2", "u2", { calls: 1, input: "many", output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0 }),
      msg("u3", "a2", "user", "third prompt"),
      harnessRow("a3", "u3", { calls: 1, input: -4, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0 }),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const ledgers = page.messages
      .filter((message) => (message as { role?: string }).role === "assistant")
      .map((message) => (message as { __playerOne?: { usageLedger?: unknown } }).__playerOne?.usageLedger);

    expect(ledgers).toEqual([
      { version: 1, epoch: 0, sinceCompaction: { input: 500, output: 70, cacheRead: 9000, cacheWrite: 10 } },
      { version: 1, epoch: 0, sinceCompaction: { input: 500, output: 70, cacheRead: 9000, cacheWrite: 10 } },
      { version: 1, epoch: 0, sinceCompaction: { input: 500, output: 70, cacheRead: 9000, cacheWrite: 10 } },
    ]);
  });

  it("uses first-class SessionEntry metadata when a Pi header cannot carry the marker", () => {
    writeTranscript([
      sessionHeader(),
      assistantWithUsage("a1", null, "reply", {
        input: 12,
        output: 4,
        cacheRead: 30,
        cacheWrite: 2,
      }),
    ]);

    const legacyRead = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(legacyRead).not.toHaveProperty("playerOneSessionVersion");

    const supportedRead = readHistoryPage(SESSION, transcriptPath, {
      limit: 100,
      playerOneSessionVersion: 1,
    });
    expect(supportedRead.playerOneSessionVersion).toBe(1);
    expect(supportedRead.messages[0]).toMatchObject({
      __playerOne: {
        usageLedger: {
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 12, output: 4, cacheRead: 30, cacheWrite: 2 },
        },
      },
    });
  });

  it("leaves legacy transcripts unannotated even when assistant usage exists", () => {
    writeTranscript([
      sessionHeader(),
      assistantWithUsage("a1", null, "legacy reply", {
        input: 12,
        output: 4,
        cacheRead: 30,
        cacheWrite: 2,
      }),
    ]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const assistant = page.messages[0] as { __playerOne?: Record<string, unknown> };
    expect(page).not.toHaveProperty("playerOneSessionVersion");
    expect(assistant.__playerOne).not.toHaveProperty("usageLedger");
  });

  it("keeps OpenAI-compatible cached tokens exclusive from uncached input", () => {
    const assistant = msg("a1", null, "assistant", "reply");
    (assistant.message as Record<string, unknown>).usage = {
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 60 },
    };
    writeTranscript([sessionHeader(1), assistant]);

    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    expect(page.messages[0]).toMatchObject({
      __playerOne: {
        usageLedger: {
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 40, output: 10, cacheRead: 60, cacheWrite: 0 },
        },
      },
    });
  });

  it("produces the same cumulative snapshot after certified append and full rebuild", () => {
    writeTranscript([
      sessionHeader(1),
      assistantWithUsage("a1", null, "first reply", {
        input: 20,
        output: 6,
        cacheRead: 50,
        cacheWrite: 3,
      }),
    ]);
    readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    appendWithCertificate(
      assistantWithUsage("a2", "a1", "second reply", {
        input: 8,
        output: 2,
        cacheRead: 12,
        cacheWrite: 1,
      }),
      1,
    );

    const appended = readHistoryPage(SESSION, transcriptPath, { limit: 1 });
    const appendedLedger = (appended.messages[0] as { __playerOne?: { usageLedger?: unknown } }).__playerOne
      ?.usageLedger;
    expect(appendedLedger).toEqual({
      version: 1,
      epoch: 0,
      sinceCompaction: { input: 28, output: 8, cacheRead: 62, cacheWrite: 4 },
    });

    appendWithCertificate(
      {
        type: "compaction",
        id: "compact",
        timestamp: "2026-07-15T10:05:00.000Z",
      },
      2,
    );
    appendWithCertificate(
      assistantWithUsage("a3", "compact", "post-compaction reply", {
        input: 5,
        output: 1,
        cacheRead: 9,
        cacheWrite: 0,
      }),
      3,
    );
    const appendedAfterCompaction = readHistoryPage(SESSION, transcriptPath, { limit: 1 });
    const appendedAfterCompactionLedger = (
      appendedAfterCompaction.messages[0] as { __playerOne?: { usageLedger?: unknown } }
    ).__playerOne?.usageLedger;
    expect(appendedAfterCompactionLedger).toEqual({
      version: 1,
      epoch: 1,
      sinceCompaction: { input: 5, output: 1, cacheRead: 9, cacheWrite: 0 },
    });

    dropIndex(SESSION);
    const rebuilt = readHistoryPage(SESSION, transcriptPath, { limit: 1 });
    expect((rebuilt.messages[0] as { __playerOne?: { usageLedger?: unknown } }).__playerOne?.usageLedger).toEqual(
      appendedAfterCompactionLedger,
    );
  });
});

describe("gateway chat history index bounded sample-v1 cold prefix proof", () => {
  function clearRuntimeCache(): void {
    delete (globalThis as { __playerOneGatewayMessageOffsetRuntimeCache?: unknown })
      .__playerOneGatewayMessageOffsetRuntimeCache;
  }

  function writeLargeSessionTranscript(filePath: string, messageCount: number, payloadBytes = 2_100): number {
    const pad = "a".repeat(payloadBytes);
    const fd = nodeFs.openSync(filePath, "w");
    try {
      nodeFs.writeSync(
        fd,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: SESSION,
          timestamp: "2026-12-17T10:00:00.000Z",
          playerOneSessionVersion: 1,
        })}\n`,
      );
      const chunks: string[] = [];
      let buffered = 0;
      const flush = () => {
        if (chunks.length > 0) {
          nodeFs.writeSync(fd, chunks.join(""));
          chunks.length = 0;
          buffered = 0;
        }
      };
      for (let i = 1; i <= messageCount; i += 1) {
        const line = `${JSON.stringify({
          id: `large-${i}`,
          parentId: i === 1 ? null : `large-${i - 1}`,
          type: "message",
          message: {
            role: i % 2 === 1 ? "user" : "assistant",
            content: [{ type: "text", text: `line-${i}:${pad}` }],
            timestamp: new Date(1_765_256_400_000 + i * 1_000).toISOString(),
          },
        })}\n`;
        chunks.push(line);
        buffered += line.length;
        if (buffered >= 1024 * 1024) {
          flush();
        }
      }
      flush();
    } finally {
      nodeFs.closeSync(fd);
    }
    return nodeFs.statSync(filePath).size;
  }

  function spyAsyncReadBytes(targetPath: string): { getBytesRead: () => number; restore: () => void } {
    const resolvedTarget = nodePath.resolve(targetPath);
    let bytesRead = 0;
    const origOpen = nodeFs.promises.open;
    const spy = vi.spyOn(nodeFs.promises, "open").mockImplementation(async (p, ...rest) => {
      const handle = await origOpen(p, ...(rest as [number?, number?]));
      if (typeof p === "string" && nodePath.resolve(p) === resolvedTarget) {
        const origRead = handle.read.bind(handle);
        handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
          const result = await origRead(...readArgs);
          bytesRead += result.bytesRead;
          return result;
        }) as typeof handle.read;
      }
      return handle;
    });
    return {
      getBytesRead: () => bytesRead,
      restore: () => spy.mockRestore(),
    };
  }

  it("reads at most 64 KiB on a cold-restart append to a 10 MB+ indexed transcript while preserving lineage", async () => {
    const messageCount = 5_000;
    const initialSize = writeLargeSessionTranscript(transcriptPath, messageCount, 2_100);
    expect(initialSize).toBeGreaterThan(10 * 1024 * 1024);

    const initial = await readHistoryPageAsync(SESSION, transcriptPath, { limit: 5 });
    expect(initial.lineage).toBeTruthy();
    expect(initial.totalCount).toBe(messageCount);

    const stored = getPlayerOneDb()
      .prepare(`SELECT prefixDigest FROM chat_history_index WHERE sessionId = ?`)
      .get(SESSION) as { prefixDigest: string };
    expect(stored.prefixDigest).toMatch(/^sample-v1:[0-9a-f]{64}:[0-9a-f]{64}$/u);

    clearRuntimeCache();
    const appendedLine = `${JSON.stringify(msg("post-restart-1", `large-${messageCount}`, "user", "after cold restart"))}\n`;
    nodeFs.appendFileSync(transcriptPath, appendedLine, "utf8");

    const readSpy = spyAsyncReadBytes(transcriptPath);
    try {
      const delta = await readHistoryPageAsync(SESSION, transcriptPath, {
        limit: 5,
        after: initial.latestSeq,
        afterLineage: initial.lineage!,
      });
      expect(delta.lineage).toBe(initial.lineage);
      expect(delta.resetRequired).toBe(false);
      expect(delta.totalCount).toBe(messageCount + 1);
      expect(seqs(delta.messages)).toEqual([messageCount + 1]);
      expect(readSpy.getBytesRead()).toBeLessThanOrEqual(64 * 1024);
    } finally {
      readSpy.restore();
    }
  }, 30_000);

  it("rotates lineage when head 4 KiB, boundary-tail 4 KiB, or stored tailChecksum is tampered before an append", async () => {
    const messageCount = 40;
    const initialSize = writeLargeSessionTranscript(transcriptPath, messageCount, 2_100);
    expect(initialSize).toBeGreaterThan(80 * 1024);

    // 1. Tamper inside head 4 KiB + append.
    const initialHead = await readHistoryPageAsync("tamper-head", transcriptPath, { limit: 5 });
    clearRuntimeCache();
    const headFd = nodeFs.openSync(transcriptPath, "r+");
    try {
      nodeFs.writeSync(headFd, Buffer.from("Z"), 0, 1, 512);
    } finally {
      nodeFs.closeSync(headFd);
    }
    nodeFs.appendFileSync(
      transcriptPath,
      `${JSON.stringify(msg("after-head-tamper", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    const headReset = await readHistoryPageAsync("tamper-head", transcriptPath, {
      limit: 5,
      after: initialHead.latestSeq,
      afterLineage: initialHead.lineage!,
    });
    expect(headReset.resetRequired).toBe(true);
    expect(headReset.resetReason).toBe("history_rewritten");
    expect(headReset.lineage).not.toBe(initialHead.lineage);

    // 2. Tamper inside boundary-tail 4 KiB strictly BEFORE the last indexed line's
    //    byteStart so tailChecksum stays valid and only tailSha256 catches it.
    const tailPath = nodePath.join(tmpDir, "tamper-tail.jsonl");
    const tailInitialSize = writeLargeSessionTranscript(tailPath, messageCount, 2_100);
    const initialTail = await readHistoryPageAsync("tamper-tail", tailPath, { limit: 5 });
    const lastTailOffset = getPlayerOneDb()
      .prepare(`SELECT byteStart FROM chat_history_offsets WHERE sessionId = ? AND seq = ?`)
      .get("tamper-tail", messageCount) as { byteStart: number };
    const tailTamperOffset = tailInitialSize - 3_500;
    expect(tailTamperOffset).toBeGreaterThanOrEqual(tailInitialSize - 4096);
    expect(tailTamperOffset).toBeLessThan(lastTailOffset.byteStart);
    clearRuntimeCache();
    const tailFd = nodeFs.openSync(tailPath, "r+");
    try {
      nodeFs.writeSync(tailFd, Buffer.from("Q"), 0, 1, tailTamperOffset);
    } finally {
      nodeFs.closeSync(tailFd);
    }
    nodeFs.appendFileSync(
      tailPath,
      `${JSON.stringify(msg("after-tail-tamper", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    const tailReset = await readHistoryPageAsync("tamper-tail", tailPath, {
      limit: 5,
      after: initialTail.latestSeq,
      afterLineage: initialTail.lineage!,
    });
    expect(tailReset.resetRequired).toBe(true);
    expect(tailReset.resetReason).toBe("history_rewritten");
    expect(tailReset.lineage).not.toBe(initialTail.lineage);

    // 3. Tamper stored tailChecksum + append.
    const checksumPath = nodePath.join(tmpDir, "tamper-checksum.jsonl");
    writeLargeSessionTranscript(checksumPath, messageCount, 2_100);
    const initialChecksum = await readHistoryPageAsync("tamper-checksum", checksumPath, { limit: 5 });
    clearRuntimeCache();
    getPlayerOneDb()
      .prepare(`UPDATE chat_history_index SET tailChecksum = ? WHERE sessionId = ?`)
      .run("0".repeat(40), "tamper-checksum");
    nodeFs.appendFileSync(
      checksumPath,
      `${JSON.stringify(msg("after-checksum-tamper", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    const checksumReset = await readHistoryPageAsync("tamper-checksum", checksumPath, {
      limit: 5,
      after: initialChecksum.latestSeq,
      afterLineage: initialChecksum.lineage!,
    });
    expect(checksumReset.resetRequired).toBe(true);
    expect(checksumReset.resetReason).toBe("history_rewritten");
    expect(checksumReset.lineage).not.toBe(initialChecksum.lineage);

    // 4. Inode replacement with identical content + append rotates lineage.
    const replacePath = nodePath.join(tmpDir, "tamper-inode.jsonl");
    writeLargeSessionTranscript(replacePath, messageCount, 2_100);
    const initialReplace = await readHistoryPageAsync("tamper-inode", replacePath, { limit: 5 });
    clearRuntimeCache();
    const swappedPath = nodePath.join(tmpDir, "tamper-inode-new.jsonl");
    nodeFs.copyFileSync(replacePath, swappedPath);
    nodeFs.appendFileSync(
      swappedPath,
      `${JSON.stringify(msg("after-inode-swap", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    nodeFs.renameSync(swappedPath, replacePath);
    const replaceReset = await readHistoryPageAsync("tamper-inode", replacePath, {
      limit: 5,
      after: initialReplace.latestSeq,
      afterLineage: initialReplace.lineage!,
    });
    expect(replaceReset.resetRequired).toBe(true);
    expect(replaceReset.resetReason).toBe("history_rewritten");
    expect(replaceReset.lineage).not.toBe(initialReplace.lineage);

    // 5. Synchronous appendExtend (`readHistoryPage` / `verifySampleV1PrefixSync`)
    //    also catches head 4 KiB and boundary-tail 4 KiB (before last item) tampers.
    const syncHeadPath = nodePath.join(tmpDir, "tamper-sync-head.jsonl");
    writeLargeSessionTranscript(syncHeadPath, messageCount, 2_100);
    const initialSyncHead = readHistoryPage("tamper-sync-head", syncHeadPath, { limit: 5 });
    clearRuntimeCache();
    const syncHeadFd = nodeFs.openSync(syncHeadPath, "r+");
    try {
      nodeFs.writeSync(syncHeadFd, Buffer.from("Z"), 0, 1, 512);
    } finally {
      nodeFs.closeSync(syncHeadFd);
    }
    nodeFs.appendFileSync(
      syncHeadPath,
      `${JSON.stringify(msg("after-sync-head-tamper", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    const syncHeadReset = readHistoryPage("tamper-sync-head", syncHeadPath, {
      limit: 5,
      after: initialSyncHead.latestSeq,
      afterLineage: initialSyncHead.lineage!,
    });
    expect(syncHeadReset.resetRequired).toBe(true);
    expect(syncHeadReset.resetReason).toBe("history_rewritten");
    expect(syncHeadReset.lineage).not.toBe(initialSyncHead.lineage);

    const syncTailPath = nodePath.join(tmpDir, "tamper-sync-tail.jsonl");
    const syncTailSize = writeLargeSessionTranscript(syncTailPath, messageCount, 2_100);
    const initialSyncTail = readHistoryPage("tamper-sync-tail", syncTailPath, { limit: 5 });
    const lastSyncTailOffset = getPlayerOneDb()
      .prepare(`SELECT byteStart FROM chat_history_offsets WHERE sessionId = ? AND seq = ?`)
      .get("tamper-sync-tail", messageCount) as { byteStart: number };
    const syncTailTamperOffset = syncTailSize - 3_500;
    expect(syncTailTamperOffset).toBeGreaterThanOrEqual(syncTailSize - 4096);
    expect(syncTailTamperOffset).toBeLessThan(lastSyncTailOffset.byteStart);
    clearRuntimeCache();
    const syncTailFd = nodeFs.openSync(syncTailPath, "r+");
    try {
      nodeFs.writeSync(syncTailFd, Buffer.from("Q"), 0, 1, syncTailTamperOffset);
    } finally {
      nodeFs.closeSync(syncTailFd);
    }
    nodeFs.appendFileSync(
      syncTailPath,
      `${JSON.stringify(msg("after-sync-tail-tamper", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    const syncTailReset = readHistoryPage("tamper-sync-tail", syncTailPath, {
      limit: 5,
      after: initialSyncTail.latestSeq,
      afterLineage: initialSyncTail.lineage!,
    });
    expect(syncTailReset.resetRequired).toBe(true);
    expect(syncTailReset.resetReason).toBe("history_rewritten");
    expect(syncTailReset.lineage).not.toBe(initialSyncTail.lineage);
  }, 30_000);

  it("pins the sample-v1 trade: same-length interior edit + append keeps lineage, length-changing interior edit + append rotates it", async () => {
    const messageCount = 20;

    // 1. Same-length external edit strictly inside (4 KiB .. size - 4 KiB) + append
    //    preserves head 4 KiB, boundary-tail 4 KiB, tailChecksum, and inode -> keeps lineage.
    const sameLenPath = nodePath.join(tmpDir, "interior-same-len.jsonl");
    const sameLenSize = writeLargeSessionTranscript(sameLenPath, messageCount, 2_100);
    expect(sameLenSize).toBeGreaterThan(20 * 1024);
    const initialSameLen = await readHistoryPageAsync("interior-same-len", sameLenPath, { limit: 5 });
    const interiorOffset = 10_000;
    expect(interiorOffset).toBeGreaterThan(4096);
    expect(interiorOffset).toBeLessThan(sameLenSize - 4096);

    clearRuntimeCache();
    const sameLenFd = nodeFs.openSync(sameLenPath, "r+");
    try {
      nodeFs.writeSync(sameLenFd, Buffer.from("b"), 0, 1, interiorOffset);
    } finally {
      nodeFs.closeSync(sameLenFd);
    }
    nodeFs.appendFileSync(
      sameLenPath,
      `${JSON.stringify(msg("after-same-len-edit", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    const sameLenResult = await readHistoryPageAsync("interior-same-len", sameLenPath, {
      limit: 5,
      after: initialSameLen.latestSeq,
      afterLineage: initialSameLen.lineage!,
    });
    expect(sameLenResult.resetRequired).toBe(false);
    expect(sameLenResult.lineage).toBe(initialSameLen.lineage);

    // 2. Length-changing external edit strictly inside (4 KiB .. size - 4 KiB) on the
    //    same inode + append shifts the boundary at initialSize -> boundary-tail 4 KiB
    //    sample catches it and rotates lineage.
    const shiftedPath = nodePath.join(tmpDir, "interior-shifted.jsonl");
    const shiftedInitialSize = writeLargeSessionTranscript(shiftedPath, messageCount, 2_100);
    const initialShifted = await readHistoryPageAsync("interior-shifted", shiftedPath, { limit: 5 });
    const beforeIno = nodeFs.statSync(shiftedPath, { bigint: true }).ino;

    clearRuntimeCache();
    const originalBytes = nodeFs.readFileSync(shiftedPath);
    const appendedBytes = Buffer.from(
      `${JSON.stringify(msg("after-shifted-edit", `large-${messageCount}`, "user", "next"))}\n`,
      "utf8",
    );
    // Insert 1 extra 'a' byte inside the interior message payload, keeping JSON valid
    // and keeping the same inode while shifting every byte at and past interiorOffset.
    const shiftedBytes = Buffer.concat([
      originalBytes.subarray(0, interiorOffset),
      Buffer.from("a"),
      originalBytes.subarray(interiorOffset),
      appendedBytes,
    ]);
    const shiftedFd = nodeFs.openSync(shiftedPath, "r+");
    try {
      nodeFs.writeSync(shiftedFd, shiftedBytes, 0, shiftedBytes.length, 0);
      nodeFs.ftruncateSync(shiftedFd, shiftedBytes.length);
    } finally {
      nodeFs.closeSync(shiftedFd);
    }
    expect(nodeFs.statSync(shiftedPath, { bigint: true }).ino).toBe(beforeIno);
    expect(nodeFs.statSync(shiftedPath).size).toBeGreaterThan(shiftedInitialSize);

    const shiftedResult = await readHistoryPageAsync("interior-shifted", shiftedPath, {
      limit: 5,
      after: initialShifted.latestSeq,
      afterLineage: initialShifted.lineage!,
    });
    expect(shiftedResult.resetRequired).toBe(true);
    expect(shiftedResult.resetReason).toBe("history_rewritten");
    expect(shiftedResult.lineage).not.toBe(initialShifted.lineage);
  }, 30_000);

  it("proves a legacy 64-hex prefixDigest once, upgrades it to sample-v1, and bounds the next cold restart to <= 64 KiB", async () => {
    const messageCount = 5_000;
    const initialSize = writeLargeSessionTranscript(transcriptPath, messageCount, 2_100);
    expect(initialSize).toBeGreaterThan(10 * 1024 * 1024);

    const initial = await readHistoryPageAsync(SESSION, transcriptPath, { limit: 5 });
    const legacyDigest = createHash("sha256").update(nodeFs.readFileSync(transcriptPath)).digest("hex");
    getPlayerOneDb()
      .prepare(`UPDATE chat_history_index SET prefixDigest = ? WHERE sessionId = ?`)
      .run(legacyDigest, SESSION);

    // First cold restart against legacy 64-hex row: full proof once, upgrades to sample-v1.
    clearRuntimeCache();
    nodeFs.appendFileSync(
      transcriptPath,
      `${JSON.stringify(msg("legacy-upgrade-1", `large-${messageCount}`, "user", "first after legacy"))}\n`,
      "utf8",
    );
    const statsBeforeLegacy = getMessageOffsetIndexCacheStatsForTests();
    const upgraded = await readHistoryPageAsync(SESSION, transcriptPath, {
      limit: 5,
      after: initial.latestSeq,
      afterLineage: initial.lineage!,
    });
    const statsAfterLegacy = getMessageOffsetIndexCacheStatsForTests();

    expect(upgraded.lineage).toBe(initial.lineage);
    expect(upgraded.resetRequired).toBe(false);
    expect(upgraded.totalCount).toBe(messageCount + 1);
    expect(statsAfterLegacy.fallbackPrefixBytesHashed - statsBeforeLegacy.fallbackPrefixBytesHashed).toBe(initialSize);

    const upgradedRow = getPlayerOneDb()
      .prepare(`SELECT prefixDigest FROM chat_history_index WHERE sessionId = ?`)
      .get(SESSION) as { prefixDigest: string };
    expect(upgradedRow.prefixDigest).toMatch(/^sample-v1:[0-9a-f]{64}:[0-9a-f]{64}$/u);

    // Second cold restart: now sample-v1, reads <= 64 KiB.
    clearRuntimeCache();
    nodeFs.appendFileSync(
      transcriptPath,
      `${JSON.stringify(msg("legacy-upgrade-2", "legacy-upgrade-1", "assistant", "second after upgrade"))}\n`,
      "utf8",
    );
    const readSpy = spyAsyncReadBytes(transcriptPath);
    try {
      const second = await readHistoryPageAsync(SESSION, transcriptPath, {
        limit: 5,
        after: upgraded.latestSeq,
        afterLineage: upgraded.lineage!,
      });
      expect(second.lineage).toBe(initial.lineage);
      expect(second.resetRequired).toBe(false);
      expect(second.totalCount).toBe(messageCount + 2);
      expect(seqs(second.messages)).toEqual([messageCount + 2]);
      expect(readSpy.getBytesRead()).toBeLessThanOrEqual(64 * 1024);
    } finally {
      readSpy.restore();
    }
  }, 30_000);
});
