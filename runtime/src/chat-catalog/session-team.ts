import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  buildSessionGroupMember,
  loadSessionEntriesForKeys,
  type SessionGroupMember,
} from "../gateway/session-utils.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { MAX_LINEAGE_DEPTH } from "../sessions/session-lineage.js";
import { ACTIVE_SESSION_INDEX_WHERE } from "./live-row.js";
import { arcMainOnChain, readArcMain } from "./session-team-arc-main.js";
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
  /**
   * The start of the chat's first message, from the catalogue (cut to
   * FIRST_TEXT_CHARS in the read): what names a chat with no title.
   */
  firstText: string | null;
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

/** How much of the first message a team row carries: enough for its first line, never the whole message. */
const FIRST_TEXT_CHARS = 400;

const TEAM_COLUMNS = `sessionKey, agentId, depth, leadKey, rootKey, title, lastTextAt, messageCount, substr(firstText, 1, ${FIRST_TEXT_CHARS}) AS firstText`;

/**
 * The rows a team lists below a chat: live ones. A chat in the Trash has left
 * its lead's team, though its lineage columns still name the lead (roll 53: a
 * harness trashed on its own was still listed under its arc). Restored, it is
 * back. The chat asked about and the chain above it are read as they are.
 */
const LIVE_HELPER = ACTIVE_SESSION_INDEX_WHERE;

