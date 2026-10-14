import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSessionTeam } from "../chat-catalog/session-team.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache, type PlayerOneConfig } from "../config/config.js";
import { closeSessionsDb, dbUpsertEntry, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { listSessionEntriesPage } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import {
  backfillLineageChunk,
  createLineageBackfillMemo,
  isLineageBackfillDone,
  resetLineageBackfill,
  resolveLineageBackfillStorePaths,
  runLineageBackfill,
} from "./session-lineage-backfill.js";
import { projectSessionLineage, readLeadEntryFromStore } from "./session-lineage-stamp.js";
import {
  type LineageEntryReader,
  lineageFromEntry,
  MAX_LINEAGE_DEPTH,
  resolveLineageChain,
} from "./session-lineage.js";

/**
 * Lineage across stores and batches (operator ruling, 2026-10-13).
 *
 * The family on mai, in key shape: a main-agent chat opened a coordinator job,
 * the job opened a team chat in the main agent (REMOVE NOTES, pinned), and that
 * chat opened helpers owned by two other agents. Five rows across four agent
 * namespaces, none of them carrying a stamped root. The lineage sweep (v2) looked
 * a lead up only in the chunk in hand, so the team chat rooted at the job one
 * level short, its helpers inherited that, and the sweep only ever filled empty
 * rows, so nothing corrected it.
 */

const ROOT = "agent:main:aa:6f1d0c2e-root";
const JOB = "agent:coordinator:subagent:job-6f1d0c2e-0000-4000-8000-000000000001";
const PINNED = "agent:main:subagent:a2a-6f1d0c2e-0000-4000-8000-000000000002";
const HELPER_A = "agent:flowdown-compiler:subagent:a2a-6f1d0c2e-0000-4000-8000-000000000003";
const HELPER_B = "agent:flowdown-compile-coordinator:subagent:a2a-6f1d0c2e-0000-4000-8000-000000000004";
/** An unrelated, correctly projected two-level team. */
const OTHER_LEAD = "agent:main:aa:6f1d0c2e-other";
const OTHER_HELPER = "agent:main:subagent:a2a-6f1d0c2e-0000-4000-8000-000000000005";

const EMPTY_CFG = {} as PlayerOneConfig;

let tempRoot = "";
let stateDir = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-lineage-cross-store-"));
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

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: `sid-${Math.random()}`, updatedAt: 1_700_000_000_000, ...over } as SessionEntry;
}

function storePathFor(agentId: string): string {
  return path.join(stateDir, "agents", agentId, "sessions", "sessions.json");
}

/**
 * Seed one agent's namespace through the store's own legacy import, then touch
 * it once so the shared store lists the namespace, as a production store
 * already does.
 */
function seedAgentStore(agentId: string, entries: Record<string, SessionEntry>): void {
  const file = storePathFor(agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries), "utf8");
  listSessionEntriesPage(file, { limit: 1, offset: 0, order: "oldest" });
}

function seedCatalogueRow(
  sessionKey: string,
  lineage?: { leadKey: string | null; rootKey: string; depth: number },
): void {
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z')`,
    )
    .run(
      sessionKey,
      `sid-${sessionKey}`,
      sessionKey.split(":")[1] ?? "main",
      lineage?.leadKey ?? null,
      lineage?.rootKey ?? null,
      lineage?.depth ?? 0,
    );
}

function projectionOf(key: string): { leadKey: string | null; rootKey: string | null; depth: number } {
  const row = getChatCatalogDb()
    .prepare("SELECT leadKey, rootKey, depth FROM session_index WHERE sessionKey = ?")
    .get(key) as { leadKey?: string | null; rootKey?: string | null; depth?: number } | undefined;
  return { leadKey: row?.leadKey ?? null, rootKey: row?.rootKey ?? null, depth: Number(row?.depth ?? 0) };
}

