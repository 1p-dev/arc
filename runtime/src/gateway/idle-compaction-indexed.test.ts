import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { upsertCompactionReport } from "./compaction-reports-store.js";
import { readCompactedSinceIndexed } from "./idle-compaction-indexed.js";

const SESSION_KEY = "agent:main:chat:indexed-idle";
const SESSION_ID = "s-indexed-1";
const STARTED_AT = Date.parse("2026-12-02T00:00:33.710Z");

let tempDir = "";

function writeIndexedTranscript(entries: Array<Record<string, unknown>>): string {
  const transcriptPath = path.join(tempDir, `${SESSION_ID}.jsonl`);
  const lines = entries.map((entry) => JSON.stringify(entry));
  const content = `${lines.join("\n")}\n`;
  fs.writeFileSync(transcriptPath, content, "utf8");
  const now = new Date(STARTED_AT + 10_000).toISOString();
  const db = getPlayerOneDb();
  db.prepare(
    `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
     VALUES (?, ?, 7, ?, 0, ?)`,
  ).run(SESSION_ID, transcriptPath, Buffer.byteLength(content, "utf8"), now);
  const insert = db.prepare(
    `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role, timestampMs)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let offset = 0;
  lines.forEach((line, index) => {
    const byteLen = Buffer.byteLength(line, "utf8");
    const entry = entries[index] as { type?: string; timestamp?: string; message?: { role?: string } };
    const kind = entry.type === "compaction" ? "compaction" : "message";
    const role = kind === "compaction" ? "system" : (entry.message?.role ?? "user");
    const timestampMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : null;
    insert.run(SESSION_ID, index + 1, offset, byteLen, kind, role, timestampMs);
    offset += byteLen + 1;
  });
  return transcriptPath;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "idle-compaction-indexed-"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  getPlayerOneDb();
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("readCompactedSinceIndexed", () => {
  it("returns true from compaction_reports when a report exists at or after startedAt", () => {
    upsertCompactionReport({
      sessionKey: SESSION_KEY,
      operationId: "cmp-idle-1",
      compactionEntryId: "entry-1",
      coveredRange: {
        firstEntryId: null,
        lastEntryId: null,
        firstTurnNo: null,
        lastTurnNo: null,
        fromTs: null,
        toTs: null,
      },
      report: "Compacted summary.",
      createdAt: new Date(STARTED_AT + 60_000).toISOString(),
    });
    expect(
      readCompactedSinceIndexed({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        transcriptPath: path.join(tempDir, "missing.jsonl"),
        startedAt: STARTED_AT,
      }),
    ).toBe(true);
  });

  it("returns false from an up-to-date offsets index even when the reply wrapper timestamp is seconds after startedAt", () => {
    const transcriptPath = writeIndexedTranscript([
      {
        type: "message",
        id: "reply-1",
        timestamp: new Date(STARTED_AT + 8_213).toISOString(),
        message: { role: "assistant", timestamp: STARTED_AT, content: [{ type: "text", text: "done" }] },
      },
    ]);
    expect(
      readCompactedSinceIndexed({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        transcriptPath,
        startedAt: STARTED_AT,
      }),
    ).toBe(false);
  });

  it("returns true when chat_history_offsets holds a compaction at or after startedAt", () => {
    const transcriptPath = writeIndexedTranscript([
      {
        type: "message",
        id: "reply-1",
        timestamp: new Date(STARTED_AT + 1_000).toISOString(),
        message: { role: "assistant", timestamp: STARTED_AT, content: [{ type: "text", text: "done" }] },
      },
      {
        type: "compaction",
        id: "cmp-1",
        timestamp: new Date(STARTED_AT + 5_000).toISOString(),
        summary: "summary",
      },
    ]);
    expect(
      readCompactedSinceIndexed({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        transcriptPath,
        startedAt: STARTED_AT,
      }),
    ).toBe(true);
  });

  it("returns unknown when chat_history_index lags behind the file size on disk", () => {
    const transcriptPath = writeIndexedTranscript([
      {
        type: "message",
        id: "reply-1",
        timestamp: new Date(STARTED_AT + 1_000).toISOString(),
        message: { role: "assistant", timestamp: STARTED_AT, content: [{ type: "text", text: "done" }] },
      },
    ]);
    fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: "compaction", id: "late" })}\n`, "utf8");
    expect(
      readCompactedSinceIndexed({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        transcriptPath,
        startedAt: STARTED_AT,
      }),
    ).toBe("unknown");
  });

  it("matches through a symlink alias via isSamePath and rejects a different file path", () => {
    const transcriptPath = writeIndexedTranscript([
      {
        type: "message",
        id: "reply-1",
        timestamp: new Date(STARTED_AT + 1_000).toISOString(),
        message: { role: "assistant", timestamp: STARTED_AT, content: [{ type: "text", text: "done" }] },
      },
    ]);
    const aliasRoot = fs.mkdtempSync(path.join(os.tmpdir(), "idle-compaction-alias-"));
    try {
      const symlinkDir = path.join(aliasRoot, "alias");
      fs.symlinkSync(tempDir, symlinkDir, process.platform === "win32" ? "junction" : "dir");
      const aliasedPath = path.join(symlinkDir, path.basename(transcriptPath));
      expect(
        readCompactedSinceIndexed({
          sessionKey: SESSION_KEY,
          sessionId: SESSION_ID,
          transcriptPath: aliasedPath,
          startedAt: STARTED_AT,
        }),
      ).toBe(false);
    } finally {
      fs.rmSync(aliasRoot, { recursive: true, force: true });
    }

    const otherPath = path.join(tempDir, "other.jsonl");
    fs.copyFileSync(transcriptPath, otherPath);
    expect(
      readCompactedSinceIndexed({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        transcriptPath: otherPath,
        startedAt: STARTED_AT,
      }),
    ).toBe("unknown");
  });
});
