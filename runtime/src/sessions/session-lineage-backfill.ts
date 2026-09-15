import { getChatCatalogDb } from "../chat-catalog/store.js";
import type { EasyConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { sessionStoreNamespace } from "../config/sessions/sessions-db.js";
import { listSessionEntriesPage, listSessionStoreNamespaces } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { sqlParams } from "../easy-db/orchestration-store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import { chatKindSqlCase } from "./session-kind.js";
import { isTeamExcludedSessionKey, MAX_LINEAGE_DEPTH, leadKeyOf } from "./session-lineage.js";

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
 * Fill helper-chat lineage on chats that predate it.
 *
 * New chats are stamped at spawn, so this exists only for the rows already in a
 * tenant's store. ai.host.example.com alone holds thousands of job and passthrough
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

/** `easy_meta` keys. Deliberately not the `easy_migration:` prefix: this is a
 *  sweep cursor, which that runner's own comment carves out, and this work is
 *  chunked and yielding rather than one transaction. */
// v2: the sweep walks every namespace of the shared store, one cursor per
// namespace. v1 (0.3.238) walked the default agent's namespace only and wrote
// its done marker, so on a multi-agent install every helper spawned by another
// agent stayed a depth-0 chat and the strip showed no team (ai.host.example.com: 26 of
// a chat's 27 helpers, across 9 namespaces). The versioned key makes every
// install sweep once more; the second pass writes nothing.
const META_PREFIX = "session_lineage_backfill";
const CURSOR_KEY = `${META_PREFIX}:v2:cursor`;
const DONE_KEY = `${META_PREFIX}:v2:done`;

function cursorKeyFor(storePath: string): string {
  return `${CURSOR_KEY}:${sessionStoreNamespace(storePath)}`;
}

/** Rows read per chunk. Small enough that one chunk is well under a frame even
 *  on a slow disk, large enough that 10k rows is a low tens of chunks. */
export const DEFAULT_LINEAGE_BACKFILL_CHUNK = 200;

export type LineageBackfillChunkResult = {
  scanned: number;
  /** Rows whose projection actually changed. */
  projected: number;
  nextOffset: number;
  done: boolean;
};

export type LineageBackfillSummary = {
  scanned: number;
  projected: number;
  chunks: number;
  elapsedMs: number;
  resumedFrom: number;
};

function readMeta(key: string): string | undefined {
  try {
    const row = getChatCatalogDb().prepare("SELECT value FROM easy_meta WHERE key = ?").get(key) as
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
        `INSERT INTO easy_meta (key, value) VALUES (?, ?)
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
    getChatCatalogDb().prepare("DELETE FROM easy_meta WHERE key LIKE ?").run(`${META_PREFIX}:%`);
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
 * Resolve a chat's root and depth by climbing its lead chain.
 *
 * Memoised across the whole sweep, which is what keeps this cheap: a team
 * shares one root, so the second and every later member of a team is a map hit
 * rather than a climb. Capped at MAX_LINEAGE_DEPTH, and a cycle resolves to the
 * deepest key proven rather than looping.
 */
function resolveLineage(
  key: string,
  lookup: (key: string) => SessionEntry | undefined,
  memo: Map<string, { rootKey: string; depth: number }>,
): { rootKey: string; depth: number } {
  const cached = memo.get(key);
  if (cached) {
    return cached;
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = key;
  let resolved: { rootKey: string; depth: number } | undefined;

  while (cursor && chain.length <= MAX_LINEAGE_DEPTH) {
    const hit = memo.get(cursor);
    if (hit) {
      resolved = hit;
      break;
    }
    if (seen.has(cursor)) {
      // A cycle. Treat the key we entered on as its own root: wrong, but
      // bounded and stable, and it keeps a corrupt chain out of a real team.
      resolved = { rootKey: cursor, depth: 0 };
      break;
    }
    seen.add(cursor);
    const entry = lookup(cursor);
    const lead = teamLeadKeyOf(cursor, entry ?? null);
    const storedRoot = typeof entry?.rootSessionKey === "string" ? entry.rootSessionKey.trim() : "";
    if (storedRoot) {
      resolved = { rootKey: storedRoot, depth: chain.length + 1 };
      break;
    }
    if (!lead) {
      resolved = { rootKey: cursor, depth: 0 };
      break;
    }
    chain.push(cursor);
    cursor = lead;
  }

  if (!resolved) {
    // Ran past the depth cap. The deepest key proven is the best root available
    // and the cap is the depth; both are stable across repeat runs.
    resolved = { rootKey: cursor ?? key, depth: MAX_LINEAGE_DEPTH };
  }

  // Walk back down stamping every link, so a team of N costs one climb, not N.
  let depth = resolved.depth;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    depth = Math.min(depth + 1, MAX_LINEAGE_DEPTH);
    memo.set(chain[i], { rootKey: resolved.rootKey, depth });
  }
  const answer = memo.get(key) ?? resolved;
  memo.set(key, answer);
  return answer;
}

export function backfillLineageChunk(params: {
  storePath: string;
  offset: number;
  chunkSize?: number;
  memo?: Map<string, { rootKey: string; depth: number }>;
}): LineageBackfillChunkResult {
  const chunkSize = Math.max(1, params.chunkSize ?? DEFAULT_LINEAGE_BACKFILL_CHUNK);
  const memo = params.memo ?? new Map<string, { rootKey: string; depth: number }>();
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
  // Deliberately not a store read per hop: the sweep resolves within the chunk
  // it already holds. A lead outside the chunk resolves to itself as root,
  // which groups the pair correctly for the two-level teams that are almost all
  // of them, and the memo carries roots forward across chunks.
  const lookup = (key: string): SessionEntry | undefined => seenEntries.get(key);

  const db = getChatCatalogDb();
  const update = db.prepare(
    `UPDATE session_index
        SET leadKey = ?, rootKey = ?, depth = ?
      WHERE sessionKey = ? AND (rootKey IS NULL OR depth = 0)`,
  );

  let projected = 0;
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
      const entry = row.entry;
      // Through the shared rule, NOT leadKeyOf directly: a scheduled run
      // started from a chat carries spawnedBy, and reading it here would file
      // thousands of nightly runs as that chat's helpers. This is exactly the
      // drift one derivation exists to prevent, and it is only caught because
      // the rule is asserted rather than assumed.
      const lead = teamLeadKeyOf(row.sessionKey, entry);
      const lineage = lead ? resolveLineage(row.sessionKey, lookup, memo) : { rootKey: row.sessionKey, depth: 0 };
      const changed = update.run(...sqlParams(lead ?? null, lineage.rootKey, lineage.depth, row.sessionKey));
      if (Number(changed.changes ?? 0) > 0) {
        projected += 1;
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

  const done = page.rows.length < chunkSize;
  return {
    scanned: page.rows.length,
    projected,
    nextOffset: params.offset + page.rows.length,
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
 * functions over a column already in memory are milliseconds. On ai.host.example.com it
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
export function resolveLineageBackfillStorePaths(cfg: EasyConfig | undefined): string[] {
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
}): Promise<LineageBackfillSummary> {
  const startedAt = Date.now();
  const storePaths = params.storePaths ?? (params.storePath ? [params.storePath] : []);
  const memo = new Map<string, { rootKey: string; depth: number }>();
  const resumedFrom = storePaths.length > 0 ? readLineageBackfillCursor(storePaths[0]) : 0;
  let scanned = 0;
  let projected = 0;
  let chunks = 0;

  if (isLineageBackfillDone() || storePaths.length === 0) {
    return { scanned: 0, projected: 0, chunks: 0, elapsedMs: 0, resumedFrom };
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
      chunks += 1;
      offset = chunk.nextOffset;
      writeMeta(cursorKey, String(offset));
      if (chunk.done) {
        writeMeta(`${cursorKey}:done`, "1");
        break;
      }
      if (params.maxChunks != null && chunks >= params.maxChunks) {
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
    `lineage backfill: scanned ${scanned}, projected ${projected}, ${chunks} chunk(s) across ${storePaths.length} namespace(s) in ${elapsedMs}ms` +
      (resumedFrom > 0 ? ` (resumed from ${resumedFrom})` : ""),
  );
  return { scanned, projected, chunks, elapsedMs, resumedFrom };
}
