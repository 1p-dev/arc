import { normalizeSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { JOURNAL_SCALES, JOURNAL_URGENCIES, type JournalReadFilters } from "./fields.js";

/**
 * How a journal read walks the table, decided purely from its filters.
 *
 * Every read walks ONE index newest first, named with `INDEXED BY` so the plan
 * cannot drift with the data, and stops after `scanRows` rows whatever the
 * other filters are. The most selective filter present drives the walk (a
 * file name, a task, a writer, a team, the caller's branch or tree, a status,
 * a project, else time; a team walks `journal_teams` as a file name walks
 * `journal_files`); everything else is checked on the rows the walk yields,
 * here, in `keep`. So no read reads the whole table: one that finds too little
 * in its window says so with a cursor, and the next read resumes where it
 * stopped.
 */

/** Where a read reaches in the tree, and the one project it keeps to. */
export type JournalScopeResolved = (
  | { kind: "all" }
  | { kind: "tree"; rootKey: string }
  | { kind: "branch"; rootKey: string; sessionKeys: readonly string[] }
) & {
  /** The id of the project the read keeps to; absent or null, every project, untagged entries among them. */
  project?: string | null;
};

export type JournalRow = {
  id: number;
  at: number;
  who: string;
  session_key: string;
  manager_key: string | null;
  root_key: string;
  status: string;
  task_id: string | null;
  note: string;
  role: string | null;
  /** The entry's set of team ids as stored, a JSON array; null before teams. */
  teams: string | null;
  kind: string;
  scale: string;
  urgency: string;
  /** The arc the writer belonged to; null outside one. */
  arc: string | null;
  /** The project the writer's session was filed under; null on an entry not yet tagged. */
  project: string | null;
  /** 1 on the runtime's own task rows, else 0. */
  runtime: number;
  /** The entry's headline; null when it has none, as on every entry written before headlines. */
  headline: string | null;
  /** What a waiting or blocked status waits on; both null when it names nothing, as on every entry written before waits. */
  wait_kind: string | null;
  wait_ref: string | null;
  /** The file-name walk only: the path of the file row that matched. */
  matched_path?: string;
};

export type JournalScanPlan = {
  /** The index the walk is forced onto. */
  index: string;
  sql: string;
  params: Array<string | number>;
  /** The filters the index does not answer, checked on each row it yields. */
  keep: (row: JournalRow) => boolean;
};

const COLUMNS =
  "id, at, who, session_key, manager_key, root_key, status, task_id, note, role, teams, kind, scale, urgency, arc, project, runtime, headline, wait_kind, wait_ref";
const E_COLUMNS =
  "e.id, e.at, e.who, e.session_key, e.manager_key, e.root_key, e.status, e.task_id, e.note, e.role, e.teams, e.kind, e.scale, e.urgency, e.arc, e.project, e.runtime, e.headline, e.wait_kind, e.wait_ref";

/** The walks that go through a side table, joined back to the entry: a file name, or a team. */
const SIDE_WALKS = {
  f: { from: "journal_files f", select: `${E_COLUMNS}, f.path AS matched_path` },
  t: { from: "journal_teams t", select: E_COLUMNS },
} as const;

type Driver = { index: string; side?: keyof typeof SIDE_WALKS; equals: Array<[string, string]> };

/** An entry's set of team ids, from the stored JSON; empty for an entry written before teams. */
export function parseJournalTeams(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((team): team is string => typeof team === "string") : [];
  } catch {
    return [];
  }
}

function hasSeparator(path: string): boolean {
  return path.includes("/") || path.includes("\\");
}

/** The last segment of a path, as `journal_files.name` stores it. */
export function journalFileName(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut >= 0 ? path.slice(cut + 1) : path;
}

/** `path` is `tail`, or ends with it at a segment boundary: `a/b/c.ts` ends with `b/c.ts`, not `/c.ts` with `bc.ts`. */
function endsWithPath(path: string | undefined, tail: string): boolean {
  return path !== undefined && (path === tail || path.endsWith(`/${tail}`) || path.endsWith(`\\${tail}`));
}

/**
 * The session `who` names, when it is a session key rather than a label.
 * Entries keep the label in `who` when a session has one, so a key matches by
 * session or it matches nothing (review of lane C, finding 4).
 */
function sessionKeyNamed(who: string | null): string | null {
  return who !== null && parseAgentSessionKey(who) ? normalizeSessionKey(who) : null;
}

