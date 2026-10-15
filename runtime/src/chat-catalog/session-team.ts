import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  buildSessionGroupMember,
  loadSessionEntriesForKeys,
  type SessionGroupMember,
} from "../gateway/session-utils.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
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

/**
 * A member of a team.
 *
 * The SAME shape `session_group.get` returns, plus the three facts the team
 * query adds. Deliberately not a thinner row of its own: the strip reads a
 * dozen fields off this with a precedence (live run first, session entry
 * second) that is easy to re-derive slightly differently and impossible to
 * notice, so both surfaces go through one builder.
 */
export type SessionTeamRow = SessionGroupMember & {
  rootKey: string | null;
  /** Last time this chat produced a message, from the catalogue. */
  lastActiveAt: string | null;
  /** Catalogue message count, which the strip prefers over the transcript. */
  messageCount: number;
};

export type SessionTeam = {
  rootKey: string;
  /** Deepest level present in the team, so a caller can hide the tree icon. */
  depthMax: number;
  /** Root first, immediate lead last. Empty when the chat is itself a root. */
  leads: SessionTeamRow[];
  current: SessionTeamRow | null;
  helpers: {
    /**
     * Active within the window, most recent first, capped by the limit. When
     * the caller names `minHelpers` and the window holds fewer, the most
     * recent older helpers fill the list up to that many (the sidebar's rule;
     * the strip keeps the window alone).
     */
    active: SessionTeamRow[];
    /** Everything else under this chat, counted in SQL rather than read. */
    moreCount: number;
  };
  totalHelpers: number;
};

const TEAM_COLUMNS = `sessionKey, agentId, depth, leadKey, rootKey, title, lastTextAt, messageCount`;

type CatalogueRow = {
  key: string;
  depth: number;
  leadKey: string | null;
  rootKey: string | null;
  /** The chat's title from the catalogue, the sidebar's name for it. */
  title: string | null;
  lastActiveAt: string | null;
  messageCount: number;
};