/** The mai family's authority rows: parent links only, no stamped root. */
function seedFamily(): void {
  seedAgentStore("main", {
    [ROOT]: entry({ updatedAt: 1 }),
    [PINNED]: entry({ updatedAt: 3, spawnedBy: JOB, parentSessionKey: JOB }),
    [OTHER_LEAD]: entry({ updatedAt: 6 }),
    [OTHER_HELPER]: entry({ updatedAt: 7, spawnedBy: OTHER_LEAD }),
  });
  seedAgentStore("coordinator", { [JOB]: entry({ updatedAt: 2, spawnedBy: ROOT, spawnDepth: 1 }) });
  seedAgentStore("flowdown-compiler", {
    [HELPER_A]: entry({ updatedAt: 4, spawnedBy: PINNED, parentSessionKey: PINNED }),
  });
  seedAgentStore("flowdown-compile-coordinator", {
    [HELPER_B]: entry({ updatedAt: 5, spawnedBy: PINNED, parentSessionKey: PINNED }),
  });
}

/**
 * Record every statement that writes a lineage column, whether or not the
 * value changes. Independent of the sweep's own counts, so "left untouched"
 * is proven by the database rather than by the code under test.
 */
function auditLineageWrites(): { keys: () => string[]; clear: () => void } {
  const db = getChatCatalogDb();
  db.exec("CREATE TEMP TABLE IF NOT EXISTS lineage_write_audit (sessionKey TEXT)");
  db.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS lineage_write_audit_trigger
       AFTER UPDATE OF leadKey, rootKey, depth ON main.session_index
     BEGIN
       INSERT INTO lineage_write_audit (sessionKey) VALUES (NEW.sessionKey);
     END`,
  );
  return {
    keys: () =>
      (db.prepare("SELECT sessionKey FROM lineage_write_audit ORDER BY rowid").all() as Array<{ sessionKey: string }>)
        .map((row) => row.sessionKey)
        .toSorted(),
    clear: () => {
      db.exec("DELETE FROM lineage_write_audit");
    },
  };
}

describe("a lead outside the batch", () => {
  it("roots a chat whose parent is in another agent's store at the true root and depth", async () => {
    seedFamily();
    for (const key of [ROOT, JOB, PINNED, HELPER_A, HELPER_B, OTHER_LEAD, OTHER_HELPER]) {
      seedCatalogueRow(key);
    }

    // The control: the chunk-only lookup v2 used gives the answer mai holds.
    // Without it this test could pass for a fixture that never crossed a batch.
    const chunkOnly = backfillLineageChunk({
      storePath: storePathFor("main"),
      offset: 0,
      chunkSize: 1,
      readEntry: () => undefined,
    });
    expect(chunkOnly.scanned).toBe(1);
    const v2Answer = backfillLineageChunk({
      storePath: storePathFor("main"),
      offset: 1,
      chunkSize: 1,
      readEntry: () => undefined,
    });
    expect(v2Answer.projected).toBe(1);
    expect(projectionOf(PINNED)).toEqual({ leadKey: JOB, rootKey: JOB, depth: 1 });
    getChatCatalogDb().prepare("UPDATE session_index SET leadKey = NULL, rootKey = NULL, depth = 0").run();

    // One row per batch, and the default agent swept first: PINNED is reached
    // before the coordinator namespace that holds its lead has been read at all.
    const paths = resolveLineageBackfillStorePaths(undefined);
    expect(paths[0]).toBe(storePathFor("main"));
    expect(paths).toEqual(expect.arrayContaining([storePathFor("coordinator"), storePathFor("flowdown-compiler")]));
    const summary = await runLineageBackfill({ storePaths: paths, chunkSize: 1 });
    expect(summary.scanned).toBe(7);

    expect(projectionOf(JOB)).toEqual({ leadKey: ROOT, rootKey: ROOT, depth: 1 });
    expect(projectionOf(PINNED)).toEqual({ leadKey: JOB, rootKey: ROOT, depth: 2 });
    expect(projectionOf(HELPER_A)).toEqual({ leadKey: PINNED, rootKey: ROOT, depth: 3 });
    expect(projectionOf(HELPER_B)).toEqual({ leadKey: PINNED, rootKey: ROOT, depth: 3 });
    expect(projectionOf(OTHER_HELPER)).toEqual({ leadKey: OTHER_LEAD, rootKey: OTHER_LEAD, depth: 1 });

    // What the operator sees through session_team.get: the job lists the
    // pinned chat as its helper, and the pinned chat's lead chain reaches the
    // real root.
    const jobTeam = readSessionTeam({ sessionKey: JOB, minHelpers: 10 });
    expect(jobTeam.totalHelpers).toBe(1);
    expect(jobTeam.helpers.active.map((row) => row.key)).toEqual([PINNED]);
    const pinnedTeam = readSessionTeam({ sessionKey: PINNED, minHelpers: 10 });
    expect(pinnedTeam.rootKey).toBe(ROOT);
    expect(pinnedTeam.leads.map((row) => row.key)).toEqual([ROOT, JOB]);
    expect(pinnedTeam.totalHelpers).toBe(2);
  });

  it("finds a parent in an earlier batch after a restart, with nothing remembered", async () => {
    const lead = "agent:main:aa:6f1d0c2e-resume";
    const mid = "agent:main:subagent:a2a-6f1d0c2e-resume-mid";
    const leaf = "agent:main:subagent:a2a-6f1d0c2e-resume-leaf";
    seedAgentStore("main", {
      [lead]: entry({ updatedAt: 1 }),
      [mid]: entry({ updatedAt: 2, spawnedBy: lead }),
      [leaf]: entry({ updatedAt: 3, spawnedBy: mid }),
    });
    for (const key of [lead, mid, leaf]) {
      seedCatalogueRow(key);
    }
    const first = await runLineageBackfill({ storePath: storePathFor("main"), chunkSize: 1, maxChunks: 2 });
    expect(first.scanned).toBe(2);
    expect(isLineageBackfillDone()).toBe(false);

    // A new run is a new memo: the leaf's lead was only ever in an earlier chunk.
    const second = await runLineageBackfill({ storePath: storePathFor("main"), chunkSize: 1 });
    expect(second.resumedFrom).toBe(2);
    expect(projectionOf(leaf)).toEqual({ leadKey: mid, rootKey: lead, depth: 2 });
  });
});

describe("the v3 sweep corrects what v2 left", () => {
  /** mai's catalogue as v2 left it: the pinned chat and its helpers a level short. */
  function seedV2Catalogue(): void {
    seedCatalogueRow(ROOT, { leadKey: null, rootKey: ROOT, depth: 0 });
    seedCatalogueRow(JOB, { leadKey: ROOT, rootKey: ROOT, depth: 1 });
    seedCatalogueRow(PINNED, { leadKey: JOB, rootKey: JOB, depth: 1 });
    seedCatalogueRow(HELPER_A, { leadKey: PINNED, rootKey: JOB, depth: 2 });
    seedCatalogueRow(HELPER_B, { leadKey: PINNED, rootKey: JOB, depth: 2 });
    seedCatalogueRow(OTHER_LEAD, { leadKey: null, rootKey: OTHER_LEAD, depth: 0 });
    seedCatalogueRow(OTHER_HELPER, { leadKey: OTHER_LEAD, rootKey: OTHER_LEAD, depth: 1 });
    // And v2's done markers, as every install that ran it carries.
    const meta = getChatCatalogDb().prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)");
    meta.run("session_lineage_backfill:v2:done", "2026-09-16T00:00:00.000Z");
    meta.run("session_lineage_backfill:v2:cursor:main", "4");
    meta.run("session_lineage_backfill:v2:cursor:main:done", "1");
  }

  it("re-stamps the stale rows and leaves the correct ones untouched", async () => {
    seedFamily();
    seedV2Catalogue();
    const audit = auditLineageWrites();
    expect(isLineageBackfillDone()).toBe(false);

    const summary = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });

    expect(summary.scanned).toBe(7);
    expect(summary.corrected).toBe(3);
    expect(summary.projected).toBe(3);
    expect(isLineageBackfillDone()).toBe(true);
    expect(projectionOf(PINNED)).toEqual({ leadKey: JOB, rootKey: ROOT, depth: 2 });
    expect(projectionOf(HELPER_A)).toEqual({ leadKey: PINNED, rootKey: ROOT, depth: 3 });
    expect(projectionOf(HELPER_B)).toEqual({ leadKey: PINNED, rootKey: ROOT, depth: 3 });
    expect(projectionOf(JOB)).toEqual({ leadKey: ROOT, rootKey: ROOT, depth: 1 });
    expect(projectionOf(OTHER_HELPER)).toEqual({ leadKey: OTHER_LEAD, rootKey: OTHER_LEAD, depth: 1 });
    // No statement so much as touched a row that was already right.
    expect(audit.keys()).toEqual([HELPER_A, HELPER_B, PINNED].toSorted());
  });

  it("is a no-op on a second run, and writes nothing even when re-armed", async () => {
    seedFamily();
    seedV2Catalogue();
    await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });
    const audit = auditLineageWrites();

    const again = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });
    expect(again).toMatchObject({ scanned: 0, projected: 0, corrected: 0, chunks: 0 });

    // Re-armed (a reindex does this), it walks every row and writes none.
    resetLineageBackfill();
    const rearmed = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });
    expect(rearmed.scanned).toBe(7);
    expect(rearmed.projected).toBe(0);
    expect(rearmed.corrected).toBe(0);
    expect(audit.keys()).toEqual([]);
  });

  it("leaves a filled row alone when its chain is broken above it", async () => {
    // The job's row is gone: the chain proves nothing above the pinned chat,
    // so its spawn-time projection stands rather than being cut short.
    seedAgentStore("main", {
      [ROOT]: entry({ updatedAt: 1 }),
      [PINNED]: entry({ updatedAt: 3, spawnedBy: JOB, parentSessionKey: JOB }),
    });
    seedCatalogueRow(ROOT, { leadKey: null, rootKey: ROOT, depth: 0 });
    seedCatalogueRow(PINNED, { leadKey: JOB, rootKey: ROOT, depth: 2 });

    const summary = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });
    expect(summary.corrected).toBe(0);
    expect(projectionOf(PINNED)).toEqual({ leadKey: JOB, rootKey: ROOT, depth: 2 });
  });
});

describe("the runtime fallback climbs instead of rooting at the lead", () => {
  const rows: Record<string, SessionEntry> = {};
  function reader(reads: string[]): LineageEntryReader {
    return (key) => {
      reads.push(key);
      return rows[key];
    };
  }

  beforeEach(() => {
    for (const key of Object.keys(rows)) {
      delete rows[key];
    }
    rows[ROOT] = entry();
    rows[JOB] = entry({ spawnedBy: ROOT, spawnDepth: 1 });
    rows[PINNED] = entry({ spawnedBy: JOB, parentSessionKey: JOB });
  });

  it("gives an unstamped helper two levels down its true root and depth", () => {
    const reads: string[] = [];
    expect(lineageFromEntry(HELPER_A, { spawnedBy: PINNED }, reader(reads))).toEqual({
      leadKey: PINNED,
      rootKey: ROOT,
      depth: 3,
      isHelper: true,
    });
    expect(reads).toEqual([PINNED, JOB, ROOT]);
  });

  it("stops at the first stamped ancestor", () => {
    rows[PINNED] = entry({ spawnedBy: JOB, rootSessionKey: ROOT, spawnDepth: 2 });
    const reads: string[] = [];
    expect(lineageFromEntry(HELPER_A, { spawnedBy: PINNED }, reader(reads))).toMatchObject({
      rootKey: ROOT,
      depth: 3,
    });
    expect(reads).toEqual([PINNED]);
  });

  it("keeps the old answer for a caller with no reader", () => {
    expect(lineageFromEntry(HELPER_A, { spawnedBy: PINNED })).toMatchObject({ rootKey: PINNED, depth: 1 });
  });

  it("keeps a row's own stamp without reading anything", () => {
    const reads: string[] = [];
    expect(
      lineageFromEntry(HELPER_A, { spawnedBy: PINNED, rootSessionKey: ROOT, spawnDepth: 3 }, reader(reads)),
    ).toMatchObject({ rootKey: ROOT, depth: 3 });
    expect(reads).toEqual([]);
  });

  it("bounds a cycle and a runaway chain, and says neither is proven", () => {
    rows["agent:main:subagent:x"] = entry({ spawnedBy: "agent:main:subagent:y" });
    rows["agent:main:subagent:y"] = entry({ spawnedBy: "agent:main:subagent:x" });
    const cycle = resolveLineageChain({ sessionKey: "agent:main:subagent:x", read: reader([]) });
    expect(cycle.proven).toBe(false);
    expect(cycle.depth).toBeLessThanOrEqual(MAX_LINEAGE_DEPTH);

    for (let i = 0; i < MAX_LINEAGE_DEPTH + 4; i += 1) {
      rows[`agent:main:subagent:deep-${i}`] = entry({ spawnedBy: `agent:main:subagent:deep-${i + 1}` });
    }
    const reads: string[] = [];
    const deep = resolveLineageChain({ sessionKey: "agent:main:subagent:deep-0", read: reader(reads) });
    expect(deep).toMatchObject({ depth: MAX_LINEAGE_DEPTH, proven: false });
    expect(reads.length).toBeLessThanOrEqual(MAX_LINEAGE_DEPTH + 1);

    // A missing lead is the top of what can be proven, never a loop.
    expect(
      resolveLineageChain({ sessionKey: PINNED, read: (key) => (key === PINNED ? rows[PINNED] : undefined) }),
    ).toEqual({ rootKey: JOB, depth: 1, proven: false });
  });
});

describe("the patch gate stamps the true root across stores", () => {
  it("stamps a helper of an unstamped team chat under the real root, not its lead's lead", async () => {
    seedFamily();
    seedCatalogueRow(HELPER_A);
    // The team-chat path's later patch, on a helper whose lead (PINNED) and
    // whose lead's lead (JOB) carry no stamped root, each in another store.
    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store: {},
      storeKey: HELPER_A,
      patch: { key: HELPER_A, spawnedBy: PINNED },
    });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.entry.rootSessionKey).toBe(ROOT);
    expect(result.entry.spawnDepth).toBe(3);
    projectSessionLineage(HELPER_A, result.lineage);
    expect(projectionOf(HELPER_A)).toEqual({ leadKey: PINNED, rootKey: ROOT, depth: 3 });
  });
});

describe("the sweep writes what session_start projects", () => {
  /** The runtime's projection for a row, as the session_start hook derives it. */
  function runtimeLineage(key: string, row: SessionEntry): { leadKey: string | null; rootKey: string; depth: number } {
    const { leadKey, rootKey, depth } = lineageFromEntry(key, row, readLeadEntryFromStore);
    return { leadKey, rootKey, depth };
  }

  it("keeps a stamp the chain disproves, so a turn cannot split the team, and counts it", async () => {
    // PINNED stamped a level short, as the patch gate stamped a helper of an
    // unstamped lead before it climbed. The truth is ROOT at depth 2.
    const pinnedRow = entry({ updatedAt: 3, spawnedBy: JOB, rootSessionKey: JOB, spawnDepth: 1 });
    const helperRow = entry({ updatedAt: 4, spawnedBy: PINNED });
    const helperBRow = entry({ updatedAt: 5, spawnedBy: PINNED });
    seedAgentStore("main", { [ROOT]: entry({ updatedAt: 1 }), [PINNED]: pinnedRow });
    seedAgentStore("coordinator", { [JOB]: entry({ updatedAt: 2, spawnedBy: ROOT, spawnDepth: 1 }) });
    seedAgentStore("flowdown-compiler", { [HELPER_A]: helperRow });
    seedAgentStore("flowdown-compile-coordinator", { [HELPER_B]: helperBRow });
    for (const key of [ROOT, JOB, PINNED, HELPER_A, HELPER_B]) {
      seedCatalogueRow(key);
    }

    const summary = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });

    // Every helper is written as the runtime will project it on its next turn.
    expect(projectionOf(PINNED)).toEqual(runtimeLineage(PINNED, pinnedRow));
    expect(projectionOf(HELPER_A)).toEqual(runtimeLineage(HELPER_A, helperRow));
    expect(projectionOf(HELPER_B)).toEqual(runtimeLineage(HELPER_B, helperBRow));
    expect(projectionOf(PINNED)).toEqual({ leadKey: JOB, rootKey: JOB, depth: 1 });
    expect(projectionOf(HELPER_A)).toEqual({ leadKey: PINNED, rootKey: JOB, depth: 2 });
    // So the team holds together: wrong root, but one root for all of it.
    const team = readSessionTeam({ sessionKey: PINNED, minHelpers: 10 });
    expect(team.helpers.active.map((row) => row.key).toSorted()).toEqual([HELPER_A, HELPER_B].toSorted());
    // The wrong stamp is named, once, on the row that carries it.
    expect(summary.staleStamps).toBe(1);
  });

  it("does not correct a row to a chain its next turn would undo", async () => {
    seedAgentStore("main", {
      [ROOT]: entry({ updatedAt: 1 }),
      [PINNED]: entry({ updatedAt: 3, spawnedBy: JOB, rootSessionKey: JOB, spawnDepth: 1 }),
    });
    seedAgentStore("coordinator", { [JOB]: entry({ updatedAt: 2, spawnedBy: ROOT, spawnDepth: 1 }) });
    seedAgentStore("flowdown-compiler", { [HELPER_A]: entry({ updatedAt: 4, spawnedBy: PINNED }) });
    seedCatalogueRow(ROOT, { leadKey: null, rootKey: ROOT, depth: 0 });
    seedCatalogueRow(JOB, { leadKey: ROOT, rootKey: ROOT, depth: 1 });
    seedCatalogueRow(PINNED, { leadKey: JOB, rootKey: JOB, depth: 1 });
    seedCatalogueRow(HELPER_A, { leadKey: PINNED, rootKey: JOB, depth: 2 });
    const audit = auditLineageWrites();

    const summary = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined) });

    // Correcting PINNED and HELPER_A here was undone by their next turns.
    expect(summary.corrected).toBe(0);
    expect(audit.keys()).toEqual([]);
    expect(summary.staleStamps).toBe(1);
  });

  it("agrees with the runtime on the unstamped mai family, row for row", async () => {
    seedFamily();
    for (const key of [ROOT, JOB, PINNED, HELPER_A, HELPER_B, OTHER_LEAD, OTHER_HELPER]) {
      seedCatalogueRow(key);
    }
    const summary = await runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(undefined), chunkSize: 1 });
    expect(summary.staleStamps).toBe(0);
    for (const key of [JOB, PINNED, HELPER_A, HELPER_B, OTHER_HELPER]) {
      const row = readLeadEntryFromStore(key) as SessionEntry;
      expect(projectionOf(key)).toEqual(runtimeLineage(key, row));
    }
  });
});

describe("a chat that gains a lead while the sweep runs", () => {
  const K = "agent:main:aa:6f1d0c2e-gains-lead";
  const C = "agent:main:subagent:a2a-6f1d0c2e-child-of-k";
  const L = "agent:coordinator:aa:6f1d0c2e-new-lead";

  /**
   * C is older than K, so C's chunk goes first and its walk remembers K as a
   * root. Then, between chunks, K gains a lead and the patch path projects it.
   */
  async function sweepAcrossTheChange(kRow: SessionEntry): Promise<ReturnType<typeof createLineageBackfillMemo>> {
    seedAgentStore("coordinator", { [L]: entry({ updatedAt: 1 }) });
    seedAgentStore("main", { [C]: entry({ updatedAt: 1, spawnedBy: K }), [K]: entry({ updatedAt: 2 }) });
    seedCatalogueRow(C, { leadKey: K, rootKey: K, depth: 1 });
    seedCatalogueRow(K, { leadKey: null, rootKey: K, depth: 0 });
    const memo = createLineageBackfillMemo();
    const first = backfillLineageChunk({ storePath: storePathFor("main"), offset: 0, chunkSize: 1, memo });
    expect(first.scanned).toBe(1);
    expect(memo.trusted.get(K)).toMatchObject({ rootKey: K, depth: 0, proven: true });

    dbUpsertEntry(storePathFor("main"), K, kRow);
    getChatCatalogDb()
      .prepare("UPDATE session_index SET leadKey = ?, rootKey = ?, depth = 1 WHERE sessionKey = ?")
      .run(L, L, K);

    backfillLineageChunk({ storePath: storePathFor("main"), offset: 1, chunkSize: 1, memo });
    return memo;
  }

  it("stays a helper when its patch stamped it", async () => {
    const memo = await sweepAcrossTheChange(entry({ updatedAt: 2, spawnedBy: L, rootSessionKey: L, spawnDepth: 1 }));
    expect(projectionOf(K)).toEqual({ leadKey: L, rootKey: L, depth: 1 });
    // And the memo now holds the row's own answer for whoever walks through it next.
    expect(memo.trusted.get(K)).toEqual({ rootKey: L, depth: 1, proven: true });
  });

  it("stays a helper when it carries only the lead, never a depth-0 root with a lead", async () => {
    await sweepAcrossTheChange(entry({ updatedAt: 2, spawnedBy: L }));
    expect(projectionOf(K)).toEqual({ leadKey: L, rootKey: L, depth: 1 });
  });
});

describe("an unreadable row", () => {
  it("does not end its namespace: every row after it is still swept", async () => {
    const lead = "agent:main:aa:6f1d0c2e-paging-lead";
    const rows: Record<string, SessionEntry> = { [lead]: entry({ updatedAt: 1 }) };
    for (let i = 0; i < 6; i += 1) {
      rows[`agent:main:subagent:a2a-6f1d0c2e-paging-${i}`] = entry({ updatedAt: 10 + i, spawnedBy: lead });
    }
    seedAgentStore("main", rows);
    for (const key of Object.keys(rows)) {
      seedCatalogueRow(key);
    }
    // Valid JSON that is not an entry, early in the order, so the first page
    // parses one row short of the chunk.
    const raw = new DatabaseSync(path.join(stateDir, "sessions.db"));
    try {
      raw
        .prepare("INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)")
        .run("main", "agent:main:aa:6f1d0c2e-unreadable", 2, "[]");
    } finally {
      raw.close();
    }

    const summary = await runLineageBackfill({ storePath: storePathFor("main"), chunkSize: 3 });

    expect(summary.scanned).toBe(Object.keys(rows).length + 1);
    const unfilled = Object.keys(rows).filter((key) => projectionOf(key).rootKey === null);
    expect(unfilled).toEqual([]);
    expect(isLineageBackfillDone()).toBe(true);
  });
});
