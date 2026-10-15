import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "./database.js";
import {
  listUsageEvents,
  listUsageRollups,
  pruneUsageEvents,
  recordUsageEvent,
  usageDay,
  USAGE_LOG_MAX_LIMIT,
} from "./store.js";

// The store has one rule that everything else depends on: an event and its
// rollup are written together, and only a call that billed reaches the rollup.
// If those two ever disagree the API keys page and the call log tell an
// operator different stories about the same traffic.

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKENS = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, costUsd: 0.5 };

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usage-db-store-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  migratePlayerOneDb(getPlayerOneDb());
});

afterEach(() => {
  closePlayerOneDb();
  closeUsageDb();
  setPlayerOneDbPathForTests(null);
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function record(overrides: Partial<Parameters<typeof recordUsageEvent>[0]> = {}): void {
  recordUsageEvent({
    source: "proxy-call",
    subjectId: "ak_one",
    model: "openai/gpt-5",
    tokens: TOKENS,
    ...overrides,
  });
}

function rollups() {
  return listUsageRollups({ startMs: Date.now() - 90 * DAY_MS, endMs: Date.now() + DAY_MS });
}

describe("recordUsageEvent", () => {
  it("writes the call and its spend together", () => {
    const now = Date.now();
    record({ now, durationMs: 1200, streaming: true });

    expect(listUsageEvents().events).toMatchObject([
      {
        source: "proxy-call",
        subjectId: "ak_one",
        model: "openai/gpt-5",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 18,
        costUsd: 0.5,
        outcome: "ok",
        streaming: true,
        durationMs: 1200,
      },
    ]);
    expect(rollups()).toMatchObject([
      { day: usageDay(now), subjectId: "ak_one", calls: 1, inputTokens: 10, costUsd: 0.5 },
    ]);
  });

  it("accumulates repeat calls into one rollup row per key, day and model", () => {
    const now = Date.now();
    record({ now });
    record({ now });
    record({ now, model: "anthropic/claude" });

    expect(listUsageEvents().total).toBe(3);
    expect(rollups()).toHaveLength(2);
    expect(rollups().find((row) => row.model === "openai/gpt-5")).toMatchObject({
      calls: 2,
      inputTokens: 20,
      costUsd: 1,
    });
  });

  it("logs a failed call without ever counting it as spend", () => {
    record({ outcome: "error" });

    // Inspectable, and zeroed: a failure that billed nothing must not inflate a bill.
    expect(listUsageEvents().events).toMatchObject([{ outcome: "error", inputTokens: 0, outputTokens: 0, costUsd: 0 }]);
    expect(rollups()).toEqual([]);
  });

  it("logs an aborted call the same way", () => {
    record({ outcome: "aborted" });

    expect(listUsageEvents().events).toMatchObject([{ outcome: "aborted", costUsd: 0 }]);
    expect(rollups()).toEqual([]);
  });

  it("keeps the totals in agreement with the calls behind them", () => {
    const now = Date.now();
    for (let i = 0; i < 12; i++) {
      record({ now, outcome: i % 4 === 0 ? "error" : "ok" });
    }

    const billed = listUsageEvents({ outcome: "ok", limit: USAGE_LOG_MAX_LIMIT }).events;
    const rollup = rollups()[0];
    expect(rollup?.calls).toBe(billed.length);
    expect(rollup?.inputTokens).toBe(billed.reduce((sum, row) => sum + row.inputTokens, 0));
    expect(rollup?.costUsd).toBeCloseTo(
      billed.reduce((sum, row) => sum + row.costUsd, 0),
      10,
    );
  });

  it("ignores a call with no key or no model rather than storing a nameless row", () => {
    record({ subjectId: "  " });
    record({ model: "" });

    expect(listUsageEvents().total).toBe(0);
    expect(rollups()).toEqual([]);
  });

  it("stores the prompt summary but never the completion", () => {
    record({
      prompt: { chars: 42, messages: 2, sha: "abcdef0123456789", preview: "summarise this invoice" },
    });

    expect(listUsageEvents().events[0]).toMatchObject({
      promptChars: 42,
      promptMsgs: 2,
      promptSha: "abcdef0123456789",
      preview: "summarise this invoice",
    });
  });
});

describe("listUsageEvents", () => {
  // The calls are stamped from ONE clock reading, and the range case filters
  // from the same one. Reading the clock again in the case moved the window by
  // however long the three writes took: past 500 ms the middle call fell out of
  // it, which a slow disk did (the battery's ZFS volume on mai, 2026-10-15).
  let seededAt = 0;
  beforeEach(() => {
    seededAt = Date.now();
    record({ now: seededAt - 2000, subjectId: "ak_one", model: "openai/gpt-5" });
    record({ now: seededAt - 1000, subjectId: "ak_two", model: "anthropic/claude" });
    record({ now: seededAt, subjectId: "ak_one", model: "anthropic/claude", outcome: "error" });
  });

  it("returns newest first", () => {
    const events = listUsageEvents().events;
    expect(events.map((row) => row.subjectId)).toEqual(["ak_one", "ak_two", "ak_one"]);
    expect(events[0]?.ts).toBeGreaterThanOrEqual(events[1]?.ts ?? 0);
  });

  it("filters by key, model and outcome", () => {
    expect(listUsageEvents({ subjectId: "ak_one" }).total).toBe(2);
    expect(listUsageEvents({ model: "anthropic/claude" }).total).toBe(2);
    expect(listUsageEvents({ outcome: "error" }).total).toBe(1);
    expect(listUsageEvents({ subjectId: "ak_one", outcome: "ok" }).total).toBe(1);
  });

  it("reports the full match count alongside a page, so the UI can say there is more", () => {
    const page = listUsageEvents({ limit: 1 });
    expect(page.events).toHaveLength(1);
    expect(page.total).toBe(3);
    expect(listUsageEvents({ limit: 1, skip: 1 }).events[0]?.subjectId).toBe("ak_two");
  });

  it("caps the page size no matter what the caller asks for", () => {
    expect(listUsageEvents({ limit: 10_000 }).limit).toBe(USAGE_LOG_MAX_LIMIT);
    expect(listUsageEvents({ limit: 0 }).limit).toBe(1);
    expect(listUsageEvents({ skip: -5 }).skip).toBe(0);
  });

  it("filters by time range", () => {
    expect(listUsageEvents({ startMs: seededAt - 1500 }).total).toBe(2);
    expect(listUsageEvents({ endMs: seededAt - 1500 }).total).toBe(1);
  });
});

describe("pruneUsageEvents", () => {
  it("drops calls outside the window and keeps every rollup", () => {
    const now = Date.now();
    record({ now: now - 45 * DAY_MS });
    record({ now: now - 40 * DAY_MS });
    record({ now });

    const pruned = pruneUsageEvents({ now, retentionDays: 30 });

    expect(pruned.deletedByAge).toBe(2);
    expect(listUsageEvents().total).toBe(1);
    // Aggregate history is permanent: spend from pruned days is still readable.
    expect(rollups()).toHaveLength(3);
    expect(rollups().reduce((sum, row) => sum + row.calls, 0)).toBe(3);
  });

  it("falls back to oldest-first when a hot key outruns the window", () => {
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      record({ now: now - i * 1000 });
    }

    const pruned = pruneUsageEvents({ now, retentionDays: 30, rowCeiling: 4 });

    expect(pruned.deletedByAge).toBe(0);
    expect(pruned.deletedByCeiling).toBe(6);
    const remaining = listUsageEvents().events;
    expect(remaining).toHaveLength(4);
    // The survivors are the most recent calls.
    expect(Math.min(...remaining.map((row) => row.ts))).toBe(now - 3000);
  });

  it("is a no-op on an empty store", () => {
    expect(pruneUsageEvents()).toEqual({ deletedByAge: 0, deletedByCeiling: 0 });
  });
});

describe("event keys", () => {
  it("drops a second write with the same key, event and rollup together", () => {
    record({ eventKey: "turn:abc", toolCalls: 3 });
    record({ eventKey: "turn:abc", toolCalls: 3 });

    expect(listUsageEvents().total).toBe(1);
    // The rollup must not have been incremented by the ignored write: the two
    // halves move together or the log and the totals tell different stories.
    expect(rollups()).toMatchObject([{ calls: 1, inputTokens: 10, toolCalls: 3 }]);
  });

  it("treats keyless writes as always distinct", () => {
    record();
    record();

    expect(listUsageEvents().total).toBe(2);
    expect(rollups()).toMatchObject([{ calls: 2 }]);
  });
});

describe("prepared-statement cache", () => {
  it("does not hand out a statement bound to a closed database", () => {
    record();
    expect(listUsageEvents().total).toBe(1);

    // Statements belong to the handle that prepared them. Reusing one after the
    // handle closes throws, so the cache has to be dropped with it.
    closeUsageDb();

    expect(() => record()).not.toThrow();
    expect(listUsageEvents().total).toBe(2);
  });
});

describe("legacy ledger import", () => {
  it("moves #427 api_key_usage rows into rollups exactly once", () => {
    const mainDb = getPlayerOneDb();
    mainDb
      .prepare(
        `INSERT INTO api_key_usage
           (api_key_id, day, model, calls, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("ak_legacy", "2026-08-01", "openai/gpt-5", 7, 100, 50, 10, 5, 1.25);

    // First open performs the import.
    getUsageDb();
    const imported = listUsageRollups({
      startMs: Date.UTC(2026, 7, 1),
      endMs: Date.UTC(2026, 7, 1),
    });
    expect(imported).toMatchObject([
      {
        day: "2026-08-01",
        source: "proxy-call",
        subjectId: "ak_legacy",
        calls: 7,
        inputTokens: 100,
        costUsd: 1.25,
      },
    ]);

    // Re-opening must not double-count.
    closeUsageDb();
    getUsageDb();
    expect(listUsageRollups({ startMs: Date.UTC(2026, 7, 1), endMs: Date.UTC(2026, 7, 1) })[0]?.calls).toBe(7);
  });
});