function cell(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function toCatalogueRow(row: Record<string, unknown>): CatalogueRow {
  return {
    key: cell(row.sessionKey) ?? "",
    depth: Math.max(0, Number(row.depth ?? 0)),
    leadKey: cell(row.leadKey),
    rootKey: cell(row.rootKey),
    title: cell(row.title),
    lastActiveAt: cell(row.lastTextAt),
    messageCount: Number(row.messageCount ?? 0),
  };
}

function buildTeamRow(
  row: CatalogueRow,
  store: Record<string, SessionEntry>,
  cfg: PlayerOneConfig,
  childKeys: string[],
): SessionTeamRow {
  const member = buildSessionGroupMember({
    key: row.key,
    depth: row.depth,
    parentKey: row.leadKey ?? undefined,
    childKeys,
    store,
    cfg,
  });
  return {
    ...member,
    // The catalogue title names the chat the way the sidebar does; the store
    // entry's display name is the fallback (operator, 2026-09-15: the tree's
    // popup showed no chat titles).
    displayName: row.title?.trim() || member.displayName,
    rootKey: row.rootKey,
    lastActiveAt: row.lastActiveAt,
    messageCount: row.messageCount,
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
function readLeadChainRows(startLeadKey: string | null, ownDepth: number): CatalogueRow[] {
  const chain: CatalogueRow[] = [];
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
    const lead = toCatalogueRow(row);
    chain.push(lead);
    cursor = lead.leadKey;
  }
  // Collected nearest-first; the caller wants root first.
  return chain.toReversed();
}

export function readSessionTeam(params: {
  sessionKey: string;
  activeWithinMs?: number;
  helperLimit?: number;
  /** At least this many helpers, the window's first and then the most recent
   *  older ones, never more than the limit. Zero (the default) is the window alone. */
  minHelpers?: number;
  now?: number;
}): SessionTeam {
  const db = getDb();
  const sessionKey = params.sessionKey.trim();
  const activeWithinMs = params.activeWithinMs ?? DEFAULT_TEAM_ACTIVE_WINDOW_MS;
  const helperLimit = Math.max(1, Math.min(params.helperLimit ?? DEFAULT_TEAM_HELPER_LIMIT, 500));
  const minHelpers = Math.max(0, Math.min(Math.floor(params.minHelpers ?? 0), helperLimit));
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

  const current = toCatalogueRow(selfRow);
  // An unprojected row roots at itself, so the team query degrades to "just me"
  // rather than to a scan of every row whose rootKey is null.
  const rootKey = current.rootKey ?? current.key;
  const leadRows = readLeadChainRows(current.leadKey, current.depth);

  // Helpers of THIS chat, not of the whole team: the sidebar slides open the
  // chats this one spawned. The root scopes the query so it rides
  // idx_session_index_root_depth_recency instead of the leadKey column alone.
  const cutoff = new Date(now - activeWithinMs).toISOString();
  // `COALESCE(lastTextAt, createdAt)`: a helper that has just been spawned and
  // has not spoken yet has no `lastTextAt`, and reading the window off that
  // column alone hid every helper for the seconds between its spawn and its
  // first message -- on the avatar strip, which is exactly when an operator is
  // watching for it to appear. A chat created inside the window is active; one
  // created outside it and never used falls behind "More helpers" like any
  // other stale row.
  const activity = "COALESCE(lastTextAt, createdAt)";
  const activeRows = (
    db
      .prepare(
        `SELECT ${TEAM_COLUMNS} FROM session_index
          WHERE rootKey = ? AND leadKey = ? AND deletedAt IS NULL
            AND ${activity} >= ?
          ORDER BY ${activity} DESC, sessionKey
          LIMIT ?`,
      )
      .all(...sqlParams(rootKey, current.key, cutoff, helperLimit)) as Record<string, unknown>[]
  ).map(toCatalogueRow);
  // The sidebar shows at least `minHelpers` rows even when the window holds
  // fewer (operator, 2026-09-16: "at least 10 items always, even if they're
  // old"), filled with the most recent older helpers. One more bounded read,
  // only when the window came up short; the two ranges are complementary, so
  // no row appears twice, and the count behind "More helpers" still follows.
  if (activeRows.length < minHelpers) {
    const older = (
      db
        .prepare(
          `SELECT ${TEAM_COLUMNS} FROM session_index
            WHERE rootKey = ? AND leadKey = ? AND deletedAt IS NULL
              AND ${activity} < ?
            ORDER BY ${activity} DESC, sessionKey
            LIMIT ?`,
        )
        .all(...sqlParams(rootKey, current.key, cutoff, minHelpers - activeRows.length)) as Record<string, unknown>[]
    ).map(toCatalogueRow);
    activeRows.push(...older);
  }

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total FROM session_index
        WHERE rootKey = ? AND leadKey = ? AND deletedAt IS NULL`,
    )
    .get(...sqlParams(rootKey, current.key)) as { total?: number } | undefined;
  const totalHelpers = Math.max(0, Number(totals?.total ?? 0));

  const teamDepth = db
    .prepare(`SELECT MAX(depth) AS depthMax FROM session_index WHERE rootKey = ? AND deletedAt IS NULL`)
    .get(...sqlParams(rootKey)) as { depthMax?: number } | undefined;

  // One bounded entry read for exactly the rows this answer returns, then the
  // shared builder, so these rows are the ones session_group.get would produce.
  const cfg = loadConfig();
  const allRows = [...leadRows, current, ...activeRows];
  const store = loadSessionEntriesForKeys(
    allRows.map((row) => row.key),
    cfg,
  );
  const childKeysOf = (key: string): string[] => (key === current.key ? activeRows.map((row) => row.key) : []);
  const build = (row: CatalogueRow) => buildTeamRow(row, store, cfg, childKeysOf(row.key));

  return {
    rootKey,
    depthMax: Math.max(current.depth, Number(teamDepth?.depthMax ?? 0)),
    leads: leadRows.map(build),
    current: build(current),
    helpers: {
      active: activeRows.map(build),
      moreCount: Math.max(0, totalHelpers - activeRows.length),
    },
    totalHelpers,
  };
}

/** Rows the tree answers by default when the caller names no limit. */
export const DEFAULT_TEAM_TREE_LIMIT = 300;
/** The most rows one tree answer carries, whatever the caller asks for. */
export const MAX_TEAM_TREE_LIMIT = 1000;

export type SessionTeamTree = {
  rootKey: string;
  /** Every non-deleted row under the root, depth first then key. */
  rows: SessionTeamRow[];
  /** True when the limit stopped the read before the team ran out. */
  truncated: boolean;
};

/**
 * The whole team under a root, for the tree modal.
 *
 * `session_team.get` deliberately returns one chat's slice (its lead chain and
 * its own helpers) because the strip and the sidebar open it on every
 * selection. The modal opens on a click and wants every level, so it takes
 * this instead: ONE range read on idx_session_index_root_depth_recency
 * (`rootKey = ?`, ordered by depth), bounded by the limit, plus the same
 * entry load the slice does for exactly the rows returned. Truncation is
 * detected by reading one row past the limit, not by a COUNT.
 *
 * Given a session key rather than a root, the root comes from that row's own
 * `rootKey` in one point read; a chat the catalogue has never indexed answers
 * an empty tree, and the modal falls back to the slice it already holds.
 */
export function readSessionTeamTree(params: {
  rootKey?: string;
  sessionKey?: string;
  limit?: number;
}): SessionTeamTree {
  const db = getDb();
  const limit = Math.max(1, Math.min(Math.floor(params.limit ?? DEFAULT_TEAM_TREE_LIMIT), MAX_TEAM_TREE_LIMIT));
  const pointRead = db.prepare(`SELECT ${TEAM_COLUMNS} FROM session_index WHERE sessionKey = ? AND deletedAt IS NULL`);

  let rootKey = params.rootKey?.trim() ?? "";
  if (!rootKey) {
    const sessionKey = params.sessionKey?.trim() ?? "";
    const selfRow = sessionKey
      ? (pointRead.get(...sqlParams(sessionKey)) as Record<string, unknown> | undefined)
      : undefined;
    if (!selfRow) {
      return { rootKey: sessionKey, rows: [], truncated: false };
    }
    const current = toCatalogueRow(selfRow);
    // An unprojected row roots at itself, as in readSessionTeam.
    rootKey = current.rootKey ?? current.key;
  }

  const page = (
    db
      .prepare(
        `SELECT ${TEAM_COLUMNS} FROM session_index
          WHERE rootKey = ? AND deletedAt IS NULL
          ORDER BY depth, sessionKey
          LIMIT ?`,
      )
      .all(...sqlParams(rootKey, limit + 1)) as Record<string, unknown>[]
  ).map(toCatalogueRow);
  let truncated = page.length > limit;
  const rows = page.slice(0, limit);

  // A root stamped before lineage existed carries `rootKey` NULL while its
  // helpers already point at it, and `rootKey = ?` does not return it. One
  // point read puts the root at the top rather than showing its helpers as
  // orphans, and the answer stays within the limit.
  if (!rows.some((row) => row.key === rootKey)) {
    const rootRow = pointRead.get(...sqlParams(rootKey)) as Record<string, unknown> | undefined;
    if (rootRow) {
      rows.unshift(toCatalogueRow(rootRow));
      if (rows.length > limit) {
        rows.pop();
        truncated = true;
      }
    }
  }

  const childKeys = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.leadKey) {
      continue;
    }
    const list = childKeys.get(row.leadKey);
    if (list) {
      list.push(row.key);
    } else {
      childKeys.set(row.leadKey, [row.key]);
    }
  }

  const cfg = loadConfig();
  const store = loadSessionEntriesForKeys(
    rows.map((row) => row.key),
    cfg,
  );
  return {
    rootKey,
    rows: rows.map((row) => buildTeamRow(row, store, cfg, childKeys.get(row.key) ?? [])),
    truncated,
  };
}
