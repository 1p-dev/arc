import type { DatabaseSync } from "node:sqlite";
import type { ArcRole } from "../sessions/session-role.js";
import type {
  JournalCursor,
  JournalKind,
  JournalReadFilters,
  JournalScale,
  JournalStatus,
  JournalUrgency,
  JournalWait,
  JournalWaitKind,
} from "./fields.js";
import { parseJournalTeams, planJournalScan, type JournalRow, type JournalScopeResolved } from "./query-plan.js";
import { createTaskLatestReader } from "./task-status.js";

/**
 * One page of a journal read. It takes no write lock and is bounded by the
 * walk in `query-plan.ts`: at most `scanRows` rows of one index, then one
 * primary-key read of the files of the entries returned, and one probe of the
 * task index per task the walk meets, for its current status
 * (`task-status.ts`).
 */

/** Rows one read may walk before it stops and hands back a cursor. */
export const JOURNAL_SCAN_ROWS = 2_000;

export type JournalEntryView = {
  id: number;
  at: number;
  who: string;
  sessionKey: string;
  managerKey: string | null;
  rootKey: string;
  kind: JournalKind;
  scale: JournalScale;
  urgency: JournalUrgency;
  status: JournalStatus;
  taskId: string | null;
  files: string[];
  note: string;
  /** The entry's headline (`shared/headline.ts`); absent when it has none, as on every entry written before headlines. */
  headline?: string;
  /** What a waiting or blocked status waits on (`fields.ts`); absent when it names nothing. */
  waitsOn?: JournalWait;
  role: ArcRole | null;
  /** Empty for an entry written before teams. */
  teams: string[];
  /** The arc it was written in; null outside one, or before arcs were stamped. */
  arc: string | null;
  /** The project its writer was filed under; null on an entry not yet tagged (`project-backfill.ts`). */
  project: string | null;
  /**
   * Its task's current status, when a later entry of the same task has
   * superseded this one's (`task-status.ts`), which only a read with `history`
   * returns; null when this is its task's latest entry, or it names no task.
   */
  currentStatus: JournalStatus | null;
  /** The runtime's own task row (`lifecycle-events.ts`), which only a read with `runtime` returns. */
  runtime: boolean;
};

export type JournalPage = {
  entries: JournalEntryView[];
  /** Where the next read resumes; null when the walk reached the end. */
  next: JournalCursor | null;
  /** Rows the walk read, matching or not. */
  scanned: number;
  /** True when the walk stopped at `scanRows` rather than at the end. */
  windowFull: boolean;
  /** The index the walk used (`query-plan.ts`). */
  index: string;
};

function view(row: JournalRow, files: string[], currentStatus: JournalStatus | null): JournalEntryView {
  return {
    id: row.id,
    at: row.at,
    who: row.who,
    sessionKey: row.session_key,
    managerKey: row.manager_key,
    rootKey: row.root_key,
    // The table's CHECKs hold these to their values.
    kind: row.kind as JournalKind,
    scale: row.scale as JournalScale,
    urgency: row.urgency as JournalUrgency,
    // The table's CHECK holds this to the six.
    status: row.status as JournalStatus,
    taskId: row.task_id,
    files,
    note: row.note,
    // The table's CHECK holds this to the two roles.
    role: row.role as ArcRole | null,
    teams: parseJournalTeams(row.teams),
    arc: row.arc,
    project: row.project,
    currentStatus,
    runtime: row.runtime === 1,
    ...(row.headline ? { headline: row.headline } : {}),
    ...(row.wait_kind && row.wait_ref
      ? { waitsOn: { kind: row.wait_kind as JournalWaitKind, ref: row.wait_ref } }
      : {}),
  };
}

function filesOf(db: DatabaseSync, ids: number[]): Map<number, string[]> {
  const byEntry = new Map<number, string[]>();
  if (ids.length === 0) {
    return byEntry;
  }
  const rows = db
    .prepare(
      `SELECT entry_id, path FROM journal_files
        WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id, rowid`,
    )
    .all(JSON.stringify(ids)) as Array<{ entry_id: number; path: string }>;
  for (const row of rows) {
    const list = byEntry.get(row.entry_id) ?? [];
    list.push(row.path);
    byEntry.set(row.entry_id, list);
  }
  return byEntry;
}

export type JournalReadParams = {
  filters: JournalReadFilters;
  scope: JournalScopeResolved;
  maxBytes: number;
  scanRows?: number;
};

/** One page of entries for `params`, newest first. */
export function readJournalPage(db: DatabaseSync, params: JournalReadParams): JournalPage {
  const scanRows = params.scanRows ?? JOURNAL_SCAN_ROWS;
  const limit = params.filters.limit;
  const plan = planJournalScan(params.filters, params.scope, scanRows);
  const latestOf = createTaskLatestReader(db, params.filters);
  const latestFor = (row: JournalRow) => (row.task_id === null ? null : latestOf(row.task_id, row.project));
  const matches: JournalRow[] = [];
  const seen = new Set<number>();
  let scanned = 0;
  let last: JournalCursor | null = null;
  let more = false;
  for (const row of db.prepare(plan.sql).iterate(...plan.params) as Iterable<JournalRow>) {
    scanned += 1;
    last = { at: row.at, id: row.id };
    if (seen.has(row.id) || !plan.keep(row)) {
      continue;
    }
    // A read shows where each task stands now: an entry a later one of its
    // task superseded no longer says that, and comes back only with history.
    if (!params.filters.history && row.task_id !== null && latestFor(row)?.id !== row.id) {
      continue;
    }
    // A read by status keeps a task that stands there now: one a later end left out of this read has ended.
    if (!params.filters.history && params.filters.status !== null && row.task_id !== null) {
      const now = latestFor(row);
      if (now && now.status !== params.filters.status) {
        continue;
      }
    }
    seen.add(row.id);
    if (matches.length === limit) {
      more = true;
      break;
    }
    matches.push(row);
  }
  const windowFull = !more && scanned === scanRows;
  const files = filesOf(
    db,
    matches.map((row) => row.id),
  );
  const entries: JournalEntryView[] = [];
  let bytes = 0;
  for (const row of matches) {
    const latest = latestFor(row);
    // Superseded, or ended by a later entry this read leaves out: the entry shows where its task stands now.
    const current = latest && (latest.id !== row.id || latest.status !== row.status) ? latest.status : null;
    const entry = view(row, files.get(row.id) ?? [], current);
    bytes += JSON.stringify(entry).length;
    if (entries.length > 0 && bytes > params.maxBytes) {
      more = true;
      break;
    }
    entries.push(entry);
  }
  const tail = entries.at(-1);
  const next = more && tail ? { at: tail.at, id: tail.id } : windowFull ? last : null;
  return { entries, next, scanned, windowFull, index: plan.index };
}
