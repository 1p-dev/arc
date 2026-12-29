/**
 * Row shapes and pure helpers for the sidebar's chat list: what a session row
 * looks like once the session index has been mapped, how rows group into days,
 * and the read/unread bookkeeping the list applies locally so a click feels
 * instant instead of waiting for a refetch.
 *
 * Nothing here touches React. The hooks next door own the fetching.
 */
import { Archive, CheckSquare, GitFork, Image as ImageIcon, Pencil, Pin, Trash2 } from "lucide-react";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import { type RowAction } from "@/components/RowActionsMenu";
import { type ChatFolderRef, type ChatFolderStats } from "@/hooks/useChatFolders";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
// Day label -- same logic as Activity page

export function dateLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.floor((today.getTime() - msgDay.getTime()) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

export type DayGroup = {
  label: string;
  sessions: TaggedSessionRow[];
  /** The open helper's parent, drawn as a row at the top of this group without being in the list (`standIn`). */
  standIn?: boolean;
};

export type DayGroupOptions = {
  /**
   * Activity a row stands for beyond its own, by lower-cased key: the newest of the rows drawn nested under it, whose
   * flat rows are gone from the list (`nested-harness.ts`). The row groups, and sits, by the later of the two, so the
   * day a nested chat was active still has its heading.
   */
  activity?: ReadonlyMap<string, number>;
  /**
   * A row drawn at the top of its day's group that the list does not hold: the root of the open helper's team, when
   * its own row is not listed. It joins the group of its own day (made if there is none), never the first group
   * whatever its day.
   */
  standIn?: TaggedSessionRow | null;
};

/** When a row last had activity for grouping: its own, or the later of that and the nested activity it stands for. */
function activityOf(row: TaggedSessionRow, activity: DayGroupOptions["activity"]): number | null {
  const own = row.updatedAt ?? null;
  const nested = activity?.get(row.key.toLowerCase());
  if (nested === undefined) return own;
  return own === null ? nested : Math.max(own, nested);
}

const labelAt = (at: number | null): string => (at ? dateLabel(at) : "Older");

export function groupByDay(sessions: TaggedSessionRow[], options: DayGroupOptions = {}): DayGroup[] {
  const { activity, standIn } = options;
  // A row credited with nested activity moves to where that activity puts it among the rows, newest first.
  const ordered = [...sessions];
  if (activity && activity.size > 0) {
    for (const row of sessions) {
      const credited = activityOf(row, activity);
      if (credited === null || credited === (row.updatedAt ?? null)) continue;
      ordered.splice(ordered.indexOf(row), 1);
      const to = ordered.findIndex((other) => (activityOf(other, activity) ?? -Infinity) <= credited);
      ordered.splice(to === -1 ? ordered.length : to, 0, row);
    }
  }
  const groups: DayGroup[] = [];
  let current: DayGroup | null = null;
  for (const s of ordered) {
    const label = labelAt(activityOf(s, activity));
    if (!current || current.label !== label) {
      current = { label, sessions: [] };
      groups.push(current);
    }
    current.sessions.push(s);
  }
  // With no rows at all the list says so under "Recent" and draws the stand-in there.
  if (standIn && groups.length > 0) {
    const at = activityOf(standIn, activity);
    const label = labelAt(at);
    const own = groups.find((group) => group.label === label);
    if (own) {
      own.standIn = true;
    } else {
      const before = groups.findIndex((group) => {
        const first = group.sessions[0];
        return first !== undefined && (activityOf(first, activity) ?? -Infinity) < (at ?? -Infinity);
      });
      groups.splice(before === -1 ? groups.length : before, 0, { label, sessions: [], standIn: true });
    }
  }
  return groups;
}
// Sidebar sessions fetch via session index

export const SIDEBAR_SESSIONS_LIMIT = 100;
/** The pinned rows read while Pinned shows only its first few. */
export const PINNED_FETCH_LIMIT = 200;
/**
 * Ceiling for the expanded-pins pager. It walks pages serially and re-runs on
 * every poll, reconnect and session-index event, and in All projects it covers
 * every project at once -- so it needs a stop, not just a page size.
 */
export const PINNED_FETCH_MAX = 1_000;
export const SIDEBAR_POLL_INTERVAL = 120_000; // refresh every 2 mins

export type SidebarSession = TaggedSessionRow & { sessionId?: string; projectId: string; isPinned: boolean; unread: boolean; unreadAgentCount: number; pinLabel: string | null;
  /** The person has written in it; told by My chats and by the pinned rows alone. */
  mine?: boolean };

export type SessionIndexListRow = {
  sessionKey: string; sessionId?: string | null; agentId: string | null; projectId: string; title: string | null;
  isPinned: boolean; pinLabel: string | null;
  unread?: boolean;
  unreadAgentCount?: number;
  kind: string | null; model: string | null; lastText: string | null;
  lastTextAt: string | null; updatedAt: string; createdAt: string;
  /** When the requesting operator last wrote in this chat (My chats mode). */
  lastOperatorAt?: string | null;
  /** The catalogue's classification; `helper` exactly when the row is below a lead. */
  chatKind?: string | null;
  /** Absent on every chat no other instance is in. */
  room?: "shared" | "team" | null;
  /** The coding harness the chat runs on (runtime `gateway/chat-harness.ts`), absent on every other chat. */
  harness?: string | null;
  /** The start of its agent's last reply (runtime `sidebar/last-reply.ts`), on the chat list's own reads. */
  lastReply?: string | null;
  /** The chat's picture and its number of agents (runtime `sidebar/chat-picture-fields.ts`, `sidebar/agent-count.ts`), on the same reads. */
  avatarKind?: "initials" | "icon" | "image";
  avatarValue?: string | null;
  agentCount?: number | null;
};
export function rowToSidebarSession(
  r: SessionIndexListRow,
  options?: { sortByOperator?: boolean },
): SidebarSession {
  const unreadAgentCount = Math.max(0, Number(r.unreadAgentCount ?? 0));
  const sortSource = options?.sortByOperator && r.lastOperatorAt
    ? r.lastOperatorAt
    : (r.lastTextAt ?? r.updatedAt);
  return {
    key: r.sessionKey,
    sessionId: r.sessionId ?? undefined,
    kind: r.kind ?? "direct",
    label: r.title ?? undefined,
    lastMessagePreview: r.lastText ?? undefined,
    updatedAt: sortSource ? new Date(sortSource).getTime() : null,
    model: r.model ?? undefined,
    agentId: r.agentId ?? undefined,
    projectId: r.projectId,
    isPinned: !!r.isPinned,
    unread: unreadAgentCount > 0 || !!r.unread,
    unreadAgentCount,
    pinLabel: r.pinLabel ?? null,
    mine: Boolean(r.lastOperatorAt),
    // Always set: a row read again keeps what its new row leaves out, so a reply or a picture that is gone would stay.
    lastReply: r.lastReply ?? null,
    avatarKind: r.avatarKind ?? "initials",
    avatarValue: r.avatarValue ?? null,
    agentCount: r.agentCount ?? null,
    ...(r.room ? { room: r.room } : {}),
    ...(r.harness ? { harness: r.harness } : {}),
  };
}

/** A chat's row in any list the sidebar has read, or undefined. It carries the chat's harness when it has one. */
export function listedChat(sessionKey: string | null): SidebarSession | undefined {
  if (!sessionKey) return undefined;
  for (const scope of SIDEBAR_SCOPE_CACHE.values()) {
    const rows = [scope.sessions, scope.pinned, ...Object.values(scope.folderPages).map((page) => page.sessions)];
    for (const list of rows) {
      const row = list.find((held) => held.key === sessionKey);
      if (row) return row;
    }
  }
  return undefined;
}

export function mergeUniqueSidebarSessions(
  ...groups: readonly (readonly SidebarSession[])[]
): SidebarSession[] {
  const seen = new Set<string>();
  return groups.flatMap((rows) => rows.filter((row) => {
    if (seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  }));
}

export function partitionOrganisedSidebarSessions(
  sessions: readonly SidebarSession[],
  pinnedKeys: ReadonlySet<string>,
  folderOf: (sessionKey: string, projectId: string) => string | null,
  organised: boolean,
  visiblePinKeys?: ReadonlySet<string>,
): { rowsByFolder: Map<string, SidebarSession[]>; recent: SidebarSession[] } {
  const shownPinKeys = visiblePinKeys ?? pinnedKeys;
  const rowsByFolder = new Map<string, SidebarSession[]>();
  const recent: SidebarSession[] = [];
  for (const session of mergeUniqueSidebarSessions(sessions)) {
    if (organised && shownPinKeys.has(session.key)) continue;
    // A pinned chat not currently shown in Pinned (past the 6-row Show cutoff,
    // or any pin while Pinned is Hidden) lands in Recent by activity rather
    // than inside a folder (Pinned wins over folder placement).
    if (organised && pinnedKeys.has(session.key)) {
      recent.push(session);
      continue;
    }
    const folderId = organised ? folderOf(session.key, session.projectId) : null;
    if (!folderId) {
      recent.push(session);
      continue;
    }
    const rows = rowsByFolder.get(folderId) ?? [];
    rows.push(session);
    rowsByFolder.set(folderId, rows);
  }
  return { rowsByFolder, recent };
}

/**
 * Keys from a drag that the Recent drop zone accepts: pins dragged out of the
 * visible Pinned section (to unpin) and unpinned chats dragged out of a folder
 * (to unfile). A hidden pin already shown in Recent is not accepted, so
 * dropping it onto Recent or itself never unpins it or alters pin order.
 */
export function recentDropCandidateKeys(
  draggedChatKeys: readonly string[],
  options: {
    visiblePinKeys: ReadonlySet<string>;
    effectivePinnedKeys: ReadonlySet<string>;
    isFoldered: (chatKey: string) => boolean;
  },
): string[] {
  return draggedChatKeys.filter((chatKey) => {
    if (options.visiblePinKeys.has(chatKey)) return true;
    if (options.effectivePinnedKeys.has(chatKey)) return false;
    return options.isFoldered(chatKey);
  });
}

export const SIDEBAR_PAGE = 40;

// Last-fetched lists per agent scope (module scope). A scope switch seeds the
// hook's state from here DURING render, so the new scope paints its own rows
// (cached, else empty) in the same commit as the switch: the old scope's rows
// never show under the new heading, and a revisited scope paints instantly
// instead of blanking for a network round trip -- the "sidebar blink" on
// agent pick. The fetch then refreshes the cache in the background.
export type SidebarChatCursor = { sortAt: string; sessionKey: string };
export type SidebarChatPagePayload = {
  sessions?: SessionIndexListRow[];
  nextCursor?: SidebarChatCursor | null;
  folderStats?: Array<ChatFolderRef & ChatFolderStats>;
  folderPages?: Array<ChatFolderRef & {
    sessions?: SessionIndexListRow[];
    nextCursor?: SidebarChatCursor | null;
  }>;
};
export type SidebarFolderPageSeed = {
  sessions: SidebarSession[];
  nextCursor: SidebarChatCursor | null;
};
export type SidebarScopeCache = {
  sessions: SidebarSession[];
  pinned: SidebarSession[];
  hasMore: boolean;
  nextCursor: SidebarChatCursor | null;
  folderStats: Record<string, ChatFolderStats>;
  folderPages: Record<string, SidebarFolderPageSeed>;
};
export const SIDEBAR_SCOPE_CACHE = new Map<string, SidebarScopeCache>();

export function sidebarScopeSeed(scopeKey: string, allScopeKey: string, unreadOnly: boolean): SidebarScopeCache | undefined {
  const cached = SIDEBAR_SCOPE_CACHE.get(scopeKey);
  if (cached || !unreadOnly) return cached;
  const all = SIDEBAR_SCOPE_CACHE.get(allScopeKey);
  if (!all) return undefined;
  return {
    sessions: all.sessions.filter((session) => session.unread),
    pinned: all.pinned,
    hasMore: all.hasMore,
    nextCursor: all.nextCursor,
    folderStats: all.folderStats,
    folderPages: all.folderPages,
  };
}

export function markSidebarRowsRead(rows: SidebarSession[], sessionKey: string, remove: boolean): SidebarSession[] {
  let changed = false;
  const next: SidebarSession[] = [];
  for (const row of rows) {
    if (row.key !== sessionKey) {
      next.push(row);
      continue;
    }
    if (!row.unread && row.unreadAgentCount === 0 && !remove) {
      next.push(row);
      continue;
    }
    changed = true;
    if (!remove) next.push({ ...row, unread: false, unreadAgentCount: 0 });
  }
  return changed ? next : rows;
}

export function markSidebarFolderSeedsRead(
  pages: Record<string, SidebarFolderPageSeed>,
  sessionKey: string,
  remove: boolean,
): Record<string, SidebarFolderPageSeed> {
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(pages).map(([folderId, page]) => {
      const sessions = markSidebarRowsRead(page.sessions, sessionKey, remove);
      if (sessions !== page.sessions) changed = true;
      return [folderId, sessions === page.sessions ? page : { ...page, sessions }];
    }),
  );
  return changed ? next : pages;
}

export function patchSidebarRowsTitle(
  rows: SidebarSession[],
  sessionKey: string,
  title: string | null,
): SidebarSession[] {
  let changed = false;
  const next = rows.map((row) => {
    if (row.key !== sessionKey || (row.label ?? null) === title) return row;
    changed = true;
    return { ...row, label: title ?? undefined };
  });
  return changed ? next : rows;
}

export function patchSidebarFolderSeedsTitle(
  pages: Record<string, SidebarFolderPageSeed>,
  sessionKey: string,
  title: string | null,
): Record<string, SidebarFolderPageSeed> {
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(pages).map(([folderId, page]) => {
      const sessions = patchSidebarRowsTitle(page.sessions, sessionKey, title);
      if (sessions !== page.sessions) changed = true;
      return [folderId, sessions === page.sessions ? page : { ...page, sessions }];
    }),
  );
  return changed ? next : pages;
}

