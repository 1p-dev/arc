import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  getSessionLocatorCatchupStats,
  LOCATOR_ORPHAN_RECLAIM_REST_MS_FOR_TESTS,
  readHistoryPage,
  resetSessionLocatorCatchupRuntimeForTests,
  runSessionLocatorCatchupSlice,
  reclaimOrphanLocatorRows,
} from "./chat-history-index.js";
import { resetCompactionReportsStoreForTest } from "./compaction-reports-store.js";

/**
 * #684. Both locator pickers filtered on `hi.schemaVersion = SCHEMA_VERSION - 1`,
 * the one-time v6 -> v7 promotion. A read-only census of 1p.db on mai and on
 * tenant 1a2b3c4e (2026-09-04) found every `chat_history_index` row already at
 * v7 on both, so the predicate selects nothing and never will again.
 *
 * Widening that predicate is not on its own the fix for the issue's count. The
 * same census refuted the issue's diagnosis: 1046 of mai's 1050 stuck rows name
 * a session that has no `session_index` row at all, and the tenant's 295 break
 * down 290/5 the same way. Not one reaches a `chat_history_index` row, so no
 * version predicate can select them. They are orphans, because nothing has ever
 * removed a locator row when its session went, and 62% of mai's table is now
 * rows for sessions that no longer exist.
 */

let tempDir: string;
let originalStateDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "locator-stranded-"));
  originalStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  resetSessionLocatorCatchupRuntimeForTests();
  resetCompactionReportsStoreForTest();
});

