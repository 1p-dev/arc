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

let tempRoot = "";
let stateDir = "";
let previousStateDir: string | undefined;

function storePath(): string {
  return path.join(stateDir, "agents", AGENT, "sessions", "sessions.json");
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "easy-lineage-backfill-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.EASY_STATE_DIR;
  process.env.EASY_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "easy.db"));
  clearConfigCache();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.EASY_STATE_DIR;
  } else {
    process.env.EASY_STATE_DIR = previousStateDir;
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

  it("never overwrites a projection that is already filled", async () => {
    seed({
      "agent:main:chat:lead": entry({ updatedAt: 1 }),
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

  it("sweeps the 10k fixture in bounded chunks, with no chunk long enough to stall a boot", async () => {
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

    const started = performance.now();
    const summary = await runLineageBackfill({ storePath: storePath(), chunkSize: 200 });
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

    // What actually protects a boot is the per-chunk cost, not the total: the
    // sweep yields between chunks, so the event loop is free in between. A
    // generous ceiling that only trips on a real regression, not on a busy
    // runner (the lesson from the #727 scale suite).
    const perChunkMs = elapsedMs / Math.max(1, summary.chunks);
    expect(perChunkMs).toBeLessThan(150);
    expect(summary.chunks).toBeGreaterThanOrEqual(SCALE_COUNT / 200);
    // process.stdout, not console: the parallel runner intercepts console and
    // this number is the point of the test, not decoration. It is what sets the
    // chunk cap, so it has to be readable in a run's output.
    process.stdout.write(
      `[lineage-backfill] 10k fixture: ${summary.scanned} rows, ${summary.projected} projected, ` +
        `${summary.chunks} chunks, ${elapsedMs.toFixed(0)}ms total, ${perChunkMs.toFixed(1)}ms/chunk\n`,
    );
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

  it("reclassifies the 10k fixture in chunks, none of them long enough to stall the loop", async () => {
    // This was one UPDATE over the whole table, defended as "milliseconds on a
    // tenant-sized store". On ai.host.example.com it reclassified 1,345 rows in 612 ms
    // and the gateway logged `[event-loop] blocked for 821ms` across it: one
    // statement is one synchronous step whatever it does inside. The ceiling
    // below is per STEP, measured on a monotonic clock, which is the number
    // that decides whether a boot stalls.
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
    let worstStepMs = 0;
    for (;;) {
      const startedAt = performance.now();
      const chunk = backfillChatKindsChunk({ afterRowId, chunkSize: DEFAULT_KIND_BACKFILL_CHUNK });
      worstStepMs = Math.max(worstStepMs, performance.now() - startedAt);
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
        `worst step ${worstStepMs.toFixed(1)}ms\n`,
    );
    // Same answer as the one statement, row for row.
    expect(reclassified).toBe(expected);
    expect(chunks).toBeGreaterThanOrEqual(SCALE_COUNT / DEFAULT_KIND_BACKFILL_CHUNK);
    // 150, not 50: a shared CI runner read 86 ms once on a chunk that reads
    // 19 to 32 ms here, and the claim is "no chunk stalls the loop", which
    // 150 still proves (the per-chunk bound above is 150 too).
    expect(worstStepMs).toBeLessThan(150);

    // And nothing left behind: the unchunked statement now finds no row to
    // change, which is the equivalence stated as the database sees it.
    const leftovers = getChatCatalogDb()
      .prepare(`UPDATE session_index SET chatKind = ${derived} WHERE chatKind IS NOT (${derived})`)
      .run();
    expect(Number(leftovers.changes ?? 0)).toBe(0);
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

describe("every namespace of the shared store", () => {
  const OTHER_AGENT = "designer";
  const OTHER_HELPER_KEY = `agent:${OTHER_AGENT}:subagent:a2a-27d393f1-0000-4000-8000-000000000002`;
  const LEAD_KEY = `agent:${AGENT}:aa:27d393f1-lead`;
  function otherStorePath(): string {
    return path.join(stateDir, "agents", OTHER_AGENT, "sessions", "sessions.json");
  }

  it("projects a helper another agent owns, whose lead lives in the main namespace (ai.host.example.com, 0.3.238)", async () => {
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
      .prepare(`INSERT INTO easy_meta (key, value) VALUES (?, ?)`)
      .run("session_lineage_backfill:done", "2026-09-15T14:59:39.304Z");
    seed({ [LEAD_KEY]: entry() });
    expect(isLineageBackfillDone()).toBe(false);
    const summary = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });
    expect(summary.chunks).toBeGreaterThan(0);
    expect(isLineageBackfillDone()).toBe(true);
  });
});