/**
 * Patch a renamed session across every cached scope, folder seeds included.
 * Folder pages are only re-prefetched on membership changes, so without this
 * a stale seed re-surfaces the old title on the next scope switch.
 */
export function patchSidebarScopeCacheTitles(sessionKey: string, title: string | null): void {
  for (const [key, cached] of SIDEBAR_SCOPE_CACHE) {
    const sessions = patchSidebarRowsTitle(cached.sessions, sessionKey, title);
    const pinned = patchSidebarRowsTitle(cached.pinned, sessionKey, title);
    const folderPages = patchSidebarFolderSeedsTitle(cached.folderPages, sessionKey, title);
    if (
      sessions !== cached.sessions
      || pinned !== cached.pinned
      || folderPages !== cached.folderPages
    ) {
      SIDEBAR_SCOPE_CACHE.set(key, { ...cached, sessions, pinned, folderPages });
    }
  }
}

/**
 * Extract a title change from a session_index.updated event. Only title
 * actions that carry the new title qualify: an older runtime omits the field,
 * and treating that as null would wrongly clear the label.
 */
export function sidebarTitlePatchFromIndexEvent(
  event: Pick<OrchestrationEvent, "type" | "entityId" | "payload">,
): { sessionKey: string; title: string | null } | null {
  if (event.type !== "session_index.updated" || !event.entityId || event.entityId === "*") {
    return null;
  }
  const payload = event.payload;
  if (!payload || payload.action !== "title") return null;
  const title = payload.title;
  if (title === null) return { sessionKey: event.entityId, title: null };
  return typeof title === "string" ? { sessionKey: event.entityId, title } : null;
}

