/**
 * Put a re-read chat row back into the lists the sidebar holds, where the
 * server's next list read would put it, without that read.
 *
 * Recent and the folder pages are ordered as `sidebar.chats.list` orders them
 * (latest message first, then key); `rowToSidebarSession` already maps that
 * time to `updatedAt`. Pinned is ordered by the row's last update, which a
 * message moves to now, so a row patched for one goes to the top.
 */
import type { SidebarChatCursor, SidebarSession } from "./session-rows";

/** Field of the held row that a single-row read may omit: the room. */
function merge(held: SidebarSession, fresh: SidebarSession): SidebarSession {
  return {
    ...held,
    ...fresh,
    projectId: fresh.projectId || held.projectId,
    ...(held.room ? { room: held.room } : {}),
  };
}

function bySortTime(a: SidebarSession, b: SidebarSession): number {
  const at = a.updatedAt ?? 0;
  const bt = b.updatedAt ?? 0;
  if (at !== bt) return bt - at;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Recent or a folder page: patch the row and move it to its sorted place.
 *  `drop` removes it instead (an unread-only view and a row now read).
 *  `insertIfMissing` inserts a newly-active pinned row not yet in Recent. */
export function placeSidebarRow(
  rows: SidebarSession[],
  fresh: SidebarSession,
  drop = false,
  insertIfMissing = false,
): SidebarSession[] {
  const index = rows.findIndex((row) => row.key === fresh.key);
  if (index < 0) {
    if (!insertIfMissing || drop) return rows;
    let at = rows.findIndex((row) => bySortTime(fresh, row) <= 0);
    if (at < 0) at = rows.length;
    return [...rows.slice(0, at), fresh, ...rows.slice(at)];
  }
  const rest = rows.slice(0, index).concat(rows.slice(index + 1));
  if (drop) return rest;
  const patched = merge(rows[index], fresh);
  let at = rest.findIndex((row) => bySortTime(patched, row) <= 0);
  if (at < 0) at = rest.length;
  return [...rest.slice(0, at), patched, ...rest.slice(at)];
}

/**
 * The held rows that go on where a first page read again ends (`headCursor`, null when nothing follows it). By their
 * place in the order and not by their number: a new chat at the top pushes the page's last row down, and it stays listed.
 */
export function rowsBelowHead(
  head: SidebarSession[],
  headCursor: SidebarChatCursor | null,
  held: SidebarSession[],
): SidebarSession[] {
  if (!headCursor) return [];
  const listed = new Set(head.map((row) => row.key));
  const end = Date.parse(headCursor.sortAt);
  return held.filter((row) => {
    const at = row.updatedAt ?? 0;
    return !listed.has(row.key) && (at < end || (at === end && row.key > headCursor.sessionKey));
  });
}

/** Pinned: patch the row and move it to the top. */
export function raisePinnedRow(rows: SidebarSession[], fresh: SidebarSession): SidebarSession[] {
  const index = rows.findIndex((row) => row.key === fresh.key);
  if (index < 0) return rows;
  const patched = merge(rows[index], fresh);
  return [patched, ...rows.slice(0, index), ...rows.slice(index + 1)];
}

/** Pinned: patch the row where it stands, for a change that is no message. */
export function refreshPinnedRow(rows: SidebarSession[], fresh: SidebarSession): SidebarSession[] {
  return rows.some((row) => row.key === fresh.key) ? rows.map((row) => (row.key === fresh.key ? merge(row, fresh) : row)) : rows;
}

/** Every folder page holding the row, and those in `insertInto`, whose folder
 *  holds it further down, once it sorts above the page's end. A chat whose
 *  project changed no longer belongs in its old project's folder and is
 *  dropped from it. Reports whether any page changed. */
export function placeSidebarFolderRow<Page extends { sessions: SidebarSession[] }>(
  pages: Record<string, Page>,
  fresh: SidebarSession,
  insertInto: readonly string[] = [],
): { pages: Record<string, Page>; held: boolean } {
  let held = false;
  const next: Record<string, Page> = {};
  for (const [folderKey, page] of Object.entries(pages)) {
    const existing = page.sessions.find((row) => row.key === fresh.key);
    const leftProject = existing !== undefined && Boolean(fresh.projectId) && existing.projectId !== fresh.projectId;
    const last = page.sessions.at(-1);
    const movesUp = !leftProject && insertInto.includes(folderKey) && last !== undefined && bySortTime(fresh, last) < 0;
    const sessions = placeSidebarRow(page.sessions, fresh, leftProject, movesUp);
    if (sessions !== page.sessions) held = true;
    next[folderKey] = sessions === page.sessions ? page : { ...page, sessions };
  }
  return { pages: held ? next : pages, held };
}
