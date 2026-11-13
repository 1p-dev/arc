import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexBulkUpsert } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { listSessionEntriesPage } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { chatKindSqlCase } from "./session-kind.js";
import {
  backfillChatKinds,
  backfillChatKindsChunk,
  backfillLineageChunk,
  DEFAULT_KIND_BACKFILL_CHUNK,
  isLineageBackfillDone,
  readLineageBackfillCursor,
  resetLineageBackfill,
  resolveLineageBackfillStorePaths,
  runLineageBackfill,
} from "./session-lineage-backfill.js";

/**
 * The lineage backfill, including its cost on the 10k fixture.
 *
 * Existing tenants hold thousands of job and passthrough chats, and the brief's
 * rule is that none of them may see a boot stall. The measurement below is what
 * sets the chunk cap, so it is a real assertion rather than a note.
 */

const AGENT = "main";
const SCALE_COUNT = 10_000;
/** The key shape a team chat creates -- a helper, not an excluded kind. */
const TEAM_THREAD_KEY = `agent:${AGENT}:subagent:a2a-7a4acbb5-0000-4000-8000-000000000001`;

/**
 * The clock in the two scale cases below is a BACKSTOP, never the assertion.
 *
 * A step of this sweep reads 19 to 32 ms on the dev box; the same step read
 * 86 ms on a shared CI runner in the 0.3.237 battery, 181 ms in 0.3.245's and
 * 305 ms in 0.3.242's, and each time the only thing that had changed was how
 * busy the runner was. A millisecond ceiling on a shared box is a flake with a
 * countdown, so the ceiling here sits far above any healthy step and the
 * meaning is carried by the counts beside it: rows per synchronous step, and
 * loop turns per chunk. Both are decided by this code and the fixture, not by
 * the machine.
 */
const STEP_CEILING_MS = 1_000;

/**
 * The turns of the event loop that pass while `run` is in flight.
 *
 * A re-armed `setImmediate` runs once per iteration of the loop, so this counts
 * iterations. A COUNT, not a duration: a sweep that yields N times needs N
 * iterations to come back, so the floor is fixed by the number of chunks and a
 * slow box and a fast box answer the same. (A tick count over a fixed amount of
 * WORK is the opposite of this, and is how `transcript-warm.test.ts` came to
 * fail for the runner being quick.) A synchronous pass, which is what this is
 * guarding against, holds the loop for its whole length and scores zero.
 */
async function countLoopTurns<T>(run: () => Promise<T>): Promise<{ result: T; turns: number }> {
  let turns = 0;
  let stopped = false;
  const tick = (): void => {
    turns += 1;
    if (!stopped) {
      setImmediate(tick);
    }
  };
  setImmediate(tick);
  try {
    const result = await run();
    return { result, turns };
  } finally {
    stopped = true;
  }
}

let tempRoot = "";
let stateDir = "";
let previousStateDir: string | undefined;

function storePath(): string {
  return path.join(stateDir, "agents", AGENT, "sessions", "sessions.json");
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-lineage-backfill-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * Seed both stores: the authority by writing the legacy `sessions.json` and
 * letting the store's own one-time import bring it in (far faster than N
 * awaited upserts, and it exercises the real path), and the projection with a
 * matching unprojected row per chat, which is exactly the state a tenant
 * upgrading into this feature is in.
 */