/**
 * Extract a project move from a session_index.updated event. Only project
 * actions that carry the destination project qualify.
 */
export function sidebarProjectPatchFromIndexEvent(
  event: Pick<OrchestrationEvent, "type" | "entityId" | "payload">,
): { sessionKey: string; projectId: string } | null {
  if (event.type !== "session_index.updated" || !event.entityId || event.entityId === "*") {
    return null;
  }
  const payload = event.payload;
  if (!payload || payload.action !== "project") return null;
  const projectId = typeof payload.projectId === "string" ? payload.projectId.trim() : "";
  return projectId ? { sessionKey: event.entityId, projectId } : null;
}

export function patchSidebarRowsProject(
  rows: SidebarSession[],
  sessionKey: string,
  projectId: string,
): SidebarSession[] {
  let changed = false;
  const next = rows.map((row) => {
    if (row.key !== sessionKey || row.projectId === projectId) return row;
    changed = true;
    return { ...row, projectId };
  });
  return changed ? next : rows;
}

/**
 * Drop a moved chat from any cached folder page whose row still carries an old
 * project: folders are per project, so a chat moved elsewhere no longer belongs
 * in its old project's folder page.
 */
export function removeMovedChatFromFolderSeeds(
  pages: Record<string, SidebarFolderPageSeed>,
  sessionKey: string,
  projectId: string,
): Record<string, SidebarFolderPageSeed> {
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(pages).map(([folderId, page]) => {
      const sessions = page.sessions.filter(
        (row) => !(row.key === sessionKey && row.projectId !== projectId),
      );
      if (sessions.length !== page.sessions.length) changed = true;
      return [folderId, sessions.length === page.sessions.length ? page : { ...page, sessions }];
    }),
  );
  return changed ? next : pages;
}