afterEach(() => {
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

function transcriptEntry(index: number): Record<string, unknown> {
  const role = index % 2 === 1 ? "user" : "assistant";
  return {
    id: `entry-${index}`,
    parentId: index === 1 ? null : `entry-${index - 1}`,
    type: "message",
    timestamp: new Date(Date.UTC(2026, 7, 2, 10, 0, index)).toISOString(),
    message: {
      role,
      content: [{ type: "text", text: `message ${index}` }],
      ...(role === "user" ? { playerOneTurn: Math.ceil(index / 2) } : {}),
    },
  };
}

/**
 * Seed one indexed session and leave its history index at `schemaVersion`, with
 * its locator row at `state`. The index is always BUILT at the current schema,
 * then demoted, so the offsets match what a real install of that vintage holds:
 * a v7 build carries entryId/turnNo, an older one does not.
 */
function seedSessionAtSchema(params: {
  sessionId: string;
  sessionKey: string;
  count: number;
  schemaVersion: number;
  state: string;
}): void {
  const transcriptPath = path.join(tempDir, `${params.sessionId}.jsonl`);
  const lines = Array.from({ length: params.count }, (_, index) => JSON.stringify(transcriptEntry(index + 1)));
  fs.writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");

  const now = "2026-08-02T10:00:00.000Z";
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(params.sessionKey, params.sessionId, "2026-08-02T09:00:00.000Z", now, now);
  readHistoryPage(params.sessionId, transcriptPath, { limit: 1, sessionKey: params.sessionKey });

  if (params.schemaVersion !== 7) {
    getPlayerOneDb()
      .prepare(`UPDATE chat_history_index SET schemaVersion = ? WHERE sessionId = ?`)
      .run(params.schemaVersion, params.sessionId);
    getPlayerOneDb()
      .prepare(`UPDATE chat_history_offsets SET entryId = NULL, turnNo = NULL WHERE sessionId = ?`)
      .run(params.sessionId);
  }

  getPlayerOneDb().prepare(`DELETE FROM session_locator_state WHERE sessionKey = ?`).run(params.sessionKey);
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_locator_state (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
       VALUES (?, ?, 0, ?, 0, NULL)`,
    )
    .run(params.sessionKey, params.state, now);
  // The in-process hint queues bypass the pickers entirely, and seeding runs a
  // foreground read. Clearing them is what keeps these cases about the pickers.
  resetSessionLocatorCatchupRuntimeForTests();
}

/** A locator row whose session is gone: exactly what the census found 1046 of. */
function seedOrphanRow(params: {
  sessionKey: string;
  state?: string | null;
  updatedAt?: string;
  reportState?: string | null;
  reportUpdatedAt?: string | null;
}): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_locator_state
         (sessionKey, state, cursorSeq, updatedAt, attempts, lastError, reportState, reportUpdatedAt)
       VALUES (?, ?, 0, ?, 0, NULL, ?, ?)`,
    )
    .run(
      params.sessionKey,
      params.state === undefined ? "unindexed" : params.state,
      params.updatedAt ?? "2026-08-02T10:00:00.000Z",
      params.reportState ?? null,
      params.reportUpdatedAt ?? null,
    );
}

function locatorRow(sessionKey: string): { state: string | null; cursorSeq: number } | undefined {
  return getPlayerOneDb()
    .prepare(`SELECT state, cursorSeq FROM session_locator_state WHERE sessionKey = ?`)
    .get(sessionKey) as { state: string | null; cursorSeq: number } | undefined;
}

function locatorRowCount(): number {
  return Number((getPlayerOneDb().prepare(`SELECT COUNT(*) AS n FROM session_locator_state`).get() as { n: number }).n);
}

describe("locator pickers reach every schema version the worker can terminate", () => {
  it("picks a v7 session whose locator row is stuck unindexed, once", () => {
    // The census shape: a current index, a row the resolver or a watch left at
    // 'unindexed', and no foreground read since. At the parent commit both
    // pickers filter on v6, so this session is unreachable for ever.
    seedSessionAtSchema({
      sessionId: "v7-session",
      sessionKey: "agent:main:aa:v7-session",
      count: 12,
      schemaVersion: 7,
      state: "unindexed",
    });

    expect(runSessionLocatorCatchupSlice()).toEqual({
      status: "ready",
      sessionKey: "agent:main:aa:v7-session",
      cursorSeq: 12,
      rows: 0,
    });
    expect(locatorRow("agent:main:aa:v7-session")).toEqual({ state: "ready", cursorSeq: 12 });

    // ...and never again. A picker that kept returning it would hold the worker
    // at the base cadence for ever, which is what #679 removed.
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
  });

  it("picks indexing rows first, then unindexed, then failed ones past their retry", () => {
    // The persisted pick runs one indexed query per state; this pins the order
    // the single query it replaced gave.
    for (const [name, state] of [
      ["failed-session", "failed"],
      ["unindexed-session", "unindexed"],
      ["indexing-session", "indexing"],
    ] as const) {
      seedSessionAtSchema({ sessionId: name, sessionKey: `agent:main:aa:${name}`, count: 4, schemaVersion: 7, state });
    }

    expect(runSessionLocatorCatchupSlice()).toMatchObject({ sessionKey: "agent:main:aa:indexing-session" });
    expect(runSessionLocatorCatchupSlice()).toMatchObject({ sessionKey: "agent:main:aa:unindexed-session" });
    expect(runSessionLocatorCatchupSlice()).toMatchObject({ sessionKey: "agent:main:aa:failed-session" });
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
  });

  it("still promotes a v6 session, offsets and header together", () => {
    // The control: widening the predicate must not cost the promotion it was
    // written for. This case passes at the parent commit too.
    seedSessionAtSchema({
      sessionId: "v6-session",
      sessionKey: "agent:main:aa:v6-session",
      count: 12,
      schemaVersion: 6,
      state: "unindexed",
    });

    expect(runSessionLocatorCatchupSlice()).toEqual({
      status: "ready",
      sessionKey: "agent:main:aa:v6-session",
      cursorSeq: 12,
      rows: 12,
    });
    expect(
      getPlayerOneDb().prepare(`SELECT schemaVersion FROM chat_history_index WHERE sessionId = ?`).get("v6-session"),
    ).toEqual({ schemaVersion: 7 });
    expect(
      getPlayerOneDb()
        .prepare(`SELECT entryId, turnNo FROM chat_history_offsets WHERE sessionId = ? AND seq = 11`)
        .get("v6-session"),
    ).toEqual({ entryId: "entry-11", turnNo: 6 });
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
  });

  it("terminates a session older than the promotion window as stale", () => {
    // Below SCHEMA_VERSION - 1 the worker cannot walk the offsets, so it hands
    // the session to the foreground rebuild. Stranding it, which is what the
    // parent predicate does, leaves it unreachable by every lane instead.
    seedSessionAtSchema({
      sessionId: "v5-session",
      sessionKey: "agent:main:aa:v5-session",
      count: 12,
      schemaVersion: 5,
      state: "unindexed",
    });

    expect(runSessionLocatorCatchupSlice()).toEqual({
      status: "stale",
      sessionKey: "agent:main:aa:v5-session",
    });
    expect(locatorRow("agent:main:aa:v5-session")).toEqual({ state: "stale", cursorSeq: 0 });
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
  });

  it("leaves a cold v7 session alone", () => {
    // The cold picker is deliberately NOT widened to the current version. It
    // selects sessions with no locator row at all, and on every install that is
    // nearly the whole catalogue: enqueuing them would start a sweep on every
    // tenant to write rows that say nothing.
    seedSessionAtSchema({
      sessionId: "cold-session",
      sessionKey: "agent:main:aa:cold-session",
      count: 12,
      schemaVersion: 7,
      state: "unindexed",
    });
    getPlayerOneDb()
      .prepare(`DELETE FROM session_locator_state WHERE sessionKey = ?`)
      .run("agent:main:aa:cold-session");

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
    expect(locatorRow("agent:main:aa:cold-session")).toBeUndefined();
  });
});

describe("orphan locator rows are reclaimed", () => {
  it("reclaims a row whose session is gone, once", () => {
    seedOrphanRow({ sessionKey: "agent:main:aa:gone-session" });

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 1 });
    expect(locatorRow("agent:main:aa:gone-session")).toBeUndefined();
    expect(getSessionLocatorCatchupStats().orphansReclaimed).toBe(1);

    // Reclaiming is terminal, so the worker goes idle and #679's backoff can
    // engage. A sweep that kept reporting work would pin it at one tick a second.
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
  });

  it("never takes a title-mirror cursor, which has no session row by design", () => {
    // runtime/src/chat-catalog/title-cache.ts keeps each agent's title
    // reconcile cursor in this table under `__title_mirror__:<agentId>`, a key
    // that can never have a session_index row. 116 live rows on mai, 33 on the
    // tenant. A sweep keyed only on "no session row" would reset every one.
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_locator_state (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
         VALUES (?, 'ready', 43030, ?, 0, NULL)`,
      )
      .run("__title_mirror__:passthrough", "2026-08-02T10:00:00.000Z");
    // The control: an ordinary orphan in the same pass, so the survival above
    // is the guard working rather than the sweep failing to run.
    seedOrphanRow({ sessionKey: "agent:main:aa:gone-session" });

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 1 });
    expect(locatorRow("__title_mirror__:passthrough")).toEqual({ state: "ready", cursorSeq: 43030 });
    expect(locatorRow("agent:main:aa:gone-session")).toBeUndefined();
  });

  it("never takes a row a permanent deletion seeded for its report prune", () => {
    // REPORT_PRUNE_SEED_SQL writes a row precisely BECAUSE the session is being
    // removed, and compaction-reports-store suppresses that chat's reports
    // while it reads 'pruning'. Reclaiming it would un-suppress them.
    seedOrphanRow({
      sessionKey: "agent:main:aa:pruning-session",
      state: null,
      reportState: "pruning",
      reportUpdatedAt: "2026-08-02T10:00:00.000Z",
    });
    seedOrphanRow({ sessionKey: "agent:main:aa:gone-session" });

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 1 });
    expect(locatorRow("agent:main:aa:pruning-session")).toEqual({ state: null, cursorSeq: 0 });
    expect(locatorRow("agent:main:aa:gone-session")).toBeUndefined();
  });

  it("never takes a row younger than the grace period", () => {
    // A locator row can be written moments before its session_index row. Every
    // orphan on both installs is days to a month old, so the grace costs
    // nothing and closes a race the census could not have shown.
    seedOrphanRow({ sessionKey: "agent:main:aa:just-opened", updatedAt: new Date().toISOString() });
    seedOrphanRow({ sessionKey: "agent:main:aa:gone-session" });

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 1 });
    expect(locatorRow("agent:main:aa:just-opened")).toMatchObject({ state: "unindexed" });
    expect(locatorRow("agent:main:aa:gone-session")).toBeUndefined();
  });

  it("reclaims in bounded batches rather than in one transaction", () => {
    for (let index = 0; index < 20; index += 1) {
      seedOrphanRow({ sessionKey: `agent:main:aa:gone-${String(index).padStart(2, "0")}` });
    }

    expect(reclaimOrphanLocatorRows()).toBe(16);
    expect(locatorRowCount()).toBe(4);
    expect(reclaimOrphanLocatorRows()).toBe(4);
    expect(locatorRowCount()).toBe(0);
    expect(reclaimOrphanLocatorRows()).toBe(0);
  });

  it("drains while it finds full batches, then rests instead of scanning on every idle pick", () => {
    // The reclaim walks every locator row in key order until it has a batch,
    // so a pass that finds few reads the whole table: on mai, 10k rows on every
    // idle pick, ~1.2% of a core. It now runs once per rest after a short pass.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T08:00:00.000Z"));
    for (let index = 0; index < 20; index += 1) {
      seedOrphanRow({ sessionKey: `agent:main:aa:gone-${String(index).padStart(2, "0")}` });
    }

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 16 });
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 4 });

    // A new orphan waits for the rest: these idle picks do not touch the table.
    seedOrphanRow({ sessionKey: "agent:main:aa:gone-late" });
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
    vi.setSystemTime(Date.now() + LOCATOR_ORPHAN_RECLAIM_REST_MS_FOR_TESTS - 1_000);
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "idle" });
    expect(locatorRow("agent:main:aa:gone-late")).toMatchObject({ state: "unindexed" });

    vi.setSystemTime(Date.now() + 2_000);
    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 1 });
    expect(locatorRow("agent:main:aa:gone-late")).toBeUndefined();
  });

  it("does not starve a real candidate: indexing comes before reclaiming", () => {
    seedOrphanRow({ sessionKey: "agent:main:aa:gone-session" });
    seedSessionAtSchema({
      sessionId: "v6-session",
      sessionKey: "agent:main:aa:v6-session",
      count: 12,
      schemaVersion: 6,
      state: "unindexed",
    });

    expect(runSessionLocatorCatchupSlice()).toMatchObject({
      status: "ready",
      sessionKey: "agent:main:aa:v6-session",
    });
    expect(locatorRow("agent:main:aa:gone-session")).toMatchObject({ state: "unindexed" });

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 1 });
    expect(locatorRow("agent:main:aa:gone-session")).toBeUndefined();
  });

  it("leaves a live session's row alone however stuck it looks", () => {
    // The 4 rows on mai and 5 on the tenant that DO name a live session have no
    // history index at all, so 'unindexed' is the true answer for them. The
    // sweep must not tidy an honest state away. `sessionId` is NOT NULL in the
    // schema, and those rows carry the empty string: a chat that never ran a
    // turn and so was never allocated one.
    const now = "2026-08-02T10:00:00.000Z";
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, lastTextAt, createdAt, updatedAt)
         VALUES (?, '', NULL, ?, ?)`,
      )
      .run("agent:main:aa:never-ran", now, now);
    seedOrphanRow({ sessionKey: "agent:main:aa:never-ran" });
    seedOrphanRow({ sessionKey: "agent:main:aa:gone-session" });

    expect(runSessionLocatorCatchupSlice()).toEqual({ status: "reclaimed", rows: 1 });
    expect(locatorRow("agent:main:aa:never-ran")).toMatchObject({ state: "unindexed" });
    expect(locatorRow("agent:main:aa:gone-session")).toBeUndefined();
  });
});
