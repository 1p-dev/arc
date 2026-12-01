import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  locatorCatchupDelayMs,
  prioritizeSessionLocator,
  resetSessionLocatorCatchupRuntimeForTests,
  startSessionLocatorCatchupWorker,
  stopSessionLocatorCatchupWorker,
} from "./chat-history-index.js";
import { REPORT_SWEEP_PAGE_ROWS_FOR_TESTS, resetCompactionReportsStoreForTest } from "./compaction-reports-store.js";

/**
 * #679. The locator catch-up loop fired every second for ever, and each firing
 * pays for picking a candidate: a scan of `session_locator_state`, two joins and
 * a temp-b-tree sort. On the tenant-1a2b3c4e tenant (7.4k sessions, no traffic) the
 * two lanes were 68% of the whole gateway's non-idle CPU, and the promotion they
 * look for was already complete, so every one of those scans found nothing.
 *
 * The loop must therefore back off while it is finding nothing, and come back to
 * the base cadence the moment something hints at work.
 */

let tempDir: string;
let originalStateDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "locator-backoff-"));
  originalStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  resetSessionLocatorCatchupRuntimeForTests();
  resetCompactionReportsStoreForTest();
});

afterEach(() => {
  stopSessionLocatorCatchupWorker();
  vi.useRealTimers();
  resetSessionLocatorCatchupRuntimeForTests();
  resetCompactionReportsStoreForTest();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (originalStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = originalStateDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Virtual milliseconds between consecutive firings of the catch-up timer. */
function observedDelays(count: number): number[] {
  const delays: number[] = [];
  let previous = Date.now();
  for (let i = 0; i < count; i += 1) {
    vi.advanceTimersToNextTimer();
    const now = Date.now();
    delays.push(now - previous);
    previous = now;
  }
  return delays;
}

describe("session locator catch-up idle backoff", () => {
  it("doubles the delay from the base cadence to the idle ceiling", () => {
    expect(locatorCatchupDelayMs(0)).toBe(1_000);
    expect(locatorCatchupDelayMs(1)).toBe(2_000);
    expect(locatorCatchupDelayMs(2)).toBe(4_000);
    expect(locatorCatchupDelayMs(6)).toBe(60_000);
    // The cap holds however long the tenant stays quiet, and a silly streak
    // cannot overflow the shift into 0 or Infinity.
    expect(locatorCatchupDelayMs(400)).toBe(60_000);
    expect(locatorCatchupDelayMs(-1)).toBe(1_000);
  });

  it("stops scanning once a second when there is nothing to catch up", () => {
    vi.useFakeTimers();
    startSessionLocatorCatchupWorker();

    const delays = observedDelays(8);

    // First tick keeps the base cadence: an idle tenant must still be checked
    // promptly once after the worker starts.
    expect(delays[0]).toBe(1_000);
    // ...and then the loop gets out of the way.
    expect(delays.at(-1)).toBe(60_000);
    for (let i = 1; i < delays.length; i += 1) {
      expect(delays[i]).toBeGreaterThanOrEqual(delays[i - 1]);
    }
    // Eight idle firings used to cost eight seconds of wall time and eight
    // candidate scans; they now span more than three minutes.
    const total = delays.reduce((sum, value) => sum + value, 0);
    expect(total).toBeGreaterThan(180_000);
  });

  it("backs off on a converged install with more sessions than one sweep page", () => {
    // The report lane pages through every live session, and each page counts
    // as work. The empty database above never shows that: here three pages of
    // converged sessions and an old orphan row. Before the lap rest the loop
    // restarted the lap after one idle pick and never got past 2 s.
    const db = getPlayerOneDb();
    const now = "2026-08-02T10:00:00.000Z";
    const total = REPORT_SWEEP_PAGE_ROWS_FOR_TESTS * 3;
    for (let i = 0; i < total; i += 1) {
      const key = `agent:main:converged-${String(i).padStart(4, "0")}`;
      db.prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      ).run(key, `converged-${i}`, now, now, now);
      db.prepare(
        `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
         VALUES (?, ?, 7, 0, 0, ?)`,
      ).run(`converged-${i}`, path.join(tempDir, `converged-${i}.jsonl`), now);
      db.prepare(
        `INSERT INTO session_locator_state (sessionKey, state, updatedAt, reportState, reportUpdatedAt)
         VALUES (?, 'ready', ?, 'ready', ?)`,
      ).run(key, now, now);
    }
    db.prepare(
      `INSERT INTO session_locator_state (sessionKey, state, cursorSeq, updatedAt, attempts) VALUES (?, 'unindexed', 0, ?, 0)`,
    ).run("agent:main:aa:gone", now);

    vi.useFakeTimers();
    startSessionLocatorCatchupWorker();
    // One lap is a handful of pages at the base cadence; then the loop rests.
    const delays = observedDelays(20);
    expect(delays.at(-1)).toBe(60_000);
    // Over the next simulated hour it fires mostly at the idle ceiling, with a
    // short burst each time a rested lap comes round (every 15 min): about 90
    // firings. Before the rest it fired every 1-2 s, about 2,400 times.
    const hourStart = Date.now();
    let firings = 0;
    while (Date.now() - hourStart < 60 * 60_000) {
      vi.advanceTimersToNextTimer();
      firings += 1;
    }
    expect(firings).toBeLessThan(150);
    expect(db.prepare(`SELECT 1 FROM session_locator_state WHERE sessionKey = 'agent:main:aa:gone'`).get()).toBe(
      undefined,
    );
  });

  it("returns to the base cadence when a hint arrives while it is backed off", () => {
    vi.useFakeTimers();
    startSessionLocatorCatchupWorker();
    const backedOff = observedDelays(8);
    expect(backedOff.at(-1)).toBe(60_000);

    prioritizeSessionLocator("agent:main:aa:hinted", "watched");

    expect(observedDelays(1)).toEqual([1_000]);
  });
});
