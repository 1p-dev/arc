import { getChatCatalogDb } from "../chat-catalog/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { sessionStoreNamespace } from "../config/sessions/sessions-db.js";
import { listSessionEntriesPage, listSessionStoreNamespaces } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import { chatKindSqlCase, harnessModeOf } from "./session-kind.js";
import { readLeadEntryFromStore } from "./session-lineage-stamp.js";
import {
  isTeamExcludedSessionKey,
  leadKeyOf,
  type LineageEntryReader,
  MAX_LINEAGE_DEPTH,
  type ResolvedLineage,
  resolveEntryLineage,
  resolveLineageChain,
} from "./session-lineage.js";

/**
 * The lead of a chat, honouring the team rules.
 *
 * `leadKeyOf` answers what the ROW says; this answers whether that chat is in a
 * team at all. An excluded kind has no lead however its row reads.
 */
function teamLeadKeyOf(sessionKey: string, entry: Parameters<typeof leadKeyOf>[0]): string | null {
  return isTeamExcludedSessionKey(sessionKey) ? null : leadKeyOf(entry);
}

/**
 * Fill helper-chat lineage on chats that predate it, and correct what an
 * earlier sweep got wrong.
 *
 * New chats are stamped at spawn, so this exists only for the rows already in a
 * tenant's store. tenant-1a2b3c4e alone holds thousands of job and passthrough
 * chats, so the shape of this matters more than its speed: it runs in bounded
 * chunks with a yield between them, off the boot path, and keeps a restart-safe
 * cursor, so a tenant restarting mid-backfill resumes rather than starting over
 * and a slow store never blocks a boot.
 *
 * It writes the session_index projection, not sessions.db. The projection is
 * what the sidebar filters on and it is disposable by design, so a backfill
 * that only ever writes there cannot corrupt the authority. sessions.db rows
 * gain their own `rootSessionKey` at spawn from here on.
 */

const log = createSubsystemLogger("session-lineage-backfill");

/** `player_one_meta` keys. Deliberately not the `player_one_migration:` prefix: this is a
 *  sweep cursor, which that runner's own comment carves out, and this work is
 *  chunked and yielding rather than one transaction. */
// v2: the sweep walks every namespace of the shared store, one cursor per
// namespace. v1 (0.3.238) walked the default agent's namespace only and wrote
// its done marker, so on a multi-agent install every helper spawned by another
// agent stayed a depth-0 chat and the strip showed no team (tenant-1a2b3c4e: 26 of
// a chat's 27 helpers, across 9 namespaces).
// v3: a lead is looked up across the whole store, not only in the chunk in
// hand, and a filled row the chain disproves is corrected. v2 rooted a chat at
// any lead outside its chunk and only ever filled empty rows, so a chain that
// crosses agents came out a level short for good: on mai, REMOVE NOTES sat at
// depth 1 under the coordinator job that opened it, and its four helpers at 2,
// when the job is itself a helper of a main-agent chat (2026-10-13). It
// writes what the runtime projects on session_start, a row's own stamp
// included, so no turn can undo a correction; a stamp the live chain
// disproves is counted and logged, not overwritten.
// Each version's key makes every install sweep once more; the second pass
// writes nothing.
// v4: the sweep also copies a harness chat's mode (`acp.mode`) onto its row, so
// the chats the operator can type into list as chats. Rows that predate the
// column held no mode.
const META_PREFIX = "session_lineage_backfill";
const CURSOR_KEY = `${META_PREFIX}:v4:cursor`;
const DONE_KEY = `${META_PREFIX}:v4:done`;

function cursorKeyFor(storePath: string): string {
  return `${CURSOR_KEY}:${sessionStoreNamespace(storePath)}`;
}

/** Rows read per chunk. Small enough that one chunk is well under a frame even
 *  on a slow disk, large enough that 10k rows is a low tens of chunks. */
export const DEFAULT_LINEAGE_BACKFILL_CHUNK = 200;

/** How many keys the log names when stamps disagree with their chain. */
const STALE_STAMP_SAMPLE = 5;

export type LineageBackfillChunkResult = {
  /** Rows read, unreadable ones included: the cursor moves past those too. */
  scanned: number;
  /** Rows whose projection actually changed, corrections included. */
  projected: number;
  /** Of those, rows that were already filled and the chain proved wrong. */
  corrected: number;
  /**
   * Helpers whose own stamp in sessions.db the live chain disproves. Written
   * as stamped all the same, since the runtime projects the stamp on every
   * session_start; listed so the log can name them.
   */
  staleStamps: string[];
  nextOffset: number;
  done: boolean;
};

