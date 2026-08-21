import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sweep's only observable output is a log line, so the logger is the seam.
// Mocked rather than asserted through console/file settings, which vary by
// environment and would make this test pass or fail for the wrong reason.
const { sweepLog } = vi.hoisted(() => ({ sweepLog: { info: vi.fn(), warn: vi.fn() } }));

// The sweep now distinguishes "absent" from "could not be read", and the only
// deterministic way to produce the second is to make stat fail: a chmod-based
// fixture does nothing when the suite runs as root.
const { statOverride } = vi.hoisted(() => ({
  statOverride: { impl: null as null | (() => Promise<never>) },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: (target: string, ...rest: unknown[]) =>
      statOverride.impl
        ? statOverride.impl()
        : (actual.stat as (...args: unknown[]) => Promise<unknown>)(target, ...rest),
  };
});
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: (subsystem: string) => ({
    subsystem,
    isEnabled: () => true,
    trace: vi.fn(),
    debug: vi.fn(),
    info: sweepLog.info,
    warn: sweepLog.warn,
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

  it("bounded maintenance removes rows for an externally removed transcript", async () => {
    writeTranscript(2);
    readHistoryPage("external-removal", transcriptPath, { limit: 50 });
    fs.rmSync(transcriptPath);

    await pruneMissingChatHistoryIndexesForTests();

    expect(indexedRowCount("chat_history_index", "external-removal")).toBe(0);
    expect(indexedRowCount("chat_history_offsets", "external-removal")).toBe(0);
  });

  it("says so when it drops rows, and stays silent when it drops none", async () => {
    // The sweep runs off every history read, so an unconditional line would be
    // noise on a healthy box and the signal would be unfindable. Silence has to
    // mean "nothing was removed", or the log is not worth reading.
    writeTranscript(2);
    readHistoryPage("logged-removal", transcriptPath, { limit: 50 });

    sweepLog.info.mockClear();
    await pruneMissingChatHistoryIndexesForTests();
    expect(sweepLog.info, "a sweep that drops nothing must log nothing").not.toHaveBeenCalled();

    fs.rmSync(transcriptPath);
    await pruneMissingChatHistoryIndexesForTests();

    expect(sweepLog.info).toHaveBeenCalledTimes(1);
    const [message, meta] = sweepLog.info.mock.calls[0]!;
    expect(message).toContain("pruned 1 index row(s) whose transcript is missing");
    expect(message).toContain("logged-removal");
    expect(meta).toMatchObject({ dropped: 1 });
  });

  it("keeps the row when the transcript cannot be READ, rather than assuming it is gone", async () => {
    // `existsSync` reported "absent" for a permission error, an unreadable mount
    // and a genuinely deleted file alike, so the sweep could drop a live index
    // row on a transient fault. That was survivable while the only trigger was a
    // history read on an active tenant; a timer runs this on every tenant.
    //
    // heal-chat-history states the rule the platform already follows: an ENOENT
    // from a healthy probe means the file is absent, but "an unreadable
    // directory, EACCES, database failure … is uncertainty. Stop."
    writeTranscript(2);
    readHistoryPage("unreadable", transcriptPath, { limit: 50 });
    expect(indexedRowCount("chat_history_index", "unreadable")).toBe(1);

    sweepLog.warn.mockClear();
    statOverride.impl = () =>
      Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    try {
      await pruneMissingChatHistoryIndexesForTests();
    } finally {
      statOverride.impl = null;
    }

    expect(
      indexedRowCount("chat_history_index", "unreadable"),
      "an unreadable transcript is uncertainty, not absence -- the row must survive",
    ).toBe(1);
    expect(sweepLog.warn).toHaveBeenCalledTimes(1);
    expect(sweepLog.warn.mock.calls[0]![0]).toContain("could not be read");
  });
});
