/**
 * Browser-local read state for Inbox items that have no server-side read state yet: command approvals, take-on cards,
 * share join requests, held-queue alerts, and waiting Vault requests whose server row carries `noticeUnread = NULL`.
 * Server `unread: true` always takes precedence over this set (so "Mark unread" and server-tracked entries stay
 * authoritative). Persisted in `localStorage` for this browser; capped FIFO so storage never grows unbounded.
 */
export const INBOX_LOCAL_READ_KEY = "player-one:inbox-read-items";
const MAX_LOCAL_READ = 200;

export function approvalLocalReadKey(id: string, createdAtMs: number): string {
  return `approval:${id}:${createdAtMs}`;
}

export function shareLocalReadKey(requestId: string, createdAt: number | null | undefined): string {
  return `share:${requestId}:${createdAt ?? ""}`;
}

export function heldLocalReadKey(sessionKey: string, updatedAt: number): string {
  return `held:${sessionKey}:${updatedAt}`;
}

function persistLocalReadIds(ids: ReadonlySet<string>): void {
  try {
    globalThis.localStorage?.setItem(INBOX_LOCAL_READ_KEY, JSON.stringify([...ids]));
  } catch {
    /* private mode: still kept in memory for this session */
  }
}

export function readLocalReadIds(): ReadonlySet<string> {
  try {
    const raw = globalThis.localStorage?.getItem(INBOX_LOCAL_READ_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0).slice(-MAX_LOCAL_READ));
  } catch {
    return new Set();
  }
}

export function addLocalReadId(current: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!id || current.has(id)) return current;
  const next = new Set(current);
  next.add(id);
  while (next.size > MAX_LOCAL_READ) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  persistLocalReadIds(next);
  return next;
}

export function removeLocalReadId(current: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!id || !current.has(id)) return current;
  const next = new Set(current);
  next.delete(id);
  persistLocalReadIds(next);
  return next;
}
