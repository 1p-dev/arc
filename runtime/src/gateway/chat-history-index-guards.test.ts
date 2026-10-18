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
  statOverride: { impl: null as null | (() => Promise<unknown>) },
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
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  dropIndex,
  pruneMissingChatHistoryIndexesForTests,
  readHistoryPage,
  runOrphanIndexSweep,
  settleOrphanIndexSweepForTests,
} from "./chat-history-index.js";
import { ORPHAN_INDEX_SWEEP_INTERVAL_MS } from "./server-constants.js";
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
  const row = getPlayerOneDb().prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE sessionId = ?`).get(sessionId) as {
    count: number;
  };
  return row.count;
}

/** What a process restart does to the sweep's memory: its schedule goes, the database stays. */
function forgetRuntimeCache(): void {
  delete (globalThis as { __playerOneGatewayMessageOffsetRuntimeCache?: unknown })
    .__playerOneGatewayMessageOffsetRuntimeCache;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-history-guards-"));
  transcriptPath = path.join(tmpDir, "transcript.jsonl");
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
});

afterEach(async () => {
  // A history read starts a pass of its own once the sweep interval has gone by
  // since the last one, which a slow disk makes happen inside this file. Let it
  // finish against the database it started on, not the next case's.
  await settleOrphanIndexSweepForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("chat history index guards", () => {
  it("caps direct core callers at 1000 offset rows", () => {
    writeTranscript(1105);

    const page = readHistoryPage("limit-guard", transcriptPath, { limit: 10_000 });

    expect(page.messages).toHaveLength(1000);
    expect(page.hasMore).toBe(true);
    expect(page.oldestSeq).toBe(106);
    expect((page.messages.at(-1) as { __playerOne?: { seq?: number } }).__playerOne?.seq).toBe(1105);
  });

  it("rebuilds an exact-snapshot header when an offset row is missing", () => {
    writeTranscript(3);
    readHistoryPage("partial-index", transcriptPath, { limit: 50 });
    getPlayerOneDb()
      .prepare(`DELETE FROM chat_history_offsets WHERE sessionId = ? AND seq = ?`)
      .run("partial-index", 2);

    const page = readHistoryPage("partial-index", transcriptPath, { limit: 50 });

    expect(page.messages).toHaveLength(3);
    expect(indexedRowCount("chat_history_offsets", "partial-index")).toBe(3);
  });

  it("rolls back both cache deletes if the header delete fails", () => {
    writeTranscript(2);
    readHistoryPage("atomic-drop", transcriptPath, { limit: 50 });
    getPlayerOneDb().exec(`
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
    const [message, meta] = sweepLog.info.mock.calls[0];
    expect(message).toContain("pruned 1 index row(s) whose transcript is missing");
    expect(message).toContain("logged-removal");
    expect(meta).toMatchObject({ dropped: 1 });
  });

  it("waits for a pass already walking, rather than returning without looking", async () => {
    // The forced entry used to skip its turn when it found a pass in flight, as
    // the timer does. A history read starts such a pass once the sweep interval
    // has gone by since the last one, so a file that ran past the interval had
    // its forced sweeps do nothing: on the battery's ZFS volume on mai
    // (2026-10-15) this file took 131 to 185 s and the two cases above failed.
    // The parked pass is built here with no clock in it: it saw the transcript
    // present, the transcript then goes, and the forced pass must remove the row.
    writeTranscript(2);
    readHistoryPage("parked-pass", transcriptPath, { limit: 50 });
    expect(indexedRowCount("chat_history_index", "parked-pass")).toBe(1);

    // A process with no pass in flight, so the scheduled pass reaches its stat
    // at once instead of waiting for one a history read started.
    forgetRuntimeCache();
    let releaseStat!: () => void;
    const statGate = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });
    statOverride.impl = () => statGate.then(() => ({}));
    try {
      // The pass reaches its stat synchronously and parks there. Not awaited:
      // the forced pass below has to queue behind it while it is parked.
      void runOrphanIndexSweep();
    } finally {
      statOverride.impl = null;
    }

    fs.rmSync(transcriptPath);
    const forced = pruneMissingChatHistoryIndexesForTests();
    releaseStat();
    await forced;

    expect(indexedRowCount("chat_history_index", "parked-pass")).toBe(0);
    expect(indexedRowCount("chat_history_offsets", "parked-pass")).toBe(0);
  });

  // The maintenance job owns its cadence (the scheduler's, one run a minute), and
  // the minute the sweep keeps between passes holds back history reads only. A
  // scheduled run that started a little under a minute after a read's pass (a
  // read that came first, or the job queued behind a slower one the minute
  // before) used to find that gate shut and report a fresh OK for a pass it
  // never made, and so did the operator's Run now (#69). With the timer on the
  // same minute as the gate, a box whose chats are read often would lose nearly
  // every scheduled run that way: once one read gets in first, the reads' passes
  // keep landing just ahead of the job's.
  it("makes a scheduled pass of its own right after a read-triggered pass, inside the minute the read used", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const readAt = new Date("2026-10-18T00:00:00.000Z").getTime();
      vi.setSystemTime(readAt);
      forgetRuntimeCache();
      writeTranscript(2);
      const otherPath = path.join(tmpDir, "other.jsonl");
      writeTranscript(2, otherPath);
      // A process with no pass behind it, so this read starts one, and the
      // minute starts with it.
      readHistoryPage("scheduled-pass", transcriptPath, { limit: 50 });
      await settleOrphanIndexSweepForTests();
      fs.rmSync(transcriptPath);

      // Just under a minute later the gate is still shut: a read of another chat
      // leaves the row.
      vi.setSystemTime(readAt + ORPHAN_INDEX_SWEEP_INTERVAL_MS - 1);
      readHistoryPage("other-chat", otherPath, { limit: 50 });
      await settleOrphanIndexSweepForTests();
      expect(indexedRowCount("chat_history_index", "scheduled-pass")).toBe(1);

      // The scheduled run does not wait for it.
      await runOrphanIndexSweep();
      expect(indexedRowCount("chat_history_index", "scheduled-pass")).toBe(0);
      expect(indexedRowCount("chat_history_index", "other-chat")).toBe(1);

      // Nor does a second run inside that minute, a Run now straight after it.
      writeTranscript(2);
      readHistoryPage("asked-pass", transcriptPath, { limit: 50 });
      await settleOrphanIndexSweepForTests();
      fs.rmSync(transcriptPath);
      await runOrphanIndexSweep();
      expect(indexedRowCount("chat_history_index", "asked-pass")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a history read's pass back for a minute after a scheduled pass, then lets it run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const readAt = new Date("2026-10-18T00:00:00.000Z").getTime();
      vi.setSystemTime(readAt);
      forgetRuntimeCache();
      writeTranscript(2);
      const otherPath = path.join(tmpDir, "other.jsonl");
      writeTranscript(2, otherPath);
      readHistoryPage("read-held", transcriptPath, { limit: 50 });
      readHistoryPage("other-chat", otherPath, { limit: 50 });
      await settleOrphanIndexSweepForTests();

      // Half way through the read's minute, so the gap that follows can only be
      // the scheduled pass's own.
      const scheduledAt = readAt + ORPHAN_INDEX_SWEEP_INTERVAL_MS / 2;
      vi.setSystemTime(scheduledAt);
      await runOrphanIndexSweep();
      fs.rmSync(transcriptPath);

      // Past the read's minute but inside the scheduled pass's, a read starts none.
      vi.setSystemTime(scheduledAt + ORPHAN_INDEX_SWEEP_INTERVAL_MS - 1);
      readHistoryPage("other-chat", otherPath, { limit: 50 });
      await settleOrphanIndexSweepForTests();
      expect(indexedRowCount("chat_history_index", "read-held")).toBe(1);

      // Once that minute is up, the next read does, and its pass finds the orphan.
      vi.setSystemTime(scheduledAt + ORPHAN_INDEX_SWEEP_INTERVAL_MS);
      readHistoryPage("other-chat", otherPath, { limit: 50 });
      await settleOrphanIndexSweepForTests();
      expect(indexedRowCount("chat_history_index", "read-held")).toBe(0);
      expect(indexedRowCount("chat_history_index", "other-chat")).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never walks two passes at once: a scheduled pass waits for a read's, and a read skips while one walks", async () => {
    writeTranscript(2);
    readHistoryPage("one-walker", transcriptPath, { limit: 50 });
    await settleOrphanIndexSweepForTests();

    vi.useFakeTimers({ toFake: ["Date"] });
    let stats = 0;
    let releaseStat!: () => void;
    const statGate = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });
    statOverride.impl = () => {
      stats += 1;
      return statGate.then(() => ({}));
    };
    try {
      vi.setSystemTime(new Date("2026-10-18T00:00:00.000Z"));
      // No pass behind it, so this read starts one, which parks on its stat.
      forgetRuntimeCache();
      readHistoryPage("one-walker", transcriptPath, { limit: 50 });
      expect(stats).toBe(1);

      const scheduled = runOrphanIndexSweep();
      // Past the read's minute, so only the pass still walking can hold this
      // read back.
      vi.setSystemTime(Date.now() + ORPHAN_INDEX_SWEEP_INTERVAL_MS + 1);
      readHistoryPage("one-walker", transcriptPath, { limit: 50 });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(stats, "neither the scheduled pass nor the read may walk beside the parked pass").toBe(1);

      releaseStat();
      await scheduled;
      expect(stats, "the scheduled pass makes its own once the read's has finished").toBe(2);
    } finally {
      statOverride.impl = null;
      vi.useRealTimers();
    }
  });

  it("rejects when the timer's pass fails, while a history read's pass still swallows it", async () => {
    writeTranscript(2);
    readHistoryPage("failing-pass", transcriptPath, { limit: 50 });
    await settleOrphanIndexSweepForTests();
    getPlayerOneDb().exec("DROP TABLE chat_history_index");

    await expect(runOrphanIndexSweep()).rejects.toThrow(/chat_history_index/);
    await expect(pruneMissingChatHistoryIndexesForTests()).resolves.toBeUndefined();
  });

  it("resumes the walk after a restart, instead of re-sweeping the head and never the tail", async () => {
    // #554. The sweep walks 16 rows a pass by `sessionId` cursor, so crossing a
    // tenant-sized table takes hours. The cursor used to live only in the
    // process, so every restart sent it back to the lowest `sessionId`: a box
    // that restarts more often than a full cycle swept the head repeatedly and
    // the tail not once. `sessionId` order has nothing to do with age, so the
    // rows that never got looked at were an arbitrary slice, not the oldest.
    //
    // The restart is modelled by discarding the in-memory runtime cache, which
    // is precisely what a process restart does to it: the database survives, the
    // memory does not. It is not a real process restart, and that limit is
    // recorded on the issue rather than papered over here.
    writeTranscript(1);
    const gone = path.join(tmpDir, "gone.jsonl");
    const insert = getPlayerOneDb().prepare(
      `INSERT INTO chat_history_index
         (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, itemCount, updatedAt)
       VALUES (?, ?, 1, 3, 0, 0, ?)`,
    );
    // The one orphan sits at position 35 of 40, past the first two batches, so
    // only a walk that carries its place across a restart ever reaches it.
    for (let index = 1; index <= 40; index += 1) {
      insert.run(
        `row-${String(index).padStart(3, "0")}`,
        index === 35 ? gone : transcriptPath,
        "2026-08-22T00:00:00.000Z",
      );
    }

    // Three passes covers 40 rows at 16 a pass, with a restart before each.
    for (let pass = 0; pass < 3; pass += 1) {
      forgetRuntimeCache();
      await pruneMissingChatHistoryIndexesForTests();
    }

    expect(
      indexedRowCount("chat_history_index", "row-035"),
      "a restart before every pass must not stop the walk reaching row 35",
    ).toBe(0);
    // And it removed only the orphan: the other 39 point at a file that exists.
    const remaining = getPlayerOneDb().prepare("SELECT COUNT(*) AS count FROM chat_history_index").get() as {
      count: number;
    };
    expect(remaining.count).toBe(39);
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
    statOverride.impl = () => Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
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
    expect(sweepLog.warn.mock.calls[0][0]).toContain("could not be read");
  });
});
