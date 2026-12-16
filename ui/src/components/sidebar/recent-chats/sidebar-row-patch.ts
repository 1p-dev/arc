/**
 * Put a re-read chat row back into the lists the sidebar holds, where the
 * server's next list read would put it, without that read.
 *
 * Recent and the folder pages are ordered as `sidebar.chats.list` orders them
 * (latest message first, then key); `rowToSidebarSession` already maps that
 * time to `updatedAt`. Pinned is ordered by the row's last update, which a
 * message moves to now, so a patched pinned row goes to the top.
 */
import type { SidebarFolderPageSeed, SidebarSession } from "./session-rows";

/** Fields of the held row that the single-row read does not decide: the
 *  project as the sidebar resolves it, and the room. */
function merge(held: SidebarSession, fresh: SidebarSession): SidebarSession {
  return {
    ...held,
    ...fresh,
    projectId: held.projectId,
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

/** Pinned: patch the row and move it to the top. */
export function raisePinnedRow(rows: SidebarSession[], fresh: SidebarSession): SidebarSession[] {
  const index = rows.findIndex((row) => row.key === fresh.key);
  if (index < 0) return rows;
  const patched = merge(rows[index], fresh);
  return [patched, ...rows.slice(0, index), ...rows.slice(index + 1)];
}

/** Every folder page holding the row. Reports whether any did, since a
 *  foldered chat's unread change also moves its folder's count. */
export function placeSidebarFolderRow(
  pages: Record<string, SidebarFolderPageSeed>,
  fresh: SidebarSession,
): { pages: Record<string, SidebarFolderPageSeed>; held: boolean } {
  let held = false;
  const next: Record<string, SidebarFolderPageSeed> = {};
  for (const [folderKey, page] of Object.entries(pages)) {
    const sessions = placeSidebarRow(page.sessions, fresh);
    if (sessions !== page.sessions) held = true;
    next[folderKey] = sessions === page.sessions ? page : { ...page, sessions };
  }
  return { pages: held ? next : pages, held };
}
