import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sweep's only observable output is a log line, so the logger is the seam.
// Mocked rather than asserted through console/file settings, which vary by
// environment and would make this test pass or fail for the wrong reason.
const { sweepLog } = vi.hoisted(() => ({ sweepLog: { info: vi.fn() } }));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: (subsystem: string) => ({
    subsystem,
    isEnabled: () => true,
    trace: vi.fn(),
    debug: vi.fn(),
    info: sweepLog.info,
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import {
  dropIndex,
  pruneMissingChatHistoryIndexesForTests,
  readHistoryPage,
} from "./chat-history-index.js";
import { archiveFileOnDisk as archiveSessionFile } from "./session-archive.fs.js";
import { archiveFileOnDisk as archiveGatewaySessionFile } from "./session-utils.fs.js";

let tmpDir: string;
let transcriptPath: string;

function message(index: number): Record<string, unknown> {
  return {
    id: `message-${index}`,
    parentId: index > 1 ? `message-${index - 1}` : null,
    type: "message",
    message: { role: index % 2 === 0 ? "assistant" : "user", content: `message ${index}` },
  };
}

function writeTranscript(count: number, filePath = transcriptPath): void {
  const content = Array.from({ length: count }, (_, index) => JSON.stringify(message(index + 1)));
  fs.writeFileSync(filePath, `${content.join("\n")}\n`, "utf8");
}

function indexedRowCount(table: "chat_history_index" | "chat_history_offsets", sessionId: string) {
  const row = getEasyDb()
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE sessionId = ?`)
    .get(sessionId) as { count: number };
  return Number(row.count);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-history-guards-"));
  transcriptPath = path.join(tmpDir, "transcript.jsonl");
  setEasyDbPathForTests(path.join(tmpDir, "easy.db"));
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("chat history index guards", () => {
  it("caps direct core callers at 1000 offset rows", () => {
    writeTranscript(1105);

    const page = readHistoryPage("limit-guard", transcriptPath, { limit: 10_000 });

    expect(page.messages).toHaveLength(1000);
    expect(page.hasMore).toBe(true);
    expect(page.oldestSeq).toBe(106);
    expect((page.messages.at(-1) as { __openclaw?: { seq?: number } }).__openclaw?.seq).toBe(1105);
  });

  it("rebuilds an exact-snapshot header when an offset row is missing", () => {
    writeTranscript(3);
    readHistoryPage("partial-index", transcriptPath, { limit: 50 });
    getEasyDb()
      .prepare(`DELETE FROM chat_history_offsets WHERE sessionId = ? AND seq = ?`)
      .run("partial-index", 2);

    const page = readHistoryPage("partial-index", transcriptPath, { limit: 50 });

    expect(page.messages).toHaveLength(3);
    expect(indexedRowCount("chat_history_offsets", "partial-index")).toBe(3);
  });

  it("rolls back both cache deletes if the header delete fails", () => {
    writeTranscript(2);
    readHistoryPage("atomic-drop", transcriptPath, { limit: 50 });
    getEasyDb().exec(`
      CREATE TRIGGER fail_chat_history_header_delete
      BEFORE DELETE ON chat_history_index
      BEGIN
        SELECT RAISE(ABORT, 'forced header delete failure');
      END;
    `);

    expect(() => dropIndex("atomic-drop")).toThrow(/forced header delete failure/);
    expect(indexedRowCount("chat_history_index", "atomic-drop")).toBe(1);
    expect(indexedRowCount("chat_history_offsets", "atomic-drop")).toBe(2);
  });

  it.each([
    ["session lifecycle archive", archiveSessionFile],
    ["gateway compact archive", archiveGatewaySessionFile],
  ])("invalidates rows at the file mutation source: %s", (_name, archive) => {
    writeTranscript(2);
    readHistoryPage("archived-session", transcriptPath, { limit: 50 });

    archive(transcriptPath, "reset");

    expect(indexedRowCount("chat_history_index", "archived-session")).toBe(0);
    expect(indexedRowCount("chat_history_offsets", "archived-session")).toBe(0);
  });

  it("bounded maintenance removes rows for an externally removed transcript", () => {
    writeTranscript(2);
    readHistoryPage("external-removal", transcriptPath, { limit: 50 });
    fs.rmSync(transcriptPath);

    pruneMissingChatHistoryIndexesForTests();

    expect(indexedRowCount("chat_history_index", "external-removal")).toBe(0);
    expect(indexedRowCount("chat_history_offsets", "external-removal")).toBe(0);
  });

  it("says so when it drops rows, and stays silent when it drops none", () => {
    // The sweep runs off every history read, so an unconditional line would be
    // noise on a healthy box and the signal would be unfindable. Silence has to
    // mean "nothing was removed", or the log is not worth reading.
    writeTranscript(2);
    readHistoryPage("logged-removal", transcriptPath, { limit: 50 });

    sweepLog.info.mockClear();
    pruneMissingChatHistoryIndexesForTests();
    expect(sweepLog.info, "a sweep that drops nothing must log nothing").not.toHaveBeenCalled();

    fs.rmSync(transcriptPath);
    pruneMissingChatHistoryIndexesForTests();

    expect(sweepLog.info).toHaveBeenCalledTimes(1);
    const [message, meta] = sweepLog.info.mock.calls[0]!;
    expect(message).toContain("pruned 1 index row(s) whose transcript is missing");
    expect(message).toContain("logged-removal");
    expect(meta).toMatchObject({ dropped: 1 });
  });
});