function seed(entries: Record<string, SessionEntry>): void {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(entries), "utf8");
  const db = getChatCatalogDb();
  const insert = db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
     VALUES (?, ?, ?, '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z')`,
  );
  db.exec("BEGIN");
  for (const [key, entry] of Object.entries(entries)) {
    insert.run(key, entry.sessionId ?? `sid-${key}`, AGENT);
  }
  db.exec("COMMIT");
}

function projectionOf(key: string): { leadKey: string | null; rootKey: string | null; depth: number } {
  const row = getChatCatalogDb()
    .prepare("SELECT leadKey, rootKey, depth FROM session_index WHERE sessionKey = ?")
    .get(key) as { leadKey?: string | null; rootKey?: string | null; depth?: number } | undefined;
  return {
    leadKey: row?.leadKey ?? null,
    rootKey: row?.rootKey ?? null,
    depth: Number(row?.depth ?? 0),
  };
}

function kindOf(key: string): string {
  const row = getChatCatalogDb().prepare("SELECT chatKind FROM session_index WHERE sessionKey = ?").get(key) as
    | { chatKind?: string }
    | undefined;
  return String(row?.chatKind ?? "");
}

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: `sid-${Math.random()}`, updatedAt: 1_700_000_000_000, ...over } as SessionEntry;
}

describe("lineage backfill", () => {
  it("leaves a chat with no spawner as its own root at depth 0", async () => {
    seed({ "agent:main:chat:lead": entry() });
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf("agent:main:chat:lead")).toEqual({
      leadKey: null,
      rootKey: "agent:main:chat:lead",
      depth: 0,
    });
  });

  it("projects a helper onto its lead's team", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:subagent:a": entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
    });
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf("agent:main:subagent:a")).toEqual({
      leadKey: "agent:main:chat:lead",
      rootKey: "agent:main:chat:lead",
      depth: 1,
    });
  });

  it("carries the root down a three-level chain rather than re-rooting each level", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:subagent:a": entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
      "agent:main:subagent:b": entry({ updatedAt: 3, spawnedBy: "agent:main:subagent:a" }),
    });
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf("agent:main:subagent:b")).toEqual({
      leadKey: "agent:main:subagent:a",
      rootKey: "agent:main:chat:lead",
      depth: 2,
    });
  });

  it("reads parentSessionKey as a lead, not just spawnedBy", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:chat:child": entry({ updatedAt: 2, parentSessionKey: "agent:main:chat:lead" }),
    });
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf("agent:main:chat:child").depth).toBe(1);
  });

  it("terminates on a cycle instead of looping", async () => {
    seed({
      "agent:main:subagent:x": entry({ updatedAt: 1, spawnedBy: "agent:main:subagent:y" }),
      "agent:main:subagent:y": entry({ updatedAt: 2, spawnedBy: "agent:main:subagent:x" }),
    });
    const summary = await runLineageBackfill({ storePath: storePath() });
    expect(summary.scanned).toBe(2);
    expect(projectionOf("agent:main:subagent:x").depth).toBeLessThanOrEqual(8);
  });

  it("resumes from its cursor rather than starting over", async () => {
    const entries: Record<string, SessionEntry> = {};
    for (let i = 0; i < 25; i += 1) {
      entries[`agent:main:sess-${i}`] = entry({ updatedAt: 1_000 + i });
    }
    seed(entries);

    const first = await runLineageBackfill({ storePath: storePath(), chunkSize: 10, maxChunks: 1 });
    expect(first.scanned).toBe(10);
    expect(readLineageBackfillCursor(storePath())).toBe(10);
    expect(isLineageBackfillDone()).toBe(false);

    const second = await runLineageBackfill({ storePath: storePath(), chunkSize: 10 });
    expect(second.resumedFrom).toBe(10);
    // 15 remaining, not 25: the first ten are not read twice.
    expect(second.scanned).toBe(15);
    expect(isLineageBackfillDone()).toBe(true);
  });

  it("does nothing once done, so a restart never re-sweeps a finished store", async () => {
    seed({ "agent:main:chat:lead": entry() });
    await runLineageBackfill({ storePath: storePath() });
    const again = await runLineageBackfill({ storePath: storePath() });
    expect(again.scanned).toBe(0);
    expect(again.chunks).toBe(0);
  });

  it("never overwrites a filled projection with a chain it cannot walk to the top", async () => {
    // The lead's row is gone from the store, so the chain proves nothing above
    // it, and the spawn-time projection (written while the chain was whole)
    // stands. A chain that IS walkable corrects a filled row: see
    // session-lineage-cross-store.test.ts.
    seed({
      "agent:main:subagent:a": entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
    });
    getChatCatalogDb()
      .prepare("UPDATE session_index SET leadKey = ?, rootKey = ?, depth = 4 WHERE sessionKey = ?")
      .run("already", "already-root", "agent:main:subagent:a");
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf("agent:main:subagent:a")).toEqual({
      leadKey: "already",
      rootKey: "already-root",
      depth: 4,
    });
  });

  it("re-arms on reset, so a row the projection got wrong is repaired by the next sweep", async () => {
    // The one-off repair for the rows already wrong on a live tenant: the team
    // chat that landed with spawnedBy set and a `depth 0, leadKey NULL` row.
    // `session_index.reindex` calls resetLineageBackfill for exactly this.
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      [TEAM_THREAD_KEY]: entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
    });
    await runLineageBackfill({ storePath: storePath() });
    getChatCatalogDb()
      .prepare("UPDATE session_index SET leadKey = NULL, rootKey = NULL, depth = 0 WHERE sessionKey = ?")
      .run(TEAM_THREAD_KEY);

    // Without the re-arm the sweep is done and refuses to look again.
    const finished = await runLineageBackfill({ storePath: storePath() });
    expect(finished.scanned).toBe(0);
    expect(projectionOf(TEAM_THREAD_KEY).depth).toBe(0);

    resetLineageBackfill();
    expect(isLineageBackfillDone()).toBe(false);
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf(TEAM_THREAD_KEY)).toEqual({
      leadKey: "agent:main:chat:lead",
      rootKey: "agent:main:chat:lead",
      depth: 1,
    });
    expect(kindOf(TEAM_THREAD_KEY)).toBe("helper");
  });

  it("sweeps the 10k fixture in bounded chunks, handing the loop back between them", async () => {
    const entries: Record<string, SessionEntry> = {};
    entries[`agent:${AGENT}:main`] = entry({ updatedAt: 1 });
    // A team-chat thread key among them: `isTeamExcludedSessionKey` must NOT
    // exclude it (it is a chat spawned by a chat, which is the definition of a
    // helper), and it carries spawnedBy with no stored depth, which is the
    // exact state of the row the operator hit on mai.
    entries[TEAM_THREAD_KEY] = entry({ updatedAt: 2, spawnedBy: `agent:${AGENT}:main` });
    for (let i = 0; i < SCALE_COUNT; i += 1) {
      // One in five is a helper, which is the shape of a tenant that runs jobs.
      entries[`agent:${AGENT}:sess-${i}`] = entry({
        updatedAt: 1_700_000_000_000 + i,
        spawnedBy: i % 5 === 0 ? `agent:${AGENT}:main` : undefined,
      });
    }
    seed(entries);

    const CHUNK = 200;
    const started = performance.now();
    const { result: summary, turns } = await countLoopTurns(() =>
      runLineageBackfill({ storePath: storePath(), chunkSize: CHUNK }),
    );
    const elapsedMs = performance.now() - started;

    expect(summary.scanned).toBe(SCALE_COUNT + 2);
    expect(isLineageBackfillDone()).toBe(true);
    // A row with spawnedBy and no stored depth is a helper of depth 1.
    expect(projectionOf(`agent:${AGENT}:sess-0`).depth).toBe(1);
    expect(projectionOf(`agent:${AGENT}:sess-1`).depth).toBe(0);
    expect(projectionOf(TEAM_THREAD_KEY)).toEqual({
      leadKey: `agent:${AGENT}:main`,
      rootKey: `agent:${AGENT}:main`,
      depth: 1,
    });
    expect(kindOf(TEAM_THREAD_KEY)).toBe("helper");

    const perChunkMs = elapsedMs / Math.max(1, summary.chunks);
    // process.stdout, not console: the parallel runner intercepts console, and
    // these numbers are the point of the test rather than decoration -- they are
    // what sets the chunk cap, and they have to be readable in a run's output
    // whether it passes or fails, so they are written before the assertions.
    process.stdout.write(
      `[lineage-backfill] 10k fixture: ${summary.scanned} rows, ${summary.projected} projected, ` +
        `${summary.chunks} chunks, ${turns} loop turns, ${elapsedMs.toFixed(0)}ms total, ` +
        `${perChunkMs.toFixed(1)}ms/chunk\n`,
    );

    // What protects a boot is the shape of the sweep, not its total: bounded
    // work per synchronous step, and the loop free between the steps. Both are
    // counted here rather than timed.
    //
    // Bounded: 10,002 rows could not have been read in fewer than 51 chunks, so
    // no step read more than the cap however large the store gets.
    expect(summary.chunks).toBeGreaterThanOrEqual(SCALE_COUNT / CHUNK);
    expect(summary.scanned).toBeLessThanOrEqual(summary.chunks * CHUNK);
    // Free: the loop came round at least once per gap between the chunks. An
    // unchunked sweep is one synchronous step and gives it no turn at all.
    expect(turns).toBeGreaterThanOrEqual(summary.chunks - 1);

    // The clock, kept only as a backstop above any healthy run.
    expect(perChunkMs).toBeLessThan(STEP_CEILING_MS);
  });

  it("survives a projection rebuild that recreates the row", async () => {
    // The failure this guards: a reindex recreates a row, the new row defaults
    // to depth 0, and every helper the tenant has reappears as a lead in the
    // sidebar's default view. Two defences, both asserted here -- the rebuild
    // carries lineage when it knows it, and re-arming the sweep refills it from
    // the spawnedBy chain when it does not.
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:subagent:a": entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
    });
    await runLineageBackfill({ storePath: storePath() });
    const before = projectionOf("agent:main:subagent:a");
    expect(before.depth).toBe(1);

    // A rebuild that recreates the row knowing nothing about lineage.
    getChatCatalogDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run("agent:main:subagent:a");
    sessionIndexBulkUpsert([{ sessionKey: "agent:main:subagent:a", sessionId: "sid-a" }]);
    expect(projectionOf("agent:main:subagent:a").depth).toBe(0);

    // Re-armed and swept: the lineage comes back, identical.
    resetLineageBackfill();
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf("agent:main:subagent:a")).toEqual(before);
  });

  it("lets a rebuild carry lineage straight onto a recreated row", () => {
    seed({ "agent:main:subagent:a": entry({ spawnedBy: "agent:main:chat:lead" }) });
    getChatCatalogDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run("agent:main:subagent:a");
    sessionIndexBulkUpsert([
      {
        sessionKey: "agent:main:subagent:a",
        sessionId: "sid-a",
        leadKey: "agent:main:chat:lead",
        rootKey: "agent:main:chat:lead",
        depth: 1,
      },
    ]);
    expect(projectionOf("agent:main:subagent:a")).toEqual({
      leadKey: "agent:main:chat:lead",
      rootKey: "agent:main:chat:lead",
      depth: 1,
    });
  });

  it("never lets a rebuild that knows less overwrite a row that knows more", () => {
    seed({ "agent:main:subagent:a": entry({ spawnedBy: "agent:main:chat:lead" }) });
    getChatCatalogDb()
      .prepare("UPDATE session_index SET leadKey = ?, rootKey = ?, depth = 2 WHERE sessionKey = ?")
      .run("agent:main:subagent:x", "agent:main:chat:root", "agent:main:subagent:a");
    sessionIndexBulkUpsert([{ sessionKey: "agent:main:subagent:a", sessionId: "sid-a" }]);
    expect(projectionOf("agent:main:subagent:a")).toEqual({
      leadKey: "agent:main:subagent:x",
      rootKey: "agent:main:chat:root",
      depth: 2,
    });
  });

  it("classifies every kind, and is idempotent on a second run", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:subagent:a": entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
      "agent:main:cron:nightly:run:x": entry({ updatedAt: 3 }),
      "agent:main:flowdown:run-1": entry({ updatedAt: 4 }),
      "agent:passthrough:openai:x": entry({ updatedAt: 5 }),
      "agent:passthrough:aa:mine": entry({ updatedAt: 6 }),
    });
    await runLineageBackfill({ storePath: storePath() });

    expect(kindOf("agent:main:chat:lead")).toBe("chat");
    expect(kindOf("agent:main:subagent:a")).toBe("helper");
    expect(kindOf("agent:main:cron:nightly:run:x")).toBe("scheduled");
    expect(kindOf("agent:main:flowdown:run-1")).toBe("flow");
    expect(kindOf("agent:passthrough:openai:x")).toBe("api");
    // The operator's own passthrough chat is an ordinary chat.
    expect(kindOf("agent:passthrough:aa:mine")).toBe("chat");

    // Idempotent by construction, not by a marker: a second pass finds nothing
    // to change because the value is a pure function of the key and the depth.
    expect((await backfillChatKinds()).reclassified).toBe(0);
  });

  it("never files an excluded kind as a helper, even with a lead on the row", async () => {
    // A scheduled run started from a chat does carry spawnedBy. The kind wins.
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:cron:nightly:run:x": entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
    });
    await runLineageBackfill({ storePath: storePath() });
    expect(kindOf("agent:main:cron:nightly:run:x")).toBe("scheduled");
    expect(projectionOf("agent:main:cron:nightly:run:x").depth).toBe(0);
  });

  it("reclassifies the 10k fixture a chunk at a time, never the whole table in one step", async () => {
    // This was one UPDATE over the whole table, defended as "milliseconds on a
    // tenant-sized store". On tenant-1a2b3c4e it reclassified 1,345 rows in 612 ms
    // and the gateway logged `[event-loop] blocked for 821ms` across it: one
    // statement is one synchronous step whatever it does inside.
    //
    // So what a boot feels is the WORK in one synchronous step and the turns
    // the loop gets between steps, and this code decides both. The step's
    // duration it does not decide -- see STEP_CEILING_MS -- so the assertions
    // here count rows and loop turns and leave the clock as a backstop.
    const entries: Record<string, SessionEntry> = {};
    entries[`agent:${AGENT}:main`] = entry({ updatedAt: 1 });
    for (let i = 0; i < SCALE_COUNT; i += 1) {
      const n = i % 5;
      const key =
        n === 1
          ? `agent:${AGENT}:cron:job:run:${i}`
          : n === 2
            ? `agent:${AGENT}:flowdown:run-${i}`
            : n === 3
              ? `agent:passthrough:openai:${i}`
              : `agent:${AGENT}:sess-${i}`;
      entries[key] = entry({ updatedAt: 1_700_000_000_000 + i });
    }
    seed(entries);

    // The unchunked answer, taken before anything is written: the count of rows
    // the one-statement version would have changed.
    const derived = chatKindSqlCase("sessionKey", "depth");
    const expected = Number(
      (
        getChatCatalogDb()
          .prepare(`SELECT COUNT(*) AS n FROM session_index WHERE chatKind IS NOT (${derived})`)
          .get() as { n?: number }
      )?.n ?? 0,
    );
    expect(expected).toBeGreaterThan(SCALE_COUNT / 2);

    let afterRowId = 0;
    let reclassified = 0;
    let chunks = 0;
    let widestStepRows = 0;
    let widestStepWrites = 0;
    let worstStepMs = 0;
    for (;;) {
      const startedAt = performance.now();
      const chunk = backfillChatKindsChunk({ afterRowId, chunkSize: DEFAULT_KIND_BACKFILL_CHUNK });
      worstStepMs = Math.max(worstStepMs, performance.now() - startedAt);
      widestStepRows = Math.max(widestStepRows, chunk.scanned);
      widestStepWrites = Math.max(widestStepWrites, chunk.reclassified);
      reclassified += chunk.reclassified;
      afterRowId = chunk.nextRowId;
      chunks += 1;
      if (chunk.done) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    process.stdout.write(
      `[chat-kind-backfill] 10k fixture: ${reclassified} reclassified over ${chunks} chunk(s), ` +
        `widest step ${widestStepRows} read / ${widestStepWrites} written, ` +
        `worst step ${worstStepMs.toFixed(1)}ms\n`,
    );
    // Same answer as the one statement, row for row.
    expect(reclassified).toBe(expected);

    // The assertion that carries the meaning, and the first one here so that a
    // regression reads as itself: whatever the table holds, one synchronous
    // step reads at most a chunk and writes at most a chunk. The one-statement
    // version scores 10,001 read and 6,000 written in a single step. The line
    // above is the control that this is not vacuous -- more than half the table
    // really does need rewriting -- and the equality is the control that the
    // steps are full chunks rather than a cap satisfied by doing nothing.
    expect(widestStepRows).toBe(DEFAULT_KIND_BACKFILL_CHUNK);
    expect(widestStepWrites).toBeLessThanOrEqual(DEFAULT_KIND_BACKFILL_CHUNK);
    expect(chunks).toBeGreaterThanOrEqual(SCALE_COUNT / DEFAULT_KIND_BACKFILL_CHUNK);
    // The clock, kept only as a backstop above any healthy step.
    expect(worstStepMs).toBeLessThan(STEP_CEILING_MS);

    // And nothing left behind: the unchunked statement now finds no row to
    // change, which is the equivalence stated as the database sees it.
    const leftovers = getChatCatalogDb()
      .prepare(`UPDATE session_index SET chatKind = ${derived} WHERE chatKind IS NOT (${derived})`)
      .run();
    expect(Number(leftovers.changes ?? 0)).toBe(0);

    // The other half of "it cannot stall a boot", on the real driver rather
    // than on this loop: it hands the event loop a turn between its chunks. Two
    // counts, both fixed by the fixture; a busy runner moves neither. An
    // unchunked pass is one synchronous step and scores zero turns.
    const { result: second, turns } = await countLoopTurns(() =>
      backfillChatKinds({ chunkSize: DEFAULT_KIND_BACKFILL_CHUNK }),
    );
    process.stdout.write(
      `[chat-kind-backfill] driver: ${second.chunks} chunk(s), ${turns} loop turns, ${second.elapsedMs}ms\n`,
    );
    expect(second.chunks).toBeGreaterThanOrEqual(SCALE_COUNT / DEFAULT_KIND_BACKFILL_CHUNK);
    expect(turns).toBeGreaterThanOrEqual(second.chunks - 1);
    // And it re-walked every row of the fixture to write nothing, which is the
    // one-time semantics stated where the walking is measured.
    expect(second.scanned).toBe(SCALE_COUNT + 1);
    expect(second.reclassified).toBe(0);
  });

  it("keeps the one-time semantics: the sweep's kinds pass writes nothing on a second run", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:subagent:a": entry({ updatedAt: 2, spawnedBy: "agent:main:chat:lead" }),
      "agent:main:cron:nightly:run:x": entry({ updatedAt: 3 }),
    });
    const first = await runLineageBackfill({ storePath: storePath() });
    expect(first.scanned).toBe(3);
    expect(isLineageBackfillDone()).toBe(true);
    expect(kindOf("agent:main:subagent:a")).toBe("helper");

    const second = await runLineageBackfill({ storePath: storePath() });
    expect(second.scanned).toBe(0);
    expect(second.chunks).toBe(0);
    expect((await backfillChatKinds()).reclassified).toBe(0);
    expect(kindOf("agent:main:subagent:a")).toBe("helper");
  });

  it("picks up a row inserted after the cursor passed its neighbours", async () => {
    // rowid, not OFFSET: a row written mid-sweep lands after the cursor instead
    // of shifting the rows under it.
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:cron:nightly:run:x": entry({ updatedAt: 2 }),
    });
    const firstChunk = backfillChatKindsChunk({ afterRowId: 0, chunkSize: 1 });
    expect(firstChunk.done).toBe(false);
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
         VALUES (?, ?, ?, '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z')`,
      )
      .run("agent:main:flowdown:late", "sid-late", AGENT);

    let afterRowId = firstChunk.nextRowId;
    for (;;) {
      const chunk = backfillChatKindsChunk({ afterRowId, chunkSize: 1 });
      afterRowId = chunk.nextRowId;
      if (chunk.done) {
        break;
      }
    }
    expect(kindOf("agent:main:flowdown:late")).toBe("flow");
    expect(kindOf("agent:main:cron:nightly:run:x")).toBe("scheduled");
  });

  it("reports a chunk's own progress so a driver can pace itself", () => {
    const entries: Record<string, SessionEntry> = {};
    for (let i = 0; i < 5; i += 1) {
      entries[`agent:main:sess-${i}`] = entry({ updatedAt: 1_000 + i });
    }
    seed(entries);
    const chunk = backfillLineageChunk({ storePath: storePath(), offset: 0, chunkSize: 2 });
    expect(chunk).toMatchObject({ scanned: 2, nextOffset: 2, done: false });
  });
});