/**
 * The answers a sweep remembers between rows, one map per kind of walk: a
 * trusted walk stops at a stamp and a live one climbs past it, so their
 * answers differ exactly where a stamp is wrong.
 */
export type LineageBackfillMemo = {
  /** What the runtime projects: the walks behind every write. */
  trusted: Map<string, ResolvedLineage>;
  /** The chain itself, ignoring stamps: what a stamp is checked against. */
  live: Map<string, ResolvedLineage>;
};

export function createLineageBackfillMemo(): LineageBackfillMemo {
  return { trusted: new Map(), live: new Map() };
}

export type LineageBackfillSummary = {
  scanned: number;
  projected: number;
  corrected: number;
  /** Helpers whose own stamp the live chain disproves (see the chunk result). */
  staleStamps: number;
  chunks: number;
  elapsedMs: number;
  resumedFrom: number;
};

function readMeta(key: string): string | undefined {
  try {
    const row = getChatCatalogDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
      | { value?: unknown }
      | undefined;
    return typeof row?.value === "string" ? row.value : undefined;
  } catch {
    return undefined;
  }
}

function writeMeta(key: string, value: string): void {
  try {
    getChatCatalogDb()
      .prepare(
        `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  } catch (err) {
    // A cursor we cannot persist costs a repeat of work already done, never a
    // wrong answer, so it must not abort the sweep.
    log.warn(`lineage backfill cursor not persisted: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function isLineageBackfillDone(): boolean {
  return readMeta(DONE_KEY) !== undefined;
}

/**
 * Arm the sweep again from the start.
 *
 * A projection rebuild -- Settings "reindex sessions", orphan repair, anything
 * that recreates rows -- can only carry the lineage it was handed, and a
 * recreated row that is handed none defaults to depth 0, which reads as a lead
 * chat. That would silently put every helper a tenant has back in the default
 * sidebar view. Rather than trust each rebuild path to know lineage, a rebuild
 * re-arms this sweep: it is bounded, yields, and refills anything dropped from
 * the spawnedBy chain, which is the authority.
 */
export function resetLineageBackfill(): void {
  try {
    getChatCatalogDb().prepare("DELETE FROM player_one_meta WHERE key LIKE ?").run(`${META_PREFIX}:%`);
  } catch (err) {
    log.warn(`lineage backfill not re-armed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readLineageBackfillCursor(storePath: string): number {
  const raw = readMeta(cursorKeyFor(storePath));
  const parsed = raw != null ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/**
 * A row's own stamp, when it carries both halves: the stamp the runtime
 * trusts, and the one the sweep checks against the live chain.
 */
function stampedLineageOf(entry: SessionEntry): { rootKey: string; depth: number } | null {
  const root = typeof entry.rootSessionKey === "string" ? entry.rootSessionKey.trim() : "";
  const depth =
    typeof entry.spawnDepth === "number" && Number.isFinite(entry.spawnDepth) && entry.spawnDepth > 0
      ? Math.min(Math.trunc(entry.spawnDepth), MAX_LINEAGE_DEPTH)
      : 0;
  return root && depth > 0 ? { rootKey: root, depth } : null;
}

export function backfillLineageChunk(params: {
  storePath: string;
  offset: number;
  chunkSize?: number;
  memo?: LineageBackfillMemo;
  /**
   * Reads a row this chunk does not hold. The store-wide point read by
   * default, which finds each key in its own agent's namespace.
   */
  readEntry?: LineageEntryReader;
}): LineageBackfillChunkResult {
  const chunkSize = Math.max(1, params.chunkSize ?? DEFAULT_LINEAGE_BACKFILL_CHUNK);
  const memo = params.memo ?? createLineageBackfillMemo();
  const readOutside = params.readEntry ?? readLeadEntryFromStore;
  // Oldest-first: a stable order, so an offset cursor still points at the same
  // place after a restart. Newest-first would shift every row under the cursor
  // the moment any chat is touched.
  const page = listSessionEntriesPage(params.storePath, {
    limit: chunkSize,
    offset: params.offset,
    order: "oldest",
  });

  const seenEntries = new Map<string, SessionEntry>();
  for (const row of page.rows) {
    seenEntries.set(row.sessionKey, row.entry);
  }
  // The chunk first, then one point query in the lead's own store. A lead is
  // often in another agent's namespace or an earlier chunk, and v2's
  // chunk-only lookup rooted the chat at that lead, a level short for every
  // chain deeper than two. The memo is shared across the sweep, so each lead
  // is read once however many helpers it has.
  const lookup: LineageEntryReader = (key) => seenEntries.get(key) ?? readOutside(key);

  const db = getChatCatalogDb();
  // Both statements write only when the value differs, so `changes` counts real
  // changes and a second run writes nothing at all.
  const fill = db.prepare(
    `UPDATE session_index
        SET leadKey = ?, rootKey = ?, depth = ?
      WHERE sessionKey = ? AND (rootKey IS NULL OR depth = 0)
        AND (leadKey IS NOT ? OR rootKey IS NOT ? OR depth IS NOT ?)`,
  );
  // A filled helper row the chain disproves. Only for a proven lineage: a row
  // whose chain is broken keeps what its spawner projected, which was written
  // while the chain was whole.
  const correct = db.prepare(
    `UPDATE session_index
        SET leadKey = ?, rootKey = ?, depth = ?
      WHERE sessionKey = ? AND depth >= 1
        AND (leadKey IS NOT ? OR rootKey IS NOT ? OR depth IS NOT ?)`,
  );

  // The harness mode, written only where it differs, so `changes` counts real
  // changes here too. The kinds pass that follows reads it.
  const fillHarnessMode = db.prepare(
    "UPDATE session_index SET harnessMode = ? WHERE sessionKey = ? AND harnessMode IS NOT ?",
  );

  let projected = 0;
  let corrected = 0;
  const staleStamps: string[] = [];
  // One transaction per chunk, not one per row. Unbatched, each UPDATE is its
  // own implicit transaction and pays a durability round trip: the first
  // measurement of this sweep on the 10k fixture spent 58 seconds and over a
  // second per chunk almost entirely here. The chunk is the unit of work AND
  // the unit of durability, which is also what makes the cursor honest -- a
  // crash mid-chunk rolls the chunk back to the cursor's last value rather than
  // leaving half a chunk written past it.
  db.exec("BEGIN");
  try {
    for (const row of page.rows) {
      const key = row.sessionKey;
      const entry = row.entry;
      const harnessMode = harnessModeOf(entry.acp?.mode);
      if (harnessMode && Number(fillHarnessMode.run(...sqlParams(harnessMode, key, harnessMode)).changes ?? 0) > 0) {
        projected += 1;
      }
      // Through the shared rule, NOT leadKeyOf directly: a scheduled run
      // started from a chat carries spawnedBy, and reading it here would file
      // thousands of nightly runs as that chat's helpers. This is exactly the
      // drift one derivation exists to prevent, and it is only caught because
      // the rule is asserted rather than assumed.
      const lead = teamLeadKeyOf(key, entry);
      if (!lead) {
        const changed = fill.run(...sqlParams(null, key, 0, key, null, key, 0));
        if (Number(changed.changes ?? 0) > 0) {
          projected += 1;
        }
        continue;
      }
      // The row in hand is the truth about itself. A memo entry for its key,
      // left by an earlier row's walk through it, can predate a lead it has
      // gained since (a patch may set spawnedBy once, and that moves the row
      // to the end of this order): answered from the memo, such a row came out
      // a depth-0 root with a lead, and the kinds pass then took it out of its
      // team. Dropped here, and set again below from the row itself.
      memo.trusted.delete(key);
      memo.live.delete(key);
      // What the next session_start projects for this row, the row's own
      // stamp included, so a turn can never undo what this writes. A helper
      // comes out at depth 1 or more, whatever the memo holds.
      const lineage = resolveEntryLineage({ sessionKey: key, entry, read: lookup, memo: memo.trusted });
      if (lineage.proven) {
        memo.trusted.set(key, { rootKey: lineage.rootKey, depth: lineage.depth, proven: true });
      }
      const values = [lead, lineage.rootKey, lineage.depth] as const;
      const filled = fill.run(...sqlParams(...values, key, ...values));
      if (Number(filled.changes ?? 0) > 0) {
        projected += 1;
      } else if (lineage.proven) {
        const fixed = correct.run(...sqlParams(...values, key, ...values));
        if (Number(fixed.changes ?? 0) > 0) {
          projected += 1;
          corrected += 1;
        }
      }
      // A stamp is trusted above, not proven right. Check it against the
      // chain itself and name it when the chain disproves it: rewriting
      // sessions.db is not this sweep's to do (the patch gate keeps a stamp
      // immutable), and correcting the catalogue alone would split the team.
      const stamp = stampedLineageOf(entry);
      if (stamp) {
        const above = resolveLineageChain({
          sessionKey: lead,
          read: (k) => (k === key ? entry : lookup(k)),
          memo: memo.live,
        });
        if (above.proven) {
          const live = { rootKey: above.rootKey, depth: Math.min(above.depth + 1, MAX_LINEAGE_DEPTH) };
          memo.live.set(key, { ...live, proven: true });
          if (live.rootKey !== stamp.rootKey || live.depth !== stamp.depth) {
            staleStamps.push(key);
          }
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Already rolled back by the failure that brought us here.
    }
    throw err;
  }

  // By rows read, not rows parsed: a row whose data is unreadable is left out
  // of `page.rows`, and counting that short page as the last one ended the
  // namespace there, leaving every row after it unswept for good.
  const done = page.scanned < chunkSize;
  return {
    scanned: page.scanned,
    projected,
    corrected,
    staleStamps,
    nextOffset: params.offset + page.scanned,
    done,
  };
}

/** Rows reclassified per chunk. Sized like the lineage chunk, and for the same
 *  reason: the cost that matters is the cost of one synchronous step. */
export const DEFAULT_KIND_BACKFILL_CHUNK = 200;

export type ChatKindBackfillChunkResult = {
  scanned: number;
  /** Rows whose kind actually changed. */
  reclassified: number;
  nextRowId: number;
  done: boolean;
};

/**
 * Reclassify one bounded window of rows, by rowid.
 *
 * The window is taken first and the UPDATE is then fenced to it, so the
 * statement that writes can only ever touch `chunkSize` rows however the table
 * grows underneath the sweep. rowid is the cursor because it is stable and
 * ordered: a row inserted mid-sweep lands after the cursor and is picked up by a
 * later chunk rather than shifting the rows under it, which an OFFSET would.
 */
export function backfillChatKindsChunk(params: {
  afterRowId: number;
  chunkSize?: number;
}): ChatKindBackfillChunkResult {
  const chunkSize = Math.max(1, params.chunkSize ?? DEFAULT_KIND_BACKFILL_CHUNK);
  const db = getChatCatalogDb();
  const window = db
    .prepare("SELECT rowid AS rid FROM session_index WHERE rowid > ? ORDER BY rowid LIMIT ?")
    .all(...sqlParams(params.afterRowId, chunkSize)) as Array<{ rid: number }>;
  if (window.length === 0) {
    return { scanned: 0, reclassified: 0, nextRowId: params.afterRowId, done: true };
  }
  const lastRowId = Number(window[window.length - 1]?.rid ?? params.afterRowId);
  const derived = chatKindSqlCase("sessionKey", "depth");
  const result = db
    .prepare(
      `UPDATE session_index SET chatKind = ${derived}
        WHERE rowid > ? AND rowid <= ? AND chatKind IS NOT (${derived})`,
    )
    .run(...sqlParams(params.afterRowId, lastRowId));
  return {
    scanned: window.length,
    reclassified: Number(result.changes ?? 0),
    nextRowId: lastRowId,
    done: window.length < chunkSize,
  };
}

/**
 * Reclassify every row's kind, in chunks, yielding between them.
 *
 * It was one statement over the whole table, on the argument that string
 * functions over a column already in memory are milliseconds. On tenant-1a2b3c4e it
 * reclassified 1,345 rows in 612 ms and the event loop was measured blocked for
 * 821 ms across it: one statement is one synchronous step whatever it is doing
 * inside, and a tenant's boot felt every millisecond of it. It now yields on the
 * same boundary the lineage pass does, so no single step holds the loop.
 *
 * Idempotent by construction rather than by a marker: `chatKind` is a pure
 * function of the key and the depth, so running it twice writes the same answer,
 * and the `WHERE` clause means the second run writes nothing at all. That is
 * also what makes the chunking safe to interrupt: there is no half-applied
 * state, only rows not reached yet.
 *
 * Runs AFTER lineage, because `helper` is `depth > 0` and the depth has to be
 * right first.
 */
export async function backfillChatKinds(params?: { chunkSize?: number }): Promise<{
  reclassified: number;
  scanned: number;
  chunks: number;
  elapsedMs: number;
}> {
  const startedAt = Date.now();
  let afterRowId = 0;
  let reclassified = 0;
  let scanned = 0;
  let chunks = 0;
  for (;;) {
    const chunk = backfillChatKindsChunk({ afterRowId, chunkSize: params?.chunkSize });
    reclassified += chunk.reclassified;
    scanned += chunk.scanned;
    afterRowId = chunk.nextRowId;
    chunks += 1;
    if (chunk.done) {
      break;
    }
    await yieldToLoop();
  }
  return { reclassified, scanned, chunks, elapsedMs: Date.now() - startedAt };
}

/** One macrotask boundary, so a chunk never holds the loop across the next. */
function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 0);
    timer.unref?.();
  });
}

/**
 * The store paths a whole-install sweep must walk: one per namespace the
 * shared store holds rows for, the default agent's first. A namespace that is
 * not an agent id (a directory fallback, tests only) is left out.
 */
export function resolveLineageBackfillStorePaths(cfg: PlayerOneConfig | undefined): string[] {
  const store = cfg?.session?.store;
  const ids = new Set<string>([DEFAULT_AGENT_ID]);
  for (const ns of listSessionStoreNamespaces()) {
    if (ns && !ns.includes("/") && !ns.includes("\\")) {
      ids.add(ns);
    }
  }
  const paths: string[] = [];
  for (const agentId of ids) {
    try {
      paths.push(resolveStorePath(store, { agentId }));
    } catch (err) {
      log.warn(`lineage backfill: namespace ${agentId} skipped: ${String(err)}`);
    }
  }
  return paths;
}

export async function runLineageBackfill(params: {
  /** One namespace; the shape callers and tests that sweep a single store use. */
  storePath?: string;
  /** Every namespace of the install, from resolveLineageBackfillStorePaths. */
  storePaths?: string[];
  chunkSize?: number;
  /** Stop after this many chunks in total; the cursors keep the rest for the next run. */
  maxChunks?: number;
  /** The gateway's close (`gateway/boot-jobs.ts`): stops between chunks, like `maxChunks`. */
  signal?: AbortSignal;
}): Promise<LineageBackfillSummary> {
  const startedAt = Date.now();
  const storePaths = params.storePaths ?? (params.storePath ? [params.storePath] : []);
  const memo = createLineageBackfillMemo();
  const resumedFrom = storePaths.length > 0 ? readLineageBackfillCursor(storePaths[0]) : 0;
  let scanned = 0;
  let projected = 0;
  let corrected = 0;
  let staleStamps = 0;
  const staleStampSample: string[] = [];
  let chunks = 0;

  if (isLineageBackfillDone() || storePaths.length === 0) {
    return { scanned: 0, projected: 0, corrected: 0, staleStamps: 0, chunks: 0, elapsedMs: 0, resumedFrom };
  }

  let stoppedEarly = false;
  for (const storePath of storePaths) {
    const cursorKey = cursorKeyFor(storePath);
    if (readMeta(`${cursorKey}:done`) !== undefined) {
      continue;
    }
    let offset = readLineageBackfillCursor(storePath);
    for (;;) {
      const chunk = backfillLineageChunk({
        storePath,
        offset,
        chunkSize: params.chunkSize,
        memo,
      });
      scanned += chunk.scanned;
      projected += chunk.projected;
      corrected += chunk.corrected;
      staleStamps += chunk.staleStamps.length;
      staleStampSample.push(...chunk.staleStamps.slice(0, STALE_STAMP_SAMPLE - staleStampSample.length));
      chunks += 1;
      offset = chunk.nextOffset;
      writeMeta(cursorKey, String(offset));
      if (chunk.done) {
        writeMeta(`${cursorKey}:done`, "1");
        break;
      }
      if ((params.maxChunks != null && chunks >= params.maxChunks) || params.signal?.aborted) {
        stoppedEarly = true;
        break;
      }
      await yieldToLoop();
    }
    if (stoppedEarly) {
      break;
    }
    await yieldToLoop();
  }

  if (!stoppedEarly) {
    // Kinds last: `helper` is `depth > 0`, so every namespace's depths have to
    // be settled before the one classification pass.
    const kinds = await backfillChatKinds({ chunkSize: params.chunkSize });
    log.info(
      `lineage backfill: reclassified ${kinds.reclassified} row kind(s) in ${kinds.chunks} chunk(s), ${kinds.elapsedMs}ms`,
    );
    writeMeta(DONE_KEY, new Date().toISOString());
  }

  const elapsedMs = Date.now() - startedAt;
  log.info(
    `lineage backfill: scanned ${scanned}, projected ${projected} (${corrected} corrected), ${chunks} chunk(s) across ${storePaths.length} namespace(s) in ${elapsedMs}ms` +
      (resumedFrom > 0 ? ` (resumed from ${resumedFrom})` : ""),
  );
  if (staleStamps > 0) {
    // Not corrected, deliberately: the stamp is in sessions.db, every runtime
    // read trusts it, and the patch gate keeps it immutable. Named so a tenant
    // with wrong stamps shows up, rather than its teams quietly sitting under
    // the wrong root.
    log.warn(
      `lineage backfill: ${staleStamps} helper chat(s) carry a stamped root or depth that their chain disproves; ` +
        `kept as stamped, since the runtime projects the stamp (e.g. ${staleStampSample.join(", ")})`,
    );
  }
  return { scanned, projected, corrected, staleStamps, chunks, elapsedMs, resumedFrom };
}