function chooseDriver(filters: JournalReadFilters, scope: JournalScopeResolved): Driver {
  if (filters.file !== null) {
    return { index: "idx_journal_files_name", side: "f", equals: [["f.name", journalFileName(filters.file)]] };
  }
  if (filters.taskId !== null) {
    return { index: "idx_journal_entries_task", equals: [["task_id", filters.taskId]] };
  }
  const whoKey = sessionKeyNamed(filters.who);
  if (whoKey !== null) {
    return { index: "idx_journal_entries_session", equals: [["session_key", whoKey]] };
  }
  if (filters.who !== null) {
    return { index: "idx_journal_entries_who", equals: [["who", filters.who]] };
  }
  if (filters.team !== null) {
    // The WITHOUT ROWID table's own key (team, at, entry_id), by the name SQLite gives it.
    return { index: "sqlite_autoindex_journal_teams_1", side: "t", equals: [["t.team", filters.team]] };
  }
  if (filters.arc !== null) {
    return { index: "idx_journal_entries_arc", equals: [["arc", filters.arc]] };
  }
  if (scope.kind === "branch" && scope.sessionKeys.length === 1) {
    return { index: "idx_journal_entries_session", equals: [["session_key", scope.sessionKeys[0]]] };
  }
  if (scope.kind !== "all" && filters.status !== null) {
    return {
      index: "idx_journal_entries_root_status",
      equals: [
        ["root_key", scope.rootKey],
        ["status", filters.status],
      ],
    };
  }
  if (scope.kind !== "all") {
    return { index: "idx_journal_entries_root", equals: [["root_key", scope.rootKey]] };
  }
  // A status before a project: a rare status (blocked, failed) is found on its
  // own index, and the project is checked on the rows it yields.
  if (filters.status !== null) {
    return { index: "idx_journal_entries_status", equals: [["status", filters.status]] };
  }
  if (scope.project) {
    return { index: "idx_journal_entries_project", equals: [["project", scope.project]] };
  }
  return { index: "idx_journal_entries_at", equals: [] };
}

function keepFor(
  filters: JournalReadFilters,
  scope: JournalScopeResolved,
  driver: Driver,
): (row: JournalRow) => boolean {
  // The team walk has matched the team already; any other walk checks it here.
  const team = driver.side === "t" ? null : filters.team;
  const members = scope.kind === "branch" ? new Set(scope.sessionKeys) : null;
  const project = scope.project ?? null;
  const whoKey = sessionKeyNamed(filters.who);
  const needle = filters.text?.toLowerCase() ?? null;
  const minScale = filters.minScale === null ? 0 : JOURNAL_SCALES.indexOf(filters.minScale);
  const minUrgency = filters.minUrgency === null ? 0 : JOURNAL_URGENCIES.indexOf(filters.minUrgency);
  const fileSuffix = filters.file !== null && hasSeparator(filters.file) ? filters.file : null;
  return (row) =>
    (filters.status === null || row.status === filters.status) &&
    (filters.taskId === null || row.task_id === filters.taskId) &&
    (filters.who === null || (whoKey !== null ? row.session_key === whoKey : row.who === filters.who)) &&
    (team === null || parseJournalTeams(row.teams).includes(team)) &&
    (filters.role === null || row.role === filters.role) &&
    (filters.kind === null || row.kind === filters.kind) &&
    (filters.runtime || row.runtime === 0) &&
    (minScale === 0 || JOURNAL_SCALES.indexOf(row.scale as never) >= minScale) &&
    (minUrgency === 0 || JOURNAL_URGENCIES.indexOf(row.urgency as never) >= minUrgency) &&
    (filters.arc === null || row.arc === filters.arc) &&
    (scope.kind === "all" || row.root_key === scope.rootKey) &&
    (project === null || row.project === project) &&
    (members === null || members.has(row.session_key)) &&
    (fileSuffix === null || endsWithPath(row.matched_path, fileSuffix)) &&
    (needle === null || row.note.toLowerCase().includes(needle));
}

/** The one walk a read makes, and what it checks on each row. */
export function planJournalScan(
  filters: JournalReadFilters,
  scope: JournalScopeResolved,
  scanRows: number,
): JournalScanPlan {
  const driver = chooseDriver(filters, scope);
  const side = driver.side ? SIDE_WALKS[driver.side] : null;
  const at = driver.side ? `${driver.side}.at` : "at";
  const id = driver.side ? `${driver.side}.entry_id` : "id";
  const where: string[] = driver.equals.map(([column]) => `${column} = ?`);
  const params: Array<string | number> = driver.equals.map(([, value]) => value);
  if (filters.sinceMs !== null) {
    where.push(`${at} >= ?`);
    params.push(filters.sinceMs);
  }
  if (filters.untilMs !== null) {
    where.push(`${at} <= ?`);
    params.push(filters.untilMs);
  }
  if (filters.cursor !== null) {
    where.push(`(${at}, ${id}) < (?, ?)`);
    params.push(filters.cursor.at, filters.cursor.id);
  }
  params.push(scanRows);
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const sql = side
    ? `SELECT ${side.select} FROM ${side.from} INDEXED BY ${driver.index}
         JOIN journal_entries e ON e.id = ${id}
         ${whereSql} ORDER BY ${at} DESC, ${id} DESC LIMIT ?`
    : `SELECT ${COLUMNS} FROM journal_entries INDEXED BY ${driver.index}
         ${whereSql} ORDER BY at DESC, id DESC LIMIT ?`;
  return { index: driver.index, sql, params, keep: keepFor(filters, scope, driver) };
}