describe("harness chats", () => {
  const harnessEntry = (mode: "persistent" | "oneshot", over: Partial<SessionEntry> = {}) =>
    entry({
      spawnedBy: "agent:main:chat:lead",
      acp: { backend: "acpx", agent: "claude", runtimeSessionName: "s", mode, state: "idle", lastActivityAt: 1 },
      ...over,
    });

  it("copies the mode onto the row, so a chat the operator can type into lists as a chat and a one-shot stays a helper", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:acp:typed": harnessEntry("persistent", { updatedAt: 2 }),
      "agent:main:acp:once": harnessEntry("oneshot", { updatedAt: 3 }),
    });

    await runLineageBackfill({ storePath: storePath() });

    expect(kindOf("agent:main:acp:typed")).toBe("chat");
    expect(kindOf("agent:main:acp:once")).toBe("helper");
    // The team is unchanged: it is still the lead's helper.
    expect(projectionOf("agent:main:acp:typed")).toMatchObject({ leadKey: "agent:main:chat:lead", depth: 1 });
  });

  it("writes nothing on a second run", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
      "agent:main:acp:typed": harnessEntry("persistent", { updatedAt: 2 }),
    });
    await runLineageBackfill({ storePath: storePath() });
    resetLineageBackfill();

    const again = await runLineageBackfill({ storePath: storePath() });

    expect(again.projected).toBe(0);
    expect(kindOf("agent:main:acp:typed")).toBe("chat");
  });
});