/**
 * What a read-state event from any client says to clear. `session_index.read`
 * names one chat; `session_index.read_scope` (Mark all read) names a project,
 * an agent and the chat kinds it covered, each optional.
 */
export type SidebarReadPatch =
  | { sessionKey: string }
  | { scope: { projectId?: string; agentId?: string; kinds?: string[] } };

export function sidebarReadPatchFromIndexEvent(
  event: Pick<OrchestrationEvent, "type" | "entityId" | "payload">,
): SidebarReadPatch | null {
  if (event.type === "session_index.read") {
    return event.entityId && event.entityId !== "*" ? { sessionKey: event.entityId } : null;
  }
  if (event.type === "session_index.read_scope") {
    const raw = (event.payload as { scope?: Record<string, unknown> } | undefined)?.scope ?? {};
    return {
      scope: {
        projectId: typeof raw.projectId === "string" ? raw.projectId : undefined,
        agentId: typeof raw.agentId === "string" ? raw.agentId : undefined,
        kinds: Array.isArray(raw.kinds) ? raw.kinds.filter((kind): kind is string => typeof kind === "string") : undefined,
      },
    };
  }
  return null;
}

/** Clear the unread mark on every row a Mark all read scope covered. A row stays in place: the loaded pages are never refetched, and a row that is read is simply no longer marked. */
export function markSidebarRowsReadInScope(
  rows: SidebarSession[],
  scope: { projectId?: string; agentId?: string; kinds?: string[] },
): SidebarSession[] {
  let changed = false;
  const next = rows.map((row) => {
    if (!row.unread && row.unreadAgentCount === 0) return row;
    if (scope.projectId && row.projectId !== scope.projectId) return row;
    if (scope.agentId && row.agentId !== scope.agentId) return row;
    if (scope.kinds && scope.kinds.length > 0 && !scope.kinds.includes(row.kind)) return row;
    changed = true;
    return { ...row, unread: false, unreadAgentCount: 0 };
  });
  return changed ? next : rows;
}

