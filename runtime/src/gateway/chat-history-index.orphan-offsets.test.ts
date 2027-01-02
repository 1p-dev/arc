import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { readHistoryPageAsync, runOrphanIndexSweep } from "./chat-history-index.js";

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "chat-history-orphan-offsets-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("orphan chat_history_offsets sweep", () => {
  it("prunes headerless chat_history_offsets rows even when chat_history_index has no matching header", async () => {
    const db = getPlayerOneDb();
    // Create a real indexed session whose header + offsets must stay intact.
    const transcriptPath = path.join(scratch, "live-session.jsonl");
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "session", version: 3, id: "live-session", timestamp: "2026-12-28T00:00:00.000Z" })}\n` +
        `${JSON.stringify({ type: "message", id: "m1", timestamp: "2026-12-28T00:00:01.000Z", message: { role: "user", content: "hello" } })}\n`,
    );
    await readHistoryPageAsync("live-session", transcriptPath, { limit: 10 });

    // Simulate a crash mid-rebuild: offset rows exist without any header in chat_history_index.
    db.prepare(
      `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role, timestampMs)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("crashed-session", 1, 0, 42, "message", "user", 1_700_000_000_000);

    await runOrphanIndexSweep();

    const crashedCount = db
      .prepare(`SELECT COUNT(*) AS n FROM chat_history_offsets WHERE sessionId = ?`)
      .get("crashed-session") as { n: number };
    const liveCount = db
      .prepare(`SELECT COUNT(*) AS n FROM chat_history_offsets WHERE sessionId = ?`)
      .get("live-session") as { n: number };

    expect(crashedCount.n).toBe(0);
    expect(liveCount.n).toBeGreaterThan(0);
  });

  it("advances a bounded cursor across more than one batch of distinct sessions", async () => {
    const db = getPlayerOneDb();
    // Seed 20 indexed sessions sorted before the orphan so the first 16-session
    // slice does not reach the orphan and the second slice prunes it.
    for (let i = 1; i <= 20; i += 1) {
      const sid = `a-live-${String(i).padStart(2, "0")}`;
      const transcriptPath = path.join(scratch, `${sid}.jsonl`);
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-28T00:00:00.000Z" })}\n` +
          `${JSON.stringify({ type: "message", id: `m-${i}`, timestamp: "2026-12-28T00:00:01.000Z", message: { role: "user", content: "ok" } })}\n`,
      );
      await readHistoryPageAsync(sid, transcriptPath, { limit: 10 });
    }

    db.prepare(
      `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role, timestampMs)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("z-orphan-session", 1, 0, 42, "message", "user", 1_700_000_000_000);

    await runOrphanIndexSweep();
    const afterFirstPass = db
      .prepare(`SELECT COUNT(*) AS n FROM chat_history_offsets WHERE sessionId = ?`)
      .get("z-orphan-session") as { n: number };
    expect(afterFirstPass.n).toBe(1);

    await runOrphanIndexSweep();
    const afterSecondPass = db
      .prepare(`SELECT COUNT(*) AS n FROM chat_history_offsets WHERE sessionId = ?`)
      .get("z-orphan-session") as { n: number };
    expect(afterSecondPass.n).toBe(0);
  });
});