describe("every namespace of the shared store", () => {
  const OTHER_AGENT = "designer";
  const OTHER_HELPER_KEY = `agent:${OTHER_AGENT}:subagent:a2a-27d393f1-0000-4000-8000-000000000002`;
  const LEAD_KEY = `agent:${AGENT}:aa:27d393f1-lead`;
  function otherStorePath(): string {
    return path.join(stateDir, "agents", OTHER_AGENT, "sessions", "sessions.json");
  }

  it("projects a helper another agent owns, whose lead lives in the main namespace (tenant-1a2b3c4e, 0.3.238)", async () => {
    seed({ [LEAD_KEY]: entry() });
    fs.mkdirSync(path.dirname(otherStorePath()), { recursive: true });
    fs.writeFileSync(otherStorePath(), JSON.stringify({ [OTHER_HELPER_KEY]: entry({ spawnedBy: LEAD_KEY }) }), "utf8");
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(OTHER_HELPER_KEY, "sid-other", OTHER_AGENT, 1, 1);

    // The 0.3.238 shape: only the main namespace swept, marker written.
    await runLineageBackfill({ storePath: storePath() });
    expect(projectionOf(OTHER_HELPER_KEY)).toMatchObject({ leadKey: null, depth: 0 });

    // The fix: a fresh marker generation walks every namespace the store holds.
    // (The fixture seeds namespaces as legacy sessions.json files; production
    // rows are already in the shared store, so touch the second store once to
    // import it the way its first read would.)
    listSessionEntriesPage(otherStorePath(), { limit: 1, offset: 0, order: "oldest" });
    resetLineageBackfill();
    const paths = resolveLineageBackfillStorePaths(undefined);
    expect(paths).toEqual(expect.arrayContaining([storePath(), otherStorePath()]));
    const summary = await runLineageBackfill({ storePaths: paths });
    expect(summary.chunks).toBeGreaterThanOrEqual(2);
    expect(projectionOf(OTHER_HELPER_KEY)).toMatchObject({ leadKey: LEAD_KEY, rootKey: LEAD_KEY, depth: 1 });
    expect(kindOf(OTHER_HELPER_KEY)).toBe("helper");
    expect(isLineageBackfillDone()).toBe(true);

    // Second pass: nothing to do.
    const again = await runLineageBackfill({ storePaths: paths });
    expect(again.chunks).toBe(0);
  });

  it("the v1 marker of 0.3.238 does not stop the v2 sweep", async () => {
    getChatCatalogDb()
      .prepare(`INSERT INTO player_one_meta (key, value) VALUES (?, ?)`)
      .run("session_lineage_backfill:done", "2026-09-15T14:59:39.304Z");
    seed({ [LEAD_KEY]: entry() });
    expect(isLineageBackfillDone()).toBe(false);
    const summary = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });
    expect(summary.chunks).toBeGreaterThan(0);
    expect(isLineageBackfillDone()).toBe(true);
  });
});
