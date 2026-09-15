import { getSubagentRunRelationshipIndex } from "../agents/subagent-registry.js";
import { sqlParams } from "../easy-db/orchestration-store.js";
import { MAX_LINEAGE_DEPTH } from "../sessions/session-lineage.js";
import { getChatCatalogDb as getDb } from "./store.js";

/**
 * A chat's team: its lead chain above it and its helper chats below it.
 *
 * One indexed `WHERE rootKey = ?` over the session_index projection, plus a
 * bounded read of the lead chain. Deliberately NOT the breadth-first walk
 * behind `session_group.get`: that costs one indexed query per node, which is
 * fine for a handful of children and not fine for a team of hundreds on a chat
 * the sidebar opens.
 *
 * Nothing here reads more rows than it returns. The helper page is capped and
 * the count of the rest comes from SQL, not from reading them.
 */

/** Rows older than this are behind "More helpers" rather than on the strip. */
export const DEFAULT_TEAM_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Helper rows returned in one page. */
export const DEFAULT_TEAM_HELPER_LIMIT = 64;

export type SessionTeamRow = {
  key: string;
  agentId: string;
  title: string | null;
  depth: number;
  leadKey: string | null;
  rootKey: string | null;
  /** Last time this chat produced a message; the ordering key for the strip. */
  lastActiveAt: string | null;
  messageCount: number;
  /**
   * Live-run fields from the in-memory subagent registry, absent for a chat
   * that never ran as one.
   *
   * These are why the strip can use this row at all: it shows a status pill, a
   * timeline and a runtime, and orders by start time. Without them the three
   * surfaces would need two different row shapes and would drift, which is the
   * thing one RPC exists to prevent.
   */
  status?: string;
  task?: string;
  startedAt?: number;
  endedAt?: number;
  runtimeMs?: number;
};

export type SessionTeam = {
  rootKey: string;
  /** Deepest level present in the team, so a caller can hide the tree icon. */
  depthMax: number;
  /** Root first, immediate lead last. Empty when the chat is itself a root. */
  leads: SessionTeamRow[];
  current: SessionTeamRow | null;
  helpers: {
    /** Active within the window, most recent first, capped by the limit. */
    active: SessionTeamRow[];
    /** Everything else under this chat, counted in SQL rather than read. */
    moreCount: number;
  };
  totalHelpers: number;
};

const TEAM_COLUMNS = `sessionKey, agentId, title, depth, leadKey, rootKey, lastTextAt, messageCount`;

/**
 * Live-run detail for a set of chats, in one pass over the registry snapshot.
 *
 * One snapshot for the whole team, not a lookup per row: a per-row lookup costs
 * rows x runs, which is the exact shape of the regression the page listing
 * already had to fix.
 */
function liveRunsFor(keys: readonly string[]): Map<string, Partial<SessionTeamRow>> {
  const out = new Map<string, Partial<SessionTeamRow>>();
  if (keys.length === 0) {
    return out;
  }
  try {
    const { runByChildSessionKey } = getSubagentRunRelationshipIndex();
    for (const key of keys) {
      const run = runByChildSessionKey.get(key);
      if (!run) continue;
      out.set(key, {
        status: typeof run.outcome?.status === "string" ? run.outcome.status : run.endedAt ? "done" : "running",
        task: typeof run.task === "string" && run.task.trim() ? run.task.trim() : undefined,
        startedAt: typeof run.startedAt === "number" ? run.startedAt : undefined,
        endedAt: typeof run.endedAt === "number" ? run.endedAt : undefined,
        // Derived, not stored: the registry keeps the two stamps, and a
        // finished run's runtime is the span between them.
        runtimeMs:
          typeof run.startedAt === "number" && typeof run.endedAt === "number"
            ? Math.max(0, run.endedAt - run.startedAt)
            : undefined,
      });
    }
  } catch {
    // The registry is a live cache; a chat with no run detail still renders.
  }
  return out;
}

function withLiveRun(row: SessionTeamRow, live: Map<string, Partial<SessionTeamRow>>): SessionTeamRow {
  const detail = live.get(row.key);
  return detail ? { ...row, ...detail } : row;
}

function toTeamRow(row: Record<string, unknown>): SessionTeamRow {
  return {
    key: String(row.sessionKey ?? ""),
    agentId: row.agentId != null ? String(row.agentId) : "main",
    title: row.title != null ? String(row.title) : null,
    depth: Math.max(0, Number(row.depth ?? 0)),
    leadKey: row.leadKey != null ? String(row.leadKey) : null,
    rootKey: row.rootKey != null ? String(row.rootKey) : null,
    lastActiveAt: row.lastTextAt != null ? String(row.lastTextAt) : null,
    messageCount: Number(row.messageCount ?? 0),
  };
}

