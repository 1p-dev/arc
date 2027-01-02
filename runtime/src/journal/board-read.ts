/**
 * Bounded journal read for the Dashboard Kanban board (`journal.board`):
 * open tasks (alive chat, age cap, live-run/future-time keep, no cron runs),
 * exact Done today count + newest finished cards, and 7-day visible-move /
 * completion bars with bounded finished-day caching and `setImmediate` yields.
 */

import type { DatabaseSync } from "node:sqlite";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { resolveProjectIdByIdOrName } from "../projects/store.js";
import { parseAgentIdFromKey } from "../sessions/session-files.js";
import { isCronSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { getJournalDb } from "./database.js";
import {
  hasJournalControlCharacter,
  JOURNAL_ALL_PROJECTS,
  type JournalUrgency,
  type JournalWaitKind,
} from "./fields.js";
import { createTaskLatestReader } from "./task-status.js";

const LIMITS = {
  maxDays: 7,
  defaultOpen: 80,
  maxOpen: 200,
  defaultDone: 20,
  maxDone: 50,
  defaultAgeHours: 24,
  maxAgeHours: 168,
  minDayMs: 23 * 60 * 60_000,
  maxDayMs: 25 * 60 * 60_000,
  openScanCap: 20_000,
  timeWaitScanCap: 2_000,
  maxCachedDays: 128,
  finishedGraceMs: 15_000,
} as const;

const checkBound = (raw: unknown, fallback: number, max: number, intOnly: boolean): number | null => {
  const val = raw ?? fallback;
  return typeof val === "number" && (intOnly ? Number.isInteger(val) : Number.isFinite(val)) && val >= 1 && val <= max
    ? val
    : null;
};

export type JournalBoardDayWindow = { key: string; startMs: number; endMs: number };
export type ParsedJournalBoardParams = {
  project: string | null;
  days: JournalBoardDayWindow[];
  openLimit: number;
  doneLimit: number;
  openMaxAgeHours: number;
};
export type JournalBoardCard = {
  id: number;
  at: number;
  taskId: string;
  project: string | null;
  sessionKey: string;
  who: string;
  status: "active" | "waiting" | "blocked" | "completed";
  headline?: string;
  note: string;
  urgency: JournalUrgency;
  waitsOn?: { kind: JournalWaitKind; ref: string };
};
export type JournalBoardDayBar = { key: string; moves: number | null; completed: number | null; partial: boolean };
export type JournalBoardResponse = {
  open: JournalBoardCard[];
  openTotal: number;
  openTruncated: boolean;
  nextTotal: number;
  checkingTotal: number;
  doneTodayTotal: number;
  doneToday: JournalBoardCard[];
  sevenDays: JournalBoardDayBar[];
  journalOldestAtMs: number | null;
  cacheHit: boolean;
};
export type JournalBoardDeps = {
  db?: DatabaseSync;
  now?: () => number;
  resolveProject?: (idOrName: string) => string | null;
  filterLiveSessions?: (sessionKeys: readonly string[]) => Set<string>;
  activeSessionKeys?: () => readonly string[];
  yieldBetweenDays?: () => Promise<void>;
};
export type BoardStage = "working" | "waiting" | "checking" | "terminal";

/** Visible stage for move counting (`checking` = waiting on run/report/review; terminal is not a move). */
export function boardStageOf(status: string, waitKind: string | null): BoardStage {
  if (status === "completed" || status === "failed" || status === "stopped") {
    return "terminal";
  }
  return status === "active"
    ? "working"
    : status === "waiting" && (waitKind === "run" || waitKind === "report" || waitKind === "review")
      ? "checking"
      : "waiting";
}

type CachedDay = { moves: number; completed: number; partial: boolean; oldestAtMs: number };
const finishedDayCache = new Map<string, CachedDay>();
export const clearJournalBoardDayCache = (): void => finishedDayCache.clear();

function defaultResolveProject(idOrName: string): string | null {
  try {
    return resolveProjectIdByIdOrName(idOrName);
  } catch (err) {
    if (err instanceof Error && (err.message === "project_not_found" || err.message === "project_name_ambiguous")) {
      return null;
    }
    throw err;
  }
}

/** Fail closed: a session store error throws so the board keeps existing rows instead of emptying. */
export function defaultFilterLiveSessions(sessionKeys: readonly string[]): Set<string> {
  if (sessionKeys.length === 0) {
    return new Set();
  }
  const liveness = SessionStore.getManyFields(
    sessionKeys.map((sessionKey) => ({
      storePath: resolveStorePath(undefined, { agentId: parseAgentIdFromKey(sessionKey) || "main" }),
      sessionKey,
    })),
    ["sessionId", "haltedAt", "status"],
  );
  return new Set(
    sessionKeys.filter((sk) => {
      const info = liveness.get(sk);
      return (
        Boolean(info) &&
        typeof info?.haltedAt !== "number" &&
        info?.status !== "killed" &&
        !(info?.sessionId && isChatGenerationTrashed(normalizeSessionKey(sk), info.sessionId))
      );
    }),
  );
}

const defaultYield = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function parseJournalBoardParams(
  raw: Record<string, unknown>,
  resolveProject: (idOrName: string) => string | null = defaultResolveProject,
): { ok: true; value: ParsedJournalBoardParams } | { ok: false; message: string } {
  const rawDays = raw.days;
  if (!Array.isArray(rawDays) || rawDays.length === 0 || rawDays.length > LIMITS.maxDays) {
    return { ok: false, message: `days must be an array of 1 to ${LIMITS.maxDays} local day windows.` };
  }
  const days: JournalBoardDayWindow[] = [];
  for (let i = 0; i < rawDays.length; i += 1) {
    const r = rawDays[i] as Record<string, unknown> | null;
    if (
      !r ||
      typeof r !== "object" ||
      Array.isArray(r) ||
      typeof r.key !== "string" ||
      !r.key.trim() ||
      r.key.length > 32 ||
      hasJournalControlCharacter(r.key) ||
      typeof r.startMs !== "number" ||
      !Number.isSafeInteger(r.startMs) ||
      typeof r.endMs !== "number" ||
      !Number.isSafeInteger(r.endMs)
    ) {
      return { ok: false, message: `days[${i}] must have a short key and safe integer startMs/endMs.` };
    }
    const span = r.endMs - r.startMs;
    if (span < LIMITS.minDayMs || span > LIMITS.maxDayMs || (i > 0 && r.startMs < days[i - 1].endMs)) {
      return { ok: false, message: `days[${i}] must span 23 to 25 hours and stay ordered.` };
    }
    days.push({ key: r.key.trim(), startMs: r.startMs, endMs: r.endMs });
  }
  const openLimit = checkBound(raw.openLimit, LIMITS.defaultOpen, LIMITS.maxOpen, true);
  const doneLimit = checkBound(raw.doneLimit, LIMITS.defaultDone, LIMITS.maxDone, true);
  const openMaxAgeHours = checkBound(raw.openMaxAgeHours, LIMITS.defaultAgeHours, LIMITS.maxAgeHours, false);
  if (openLimit === null || doneLimit === null || openMaxAgeHours === null) {
    return { ok: false, message: "openLimit, doneLimit, or openMaxAgeHours is out of range." };
  }
  let project: string | null = null;
  if (raw.project !== undefined && raw.project !== null) {
    if (typeof raw.project !== "string" || !raw.project.trim() || hasJournalControlCharacter(raw.project)) {
      return { ok: false, message: "project must be a non-empty project id, name, or 'all'." };
    }
    const trimmed = raw.project.trim();
    if (trimmed.toLowerCase() !== JOURNAL_ALL_PROJECTS) {
      project = resolveProject(trimmed);
      if (project === null) {
        return {
          ok: false,
          message: `project names no single project here: give a project's id or exact name, or ${JOURNAL_ALL_PROJECTS} for every project.`,
        };
      }
    }
  }
  return { ok: true, value: { project, days, openLimit, doneLimit, openMaxAgeHours } };
}

type RawCardRow = {
  id: number;
  at: number;
  who: string;
  session_key: string;
  task_id: string;
  project: string | null;
  status: string;
  note: string;
  headline: string | null;
  urgency: string;
  wait_kind: string | null;
  wait_ref: string | null;
};
type DayRow = Pick<RawCardRow, "id" | "at" | "session_key" | "task_id" | "project" | "status" | "wait_kind">;

const CARD_COLS = "id, at, who, session_key, task_id, project, status, note, headline, urgency, wait_kind, wait_ref";
const taskKey = (taskId: string, project: string | null) => `${project ?? ""}\0${taskId}`;
const projectScope = (project: string | null) =>
  project !== null
    ? { index: "idx_journal_entries_project", where: "project = ? AND ", args: [project] as string[] }
    : { index: "idx_journal_entries_at", where: "", args: [] as string[] };

function rowToCard(r: RawCardRow): JournalBoardCard {
  return {
    id: r.id,
    at: r.at,
    taskId: r.task_id,
    project: r.project,
    sessionKey: r.session_key,
    who: r.who,
    status: r.status as JournalBoardCard["status"],
    ...(r.headline ? { headline: r.headline } : {}),
    note: r.note,
    urgency: r.urgency as JournalUrgency,
    ...(r.wait_kind && r.wait_ref ? { waitsOn: { kind: r.wait_kind as JournalWaitKind, ref: r.wait_ref } } : {}),
  };
}

function computeSingleDay(
  db: DatabaseSync,
  project: string | null,
  day: JournalBoardDayWindow,
  isToday: boolean,
  doneTodayTotal: number,
): { moves: number; completed: number } {
  const scope = projectScope(project);
  const rows = db
    .prepare(
      `SELECT id, at, session_key, task_id, project, status, wait_kind FROM journal_entries INDEXED BY ${scope.index}
        WHERE ${scope.where}at >= ? AND at < ? AND runtime = 0 AND task_id IS NOT NULL ORDER BY at ASC, id ASC`,
    )
    .all(...scope.args, day.startMs, day.endMs) as DayRow[];
  if (rows.length === 0) {
    return { moves: 0, completed: isToday ? doneTodayTotal : 0 };
  }
  rows.sort((a, b) => a.id - b.id);
  const prevProbe = db.prepare(
    `SELECT status, wait_kind FROM journal_entries INDEXED BY idx_journal_entries_task
      WHERE task_id = ? AND project IS ? AND runtime = 0 AND at < ? AND id < ? ORDER BY id DESC LIMIT 1`,
  );
  const stageByTask = new Map<string, BoardStage | null>();
  const lastStatus = new Map<string, string>();
  let moves = 0;
  for (const row of rows) {
    if (isCronSessionKey(row.session_key)) {
      continue;
    }
    const key = taskKey(row.task_id, row.project);
    const prevStage = stageByTask.has(key)
      ? (stageByTask.get(key) ?? null)
      : (() => {
          const p = prevProbe.get(row.task_id, row.project, day.startMs, row.id) as
            | { status: string; wait_kind: string | null }
            | undefined;
          return p ? boardStageOf(p.status, p.wait_kind) : null;
        })();
    const nextStage = boardStageOf(row.status, row.wait_kind);
    if (nextStage !== "terminal" && nextStage !== prevStage) {
      moves += 1;
    }
    stageByTask.set(key, nextStage);
    lastStatus.set(key, row.status);
  }
  const completed = isToday ? doneTodayTotal : [...lastStatus.values()].filter((s) => s === "completed").length;
  return { moves, completed };
}

export async function readJournalBoard(
  params: ParsedJournalBoardParams,
  deps: JournalBoardDeps = {},
): Promise<JournalBoardResponse> {
  const nowFn = deps.now ?? Date.now;
  const db = deps.db ?? getJournalDb();
  const filterLive = deps.filterLiveSessions ?? defaultFilterLiveSessions;
  const yieldBetweenDays = deps.yieldBetweenDays ?? defaultYield;
  const { project, days, openLimit, doneLimit, openMaxAgeHours } = params;
  const today = days[days.length - 1];
  const scope = projectScope(project);
  const projAnd = project !== null ? " AND project = ?" : "";
  const projArg = project !== null ? [project] : [];
  const projectKey = project ?? JOURNAL_ALL_PROJECTS;

  const oldestStmt = db.prepare(`SELECT MIN(at) AS oldest FROM journal_entries INDEXED BY idx_journal_entries_at`);
  const readOldestAtMs = (): number | null => {
    const row = oldestStmt.get() as { oldest: number | null } | undefined;
    return typeof row?.oldest === "number" ? row.oldest : null;
  };

  // 1. Finished past days first, yielding before each uncached day; cache only once 15 s past day end.
  let journalOldestAtMs = readOldestAtMs();
  const sevenDays: JournalBoardDayBar[] = [];
  let cacheHit = true;
  for (let i = 0; i < days.length - 1; i += 1) {
    const day = days[i];
    if (journalOldestAtMs === null || day.endMs <= journalOldestAtMs) {
      sevenDays.push({ key: day.key, moves: null, completed: null, partial: false });
      continue;
    }
    const isFinished = day.endMs + LIMITS.finishedGraceMs <= nowFn();
    const cacheKey = `${projectKey}:${day.startMs}:${day.endMs}`;
    if (isFinished) {
      const cached = finishedDayCache.get(cacheKey);
      if (cached && !(journalOldestAtMs > cached.oldestAtMs && journalOldestAtMs > day.startMs)) {
        finishedDayCache.delete(cacheKey);
        finishedDayCache.set(cacheKey, cached);
        sevenDays.push({ key: day.key, moves: cached.moves, completed: cached.completed, partial: cached.partial });
        continue;
      }
      finishedDayCache.delete(cacheKey);
    }
    cacheHit = false;
    await yieldBetweenDays();
    journalOldestAtMs = readOldestAtMs();
    if (journalOldestAtMs === null || day.endMs <= journalOldestAtMs) {
      sevenDays.push({ key: day.key, moves: null, completed: null, partial: false });
      continue;
    }
    const partial = journalOldestAtMs > day.startMs && journalOldestAtMs < day.endMs;
    const stats = computeSingleDay(db, project, day, false, 0);
    if (isFinished) {
      if (finishedDayCache.size >= LIMITS.maxCachedDays) {
        const oldest = finishedDayCache.keys().next().value;
        if (oldest !== undefined) {
          finishedDayCache.delete(oldest);
        }
      }
      finishedDayCache.set(cacheKey, { ...stats, partial, oldestAtMs: journalOldestAtMs });
    }
    sevenDays.push({ key: day.key, ...stats, partial });
  }

  // 2. Open cards, Done today, and today's bar together in one synchronous pass (consistent snapshot).
  const nowMs = nowFn();
  journalOldestAtMs = readOldestAtMs();
  const activeSessions = new Set(
    (deps.activeSessionKeys ? deps.activeSessionKeys() : []).filter((k) => !isCronSessionKey(k)),
  );
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });

  const minOpenAt = nowMs - openMaxAgeHours * 60 * 60_000;
  const recentRows = db
    .prepare(
      `SELECT ${CARD_COLS} FROM journal_entries INDEXED BY ${scope.index}
        WHERE ${scope.where}at >= ? AND runtime = 0 AND task_id IS NOT NULL ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(...scope.args, minOpenAt, LIMITS.openScanCap) as RawCardRow[];
  const nowIso = new Date(nowMs).toISOString();
  const futureTimeRows = (
    db
      .prepare(
        `SELECT ${CARD_COLS} FROM journal_entries INDEXED BY idx_journal_entries_wait
          WHERE wait_kind = 'time' AND wait_ref > ? AND runtime = 0
            AND task_id IS NOT NULL AND status IN ('waiting', 'blocked')${projAnd} LIMIT ?`,
      )
      .all(nowIso, ...projArg, LIMITS.timeWaitScanCap) as RawCardRow[]
  ).filter((r) => {
    const due = r.wait_ref ? Date.parse(r.wait_ref) : Number.NaN;
    return Number.isFinite(due) && due > nowMs;
  });
  const activeRows: RawCardRow[] = [];
  if (activeSessions.size > 0) {
    const bySession = db.prepare(
      `SELECT ${CARD_COLS} FROM journal_entries INDEXED BY idx_journal_entries_session
        WHERE session_key = ? AND runtime = 0 AND task_id IS NOT NULL${projAnd} ORDER BY at DESC, id DESC LIMIT 10`,
    );
    for (const sk of activeSessions) {
      activeRows.push(...(bySession.all(sk, ...projArg) as RawCardRow[]));
      const nk = normalizeSessionKey(sk);
      if (nk !== sk) {
        activeRows.push(...(bySession.all(nk, ...projArg) as RawCardRow[]));
      }
    }
  }
  const candidateByTask = new Map<string, RawCardRow>();
  for (const row of [...recentRows, ...activeRows, ...futureTimeRows]) {
    if (isCronSessionKey(row.session_key)) {
      continue;
    }
    const key = taskKey(row.task_id, row.project);
    const prev = candidateByTask.get(key);
    if (!prev || row.id > prev.id) {
      candidateByTask.set(key, row);
    }
  }

  const verifiedOpen = [...candidateByTask.values()].filter(
    (r) =>
      (r.status === "active" || r.status === "waiting" || r.status === "blocked") &&
      latestOf(r.task_id, r.project)?.id === r.id,
  );
  const liveSessions = filterLive([...new Set(verifiedOpen.map((r) => r.session_key))]);
  const liveOpen = verifiedOpen
    .filter((r) => liveSessions.has(r.session_key))
    .toSorted((a, b) => b.at - a.at || b.id - a.id);

  const activeNorm = new Set([...activeSessions].map(normalizeSessionKey));
  const seenActive = new Set<string>();
  const workingPriority: RawCardRow[] = [];
  const checkingPriority: RawCardRow[] = [];
  const rest: RawCardRow[] = [];
  for (const r of liveOpen) {
    const nk = normalizeSessionKey(r.session_key);
    const isChk = Boolean(r.wait_ref) && boardStageOf(r.status, r.wait_kind) === "checking";
    if (isChk) {
      checkingPriority.push(r);
    } else if (activeNorm.has(nk) && r.status === "active" && !seenActive.has(nk)) {
      seenActive.add(nk);
      workingPriority.push(r);
    } else {
      rest.push(r);
    }
  }
  const checkingTotal = checkingPriority.length;
  const nextTotal = rest.length;
  const open = [...workingPriority, ...checkingPriority, ...rest].slice(0, openLimit).map(rowToCard);

  const todayDoneRows = db
    .prepare(
      `SELECT ${CARD_COLS} FROM journal_entries INDEXED BY ${scope.index}
        WHERE ${scope.where}at >= ? AND at < ? AND runtime = 0 AND task_id IS NOT NULL AND status = 'completed'
        ORDER BY at DESC, id DESC`,
    )
    .all(...scope.args, today.startMs, today.endMs) as RawCardRow[];
  const doneToday: JournalBoardCard[] = [];
  let doneTodayTotal = 0;
  for (const r of todayDoneRows) {
    if (isCronSessionKey(r.session_key)) {
      continue;
    }
    const latest = latestOf(r.task_id, r.project);
    if (latest?.id === r.id && latest.status === "completed") {
      doneTodayTotal += 1;
      if (doneToday.length < doneLimit) {
        doneToday.push(rowToCard(r));
      }
    }
  }

  sevenDays.push(
    journalOldestAtMs === null
      ? { key: today.key, moves: null, completed: null, partial: false }
      : { key: today.key, ...computeSingleDay(db, project, today, true, doneTodayTotal), partial: false },
  );

  return {
    open,
    openTotal: liveOpen.length,
    openTruncated: liveOpen.length > open.length,
    nextTotal,
    checkingTotal,
    doneTodayTotal,
    doneToday,
    sevenDays,
    journalOldestAtMs,
    cacheHit,
  };
}