type CatalogueRow = {
  key: string;
  depth: number;
  leadKey: string | null;
  rootKey: string | null;
  /** The chat's title from the catalogue, the sidebar's name for it. */
  title: string | null;
  lastActiveAt: string | null;
  messageCount: number;
  firstText: string | null;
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
    firstText: cell(row.firstText),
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
    firstText: row.firstText,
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
          WHERE rootKey = ? AND leadKey = ? AND ${LIVE_HELPER}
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
            WHERE rootKey = ? AND leadKey = ? AND ${LIVE_HELPER}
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
        WHERE rootKey = ? AND leadKey = ? AND ${LIVE_HELPER}`,
    )
    .get(...sqlParams(rootKey, current.key)) as { total?: number } | undefined;
  const totalHelpers = Math.max(0, Number(totals?.total ?? 0));

  const teamDepth = db
    .prepare(`SELECT MAX(depth) AS depthMax FROM session_index WHERE rootKey = ? AND ${LIVE_HELPER}`)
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

  // Whether the chat at the top is an arc's main chat (`session-team-arc-main.ts`):
  // judged in full when the asked-for chat is the top, and proven from the
  // chain alone when it is below one.
  const leads = leadRows.map(build);
  const member = build(current);
  const top = leads[0];
  if (top) {
    // A chat with one above it is not the main chat, which clears a flag held from when it was.
    member.arcMain = false;
    if (arcMainOnChain(top, leads[1] ?? member)) {
      top.arcMain = true;
    }
  } else {
    member.arcMain = readArcMain(member, rootKey, cfg, {
      total: totalHelpers,
      keys: activeRows.map((row) => row.key),
      entries: store,
    });
  }

  return {
    rootKey,
    depthMax: Math.max(current.depth, Number(teamDepth?.depthMax ?? 0)),
    leads,
    current: member,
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
  /** Every live row under the root (none in the Trash), depth first then key. */
  rows: SessionTeamRow[];
  /** True when the limit stopped the read before the team ran out. */
  truncated: boolean;
};

/** Whether the catalogue holds a chat with this key: one point read, with no tree built. */
export function chatIsCatalogued(sessionKey: string): boolean {
  const key = sessionKey.trim();
  return key !== "" && readCatalogueRow(key) !== undefined;
}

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
  const limit = clampTreeLimit(params.limit);

  let rootKey = params.rootKey?.trim() ?? "";
  if (!rootKey) {
    const sessionKey = params.sessionKey?.trim() ?? "";
    const current = sessionKey ? readCatalogueRow(sessionKey) : undefined;
    if (!current) {
      return { rootKey: sessionKey, rows: [], truncated: false };
    }
    // An unprojected row roots at itself, as in readSessionTeam.
    rootKey = current.rootKey ?? current.key;
  }

  const page = readTeamRange(rootKey, limit);
  let truncated = page.truncated;
  const rows = page.rows;

  // A root stamped before lineage existed carries `rootKey` NULL while its
  // helpers already point at it, and `rootKey = ?` does not return it. One
  // point read puts the root at the top rather than showing its helpers as
  // orphans, and the answer stays within the limit.
  if (!rows.some((row) => row.key === rootKey)) {
    const rootRow = readCatalogueRow(rootKey);
    if (rootRow) {
      rows.unshift(rootRow);
      if (rows.length > limit) {
        rows.pop();
        truncated = true;
      }
    }
  }

  const built = buildTeamRows(rows);
  // The top of the tree is judged in full, from the catalogue and not from the
  // rows, which the limit may have cut.
  const top = built.find((row) => row.key === rootKey && !row.parentKey);
  if (top) {
    top.arcMain = readArcMain(top, rootKey);
  }
  return { rootKey, rows: built, truncated };
}

function clampTreeLimit(limit: number | undefined): number {
  return Math.max(1, Math.min(Math.floor(limit ?? DEFAULT_TEAM_TREE_LIMIT), MAX_TEAM_TREE_LIMIT));
}

function readCatalogueRow(sessionKey: string): CatalogueRow | undefined {
  const row = getDb()
    .prepare(`SELECT ${TEAM_COLUMNS} FROM session_index WHERE sessionKey = ? AND deletedAt IS NULL`)
    .get(...sqlParams(sessionKey)) as Record<string, unknown> | undefined;
  return row ? toCatalogueRow(row) : undefined;
}

/**
 * One page of a team's catalogue rows, depth first then key: ONE range read on
 * idx_session_index_root_depth_recency; truncation is read one row past the
 * limit, not counted.
 */
function readTeamRange(rootKey: string, limit: number): { rows: CatalogueRow[]; truncated: boolean } {
  const page = (
    getDb()
      .prepare(
        `SELECT ${TEAM_COLUMNS} FROM session_index
          WHERE rootKey = ? AND ${LIVE_HELPER}
          ORDER BY depth, sessionKey
          LIMIT ?`,
      )
      .all(...sqlParams(rootKey, limit + 1)) as Record<string, unknown>[]
  ).map(toCatalogueRow);
  return { rows: page.slice(0, limit), truncated: page.length > limit };
}

/** Lead keys per query, under SQLite's bound-parameter ceiling. */
const BRANCH_LEADS_PER_READ = 500;

/**
 * The rows one level down from these leads, inside their team: the team's
 * prefix of idx_session_index_root_depth_recency, filtered by lead. At most
 * `budget` rows, so a branch read never holds more than it can answer with.
 */
function readRowsUnder(rootKey: string, leads: readonly string[], budget: number): CatalogueRow[] {
  const rows: CatalogueRow[] = [];
  for (let start = 0; start < leads.length && rows.length < budget; start += BRANCH_LEADS_PER_READ) {
    const chunk = leads.slice(start, start + BRANCH_LEADS_PER_READ);
    rows.push(...readRowsUnderAfter(rootKey, chunk, null, budget - rows.length));
  }
  return rows;
}

/**
 * One page of the rows under these leads (at most BRANCH_LEADS_PER_READ of
 * them), by key, after the last key of the page before: the cursor a branch
 * stop pages through a level with.
 */
function readRowsUnderAfter(
  rootKey: string,
  leads: readonly string[],
  afterKey: string | null,
  limit: number,
): CatalogueRow[] {
  return (
    getDb()
      .prepare(rowsUnderSql(leads.length, afterKey !== null))
      .all(...sqlParams(rootKey, ...leads, ...(afterKey === null ? [] : [afterKey]), limit)) as Record<
      string,
      unknown
    >[]
  ).map(toCatalogueRow);
}

/** The level read's statement: rootKey, then the leads, then the cursor key when there is one, then the limit. */
function rowsUnderSql(leadCount: number, afterKey: boolean): string {
  return `SELECT ${TEAM_COLUMNS} FROM session_index
    WHERE rootKey = ? AND deletedAt IS NULL AND leadKey IN (${Array.from({ length: leadCount }, () => "?").join(", ")})
      ${afterKey ? "AND sessionKey > ?" : ""}
    ORDER BY sessionKey
    LIMIT ?`;
}

export const __testing = { rowsUnderSql };

/** Rows per page of a whole-branch read. */
export const BRANCH_PAGE_ROWS = 500;

/**
 * EVERY chat below one chat, a page at a time, nearest level first, each
 * after the chat it hangs from: for a branch stop, which must reach every
 * session below however many finished ones come first. A capped read could
 * never reach a live helper two levels down behind a thousand finished ones
 * (adversarial review of lane A, re-check probe F). Each page is one keyset
 * read by lead and key; the walk holds the keys of one level at a time.
 */
export function* readSessionTeamBranchPages(params: {
  sessionKey: string;
  /** Levels below the chat; 1 is its own helpers. */
  maxDepth?: number;
  pageRows?: number;
}): Generator<SessionTeamRow[], void, void> {
  const sessionKey = params.sessionKey.trim();
  const self = sessionKey ? readCatalogueRow(sessionKey) : undefined;
  if (!self) {
    return;
  }
  const rootKey = self.rootKey ?? self.key;
  const levels = Math.max(1, Math.min(Math.floor(params.maxDepth ?? 1), MAX_LINEAGE_DEPTH));
  const pageRows = Math.max(1, Math.floor(params.pageRows ?? BRANCH_PAGE_ROWS));
  const placed = new Set<string>([self.key]);
  let level = [self.key];
  for (let hop = 0; hop < levels && level.length > 0; hop += 1) {
    const next: string[] = [];
    for (let start = 0; start < level.length; start += BRANCH_LEADS_PER_READ) {
      const leads = level.slice(start, start + BRANCH_LEADS_PER_READ);
      let afterKey: string | null = null;
      for (;;) {
        const page = readRowsUnderAfter(rootKey, leads, afterKey, pageRows);
        const fresh = page.filter((row) => !placed.has(row.key));
        for (const row of fresh) {
          placed.add(row.key);
          next.push(row.key);
        }
        if (fresh.length > 0) {
          yield buildTeamRows(fresh);
        }
        const last = page.at(-1);
        if (page.length < pageRows || !last) {
          break;
        }
        afterKey = last.key;
      }
    }
    level = next;
  }
}

/**
 * Rows through the shared builder, each with the child links the rows
 * themselves hold, and one bounded entry read for exactly these keys.
 */
function buildTeamRows(rows: CatalogueRow[]): SessionTeamRow[] {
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
  return rows.map((row) => buildTeamRow(row, store, cfg, childKeys.get(row.key) ?? []));
}

export type SessionTeamBranch = {
  /** The chat the branch hangs from. */
  sessionKey: string;
  rootKey: string;
  /** The chat's own depth in its team. */
  depth: number;
  /**
   * Every chat below it within the levels asked for, nearest level first, each
   * after the chat it hangs from. The chat itself is not a row.
   */
  rows: SessionTeamRow[];
  /** True when the branch holds more than the limit: the rows are its nearest part. */
  truncated: boolean;
};

/**
 * The chats below one chat, for the arc tree tool and anything that scopes to
 * a branch (`sessions/session-subtree.ts` is the reader everything else uses).
 *
 * Level by level by lead, inside the chat's team, so what it reads is this
 * branch and nothing beside it: a read of the team's levels as a whole ran out
 * on a sibling's thousand helpers before it reached this chat's own
 * (adversarial review of lane A, finding 2). At most `maxDepth` reads, each
 * bounded by what is left of the limit; a cycle in the rows cannot repeat one.
 */
export function readSessionTeamBranch(params: {
  sessionKey: string;
  /** Levels below the chat; 1 is its own helpers. */
  maxDepth?: number;
  limit?: number;
}): SessionTeamBranch {
  const sessionKey = params.sessionKey.trim();
  const self = sessionKey ? readCatalogueRow(sessionKey) : undefined;
  if (!self) {
    // A chat the catalogue has never indexed has spawned nothing it holds.
    return { sessionKey, rootKey: sessionKey, depth: 0, rows: [], truncated: false };
  }
  const rootKey = self.rootKey ?? self.key;
  const levels = Math.max(1, Math.min(Math.floor(params.maxDepth ?? 1), MAX_LINEAGE_DEPTH));
  const limit = clampTreeLimit(params.limit);

  const branch: CatalogueRow[] = [];
  const placed = new Set<string>([self.key]);
  let level = [self.key];
  for (let hop = 0; hop < levels && level.length > 0 && branch.length <= limit; hop += 1) {
    const next: string[] = [];
    // Grouped under their leads in the order the leads came, then by key, so
    // a level reads the way the one above it does. One row past the limit is
    // how a cut is seen.
    const leadOrder = new Map(level.map((key, index) => [key, index]));
    const rows = readRowsUnder(rootKey, level, limit + 1 - branch.length).toSorted(
      (left, right) =>
        (leadOrder.get(left.leadKey ?? "") ?? 0) - (leadOrder.get(right.leadKey ?? "") ?? 0) ||
        (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
    );
    for (const row of rows) {
      if (!placed.has(row.key)) {
        placed.add(row.key);
        branch.push(row);
        next.push(row.key);
      }
    }
    level = next;
  }

  return {
    sessionKey: self.key,
    rootKey,
    depth: self.depth,
    rows: buildTeamRows(branch.slice(0, limit)),
    truncated: branch.length > limit,
  };
}

/**
 * The chats above one chat, root first: its lead chain through the shared
 * builder, the same rows `readSessionTeam` returns as `leads`.
 */
export function readSessionTeamLeads(params: { sessionKey: string }): SessionTeamRow[] {
  const sessionKey = params.sessionKey.trim();
  const self = sessionKey ? readCatalogueRow(sessionKey) : undefined;
  if (!self) {
    return [];
  }
  return buildTeamRows(readLeadChainRows(self.leadKey, self.depth)).map((row) => ({ ...row, childKeys: [] }));
}