/**
 * The lead chain above a chat, root first.
 *
 * A walk, but a bounded one: the chat's own depth says exactly how many hops
 * there are, and MAX_LINEAGE_DEPTH caps it regardless. It is a handful of point
 * queries on the primary key, not a tree traversal, and the chain is always
 * returned complete because the operator asked for the leads to always show.
 */
function readLeadChain(startLeadKey: string | null, ownDepth: number): SessionTeamRow[] {
  const chain: SessionTeamRow[] = [];
  const db = getDb();
  const seen = new Set<string>();
  let cursor = startLeadKey;
  const hops = Math.min(Math.max(ownDepth, 0), MAX_LINEAGE_DEPTH);
  for (let hop = 0; hop < hops && cursor; hop += 1) {
    if (seen.has(cursor)) {
      // A cycle means a corrupt chain. Stop with what is proven rather than
      // looping: a partial chain is a display problem, a loop is an outage.
      break;
    }
    seen.add(cursor);
    const row = db
      .prepare(`SELECT ${TEAM_COLUMNS} FROM session_index WHERE sessionKey = ? AND deletedAt IS NULL`)
      .get(...sqlParams(cursor)) as Record<string, unknown> | undefined;
    if (!row) {
      break;
    }
    const lead = toTeamRow(row);
    chain.push(lead);
    cursor = lead.leadKey;
  }
  // Collected nearest-first; the caller wants root first.
  return chain.reverse();
}

export function readSessionTeam(params: {
  sessionKey: string;
  activeWithinMs?: number;
  helperLimit?: number;
  now?: number;
}): SessionTeam {
  const db = getDb();
  const sessionKey = params.sessionKey.trim();
  const activeWithinMs = params.activeWithinMs ?? DEFAULT_TEAM_ACTIVE_WINDOW_MS;
  const helperLimit = Math.max(1, Math.min(params.helperLimit ?? DEFAULT_TEAM_HELPER_LIMIT, 500));
  const now = params.now ?? Date.now();

  const selfRow = db
    .prepare(`SELECT ${TEAM_COLUMNS} FROM session_index WHERE sessionKey = ? AND deletedAt IS NULL`)
    .get(...sqlParams(sessionKey)) as Record<string, unknown> | undefined;

  if (!selfRow) {
    // A chat the catalogue has never indexed is a team of one, not an error:
    // the strip and the sidebar both render it as a lead with no helpers.
    return {
      rootKey: sessionKey,
      depthMax: 0,
      leads: [],
      current: null,
      helpers: { active: [], moreCount: 0 },
      totalHelpers: 0,
    };
  }

  const current = toTeamRow(selfRow);
  // An unprojected row roots at itself, so the team query degrades to "just me"
  // rather than to a scan of every row whose rootKey is null.
  const rootKey = current.rootKey ?? current.key;

  const leads = readLeadChain(current.leadKey, current.depth);

  // Helpers of THIS chat, not of the whole team: the sidebar slides open the
  // chats this one spawned. The root scopes the query so it rides
  // idx_session_index_root_depth_recency instead of the leadKey column alone.
  const cutoff = new Date(now - activeWithinMs).toISOString();
  const active = (
    db
      .prepare(
        `SELECT ${TEAM_COLUMNS} FROM session_index
          WHERE rootKey = ? AND leadKey = ? AND deletedAt IS NULL
            AND lastTextAt IS NOT NULL AND lastTextAt >= ?
          ORDER BY lastTextAt DESC, sessionKey
          LIMIT ?`,
      )
      .all(...sqlParams(rootKey, current.key, cutoff, helperLimit)) as Record<string, unknown>[]
  ).map(toTeamRow);

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total, MAX(depth) AS depthMax FROM session_index
        WHERE rootKey = ? AND leadKey = ? AND deletedAt IS NULL`,
    )
    .get(...sqlParams(rootKey, current.key)) as { total?: number; depthMax?: number } | undefined;

  const totalHelpers = Math.max(0, Number(totals?.total ?? 0));
  const teamDepth = db
    .prepare(`SELECT MAX(depth) AS depthMax FROM session_index WHERE rootKey = ? AND deletedAt IS NULL`)
    .get(...sqlParams(rootKey)) as { depthMax?: number } | undefined;

  // One registry pass for the whole answer, after the rows are known.
  const live = liveRunsFor([current.key, ...leads.map((row) => row.key), ...active.map((row) => row.key)]);
  return {
    rootKey,
    depthMax: Math.max(current.depth, Number(teamDepth?.depthMax ?? 0)),
    leads: leads.map((row) => withLiveRun(row, live)),
    current: withLiveRun(current, live),
    helpers: {
      active: active.map((row) => withLiveRun(row, live)),
      moreCount: Math.max(0, totalHelpers - active.length),
    },
    totalHelpers,
  };
}