export function markSidebarFolderSeedsReadInScope(
  pages: Record<string, SidebarFolderPageSeed>,
  scope: { projectId?: string; agentId?: string; kinds?: string[] },
): Record<string, SidebarFolderPageSeed> {
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(pages).map(([folderId, page]) => {
      const sessions = markSidebarRowsReadInScope(page.sessions, scope);
      if (sessions !== page.sessions) changed = true;
      return [folderId, sessions === page.sessions ? page : { ...page, sessions }];
    }),
  );
  return changed ? next : pages;
}

export function removeSidebarFolderSeedRows(
  pages: Record<string, SidebarFolderPageSeed>,
  removed: ReadonlySet<string>,
): Record<string, SidebarFolderPageSeed> {
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(pages).map(([folderId, page]) => {
      const sessions = page.sessions.filter((row) => !removed.has(row.key));
      if (sessions.length !== page.sessions.length) changed = true;
      return [folderId, sessions.length === page.sessions.length ? page : { ...page, sessions }];
    }),
  );
  return changed ? next : pages;
}
export function displayTitle(raw: string): string {
  return raw === "..." || raw === "\u2026" ? "Unknown chat" : raw;
}

export type SessionMenuAction = "select" | "pin" | "unpin" | "rename" | "picture" | "fork" | "hide" | "delete";

// One action list drives both the hover ⋮ dropdown and the row's right-click
// menu. Project and folder move actions slot in above Delete. A coding-harness
// chat has no Fork: the harness keeps its own context, so a copy of Arc's
// transcript would start a harness session with none of the history (the
// runtime refuses it too, `harness-chat-mutation-refusal.ts`).
export function sessionRowActions(
  sessionKey: string,
  isPinned: boolean,
  onAction: (a: SessionMenuAction) => void,
  moveActions: RowAction[] = [],
  options: { includePin?: boolean; includePicture?: boolean } = {},
): RowAction[] {
  return [
    { key: "select", label: "Select", icon: CheckSquare, onSelect: () => onAction("select") },
    ...(options.includePin === false
      ? []
      : [{ key: "pin", label: isPinned ? "Unpin" : "Pin", icon: Pin, separatorBefore: true, onSelect: () => onAction(isPinned ? "unpin" : "pin") }]),
    { key: "rename", label: "Rename", icon: Pencil, onSelect: () => onAction("rename") },
    ...(options.includePicture === false
      ? []
      : [{ key: "picture", label: "Change picture", icon: ImageIcon, onSelect: () => onAction("picture") }]),
    ...(isAcpHarnessSession(sessionKey)
      ? []
      : [{ key: "fork", label: "Fork", icon: GitFork, onSelect: () => onAction("fork") }]),
    { key: "hide", label: "Hide", icon: Archive, onSelect: () => onAction("hide") },
    ...moveActions,
    { key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: true, onSelect: () => onAction("delete") },
  ];
}
