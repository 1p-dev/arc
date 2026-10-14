import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  invalidateUiPrefsCache,
  loadUiPrefs,
  patchCachedUiPrefs,
} from "@/gateway/uiPrefsCache";

// Chat folders: group sidebar chats into named, nestable folders.
//
// State lives on the runtime under a project-specific ui.prefs key so folders
// follow the user across browsers and the native wrappers; localStorage is a
// first-paint cache and offline fallback, and the server copy wins once it
// answers. A chat belongs to at most one folder at any depth, independent of pin
// state.

export interface ChatFolder {
  id: string;
  name: string;
  collapsed?: boolean;
  /**
   * Parent folder id for nesting. null/undefined = top level. A parentId that
   * points at a missing folder is rendered as top level, never dropped.
   */
  parentId?: string | null;
}

export interface ChatFolderRef {
  projectId: string;
  folderId: string;
}

export interface ProjectChatFolder extends ChatFolder, ChatFolderRef {}

export interface ProjectChatFolderState {
  projectId: string;
  state: ChatFoldersState;
}

/** Collision-safe identity used by every UI map and React key in All projects. */
export function chatFolderKey(ref: ChatFolderRef): string {
  return JSON.stringify([ref.projectId, ref.folderId]);
}

const COMPOSITE_KEY_PREFIX = "[".charCodeAt(0);

export function chatFolderRef(key: string): ChatFolderRef | null {
  // Single-project folder ids are raw hex, never composite keys, so handing
  // them to JSON.parse means constructing and catching a SyntaxError on the
  // default path. `FolderTree` compares owners across every folder pair, which
  // calls this O(folders^2) times per render -- roughly 3,200 throwing parses
  // (~18ms, a dropped frame) for a 40-folder tree. A composite key is always a
  // JSON array, so one charCode check settles it before any of that.
  if (key.charCodeAt(0) !== COMPOSITE_KEY_PREFIX) return null;
  try {
    const value = JSON.parse(key) as unknown;
    if (
      !Array.isArray(value)
      || value.length !== 2
      || typeof value[0] !== "string"
      || typeof value[1] !== "string"
    ) return null;
    return { projectId: value[0], folderId: value[1] };
  } catch {
    return null;
  }
}

export interface ChatFoldersState {
  folders: ChatFolder[];
  /** sessionKey -> folderId */
  assign: Record<string, string>;
  /** Project-scoped display order for pinned chats. */
  pinnedOrder: string[];
  /** Project-scoped pinned section density. */
  pinnedMode: PinnedDisplayMode;
  /** Whether the folder tree body is hidden below its persistent header. */
  foldersHidden: boolean;
}

export interface ChatFolderStats {
  chatCount: number;
  unreadCount: number;
}

export const MAX_FOLDER_NAME_LENGTH = 40;
export type PinnedDisplayMode = "minimized" | "default" | "expanded";

export function nextPinnedDisplayMode(
  mode: PinnedDisplayMode,
  canExpand = true,
): PinnedDisplayMode {
  if (mode === "default") return canExpand ? "expanded" : "minimized";
  if (mode === "expanded") return "minimized";
  return "default";
}

const EMPTY: ChatFoldersState = {
  folders: [],
  assign: {},
  pinnedOrder: [],
  pinnedMode: "default",
  foldersHidden: false,
};
const PREFS_KEY = "chatFolders";
const ALL_PROJECTS_VIEW_PREFS_KEY = "chatFoldersView:allProjects";
const CHANGE_EVENT = "player-one:chat-folders-changed";
const UI_PREFS_SOURCE_ID = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
})();

export type SidebarOrderPosition = "before" | "after";

function folderNameKey(name: string): string {
  return name.toLowerCase();
}

function cleanFolderName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, MAX_FOLDER_NAME_LENGTH).trim();
}

/** Return a project-wide unique folder name, preserving the requested casing. */
export function uniqueFolderName(
  folders: ChatFolder[],
  requestedName: string,
  excludeId?: string,
): string | null {
  const clean = cleanFolderName(requestedName);
  if (!clean) return null;

  const taken = new Set(
    folders
      .filter((folder) => folder.id !== excludeId)
      .map((folder) => folderNameKey(folder.name)),
  );
  if (!taken.has(folderNameKey(clean))) return clean;

  const numbered = clean.match(/^(.*)\s+(\d+)$/);
  const numberedSuffix = numbered ? Number.parseInt(numbered[2], 10) : 0;
  const base = numbered && numberedSuffix >= 2 ? numbered[1].trimEnd() : clean;
  let suffix = numberedSuffix >= 2 ? numberedSuffix + 1 : 2;
  while (true) {
    const suffixText = ` ${suffix}`;
    const candidate = `${base.slice(0, MAX_FOLDER_NAME_LENGTH - suffixText.length).trimEnd()}${suffixText}`;
    if (!taken.has(folderNameKey(candidate))) return candidate;
    suffix += 1;
  }
}

/** Group folders by valid parent, promoting orphans to the top level. */
export function groupFoldersByParent(folders: ChatFolder[]): Map<string | null, ChatFolder[]> {
  const folderIds = new Set(folders.map((folder) => folder.id));
  const grouped = new Map<string | null, ChatFolder[]>();
  for (const folder of folders) {
    const parentId = folder.parentId && folderIds.has(folder.parentId) ? folder.parentId : null;
    const siblings = grouped.get(parentId) ?? [];
    siblings.push(folder);
    grouped.set(parentId, siblings);
  }
  return grouped;
}

export interface OrderedChatFolder {
  folder: ChatFolder;
  depth: number;
}

/** Pre-order folder rows for pickers and move targets. */
export function orderedFolderRows(folders: ChatFolder[]): OrderedChatFolder[] {
  const grouped = groupFoldersByParent(folders);
  const ordered: OrderedChatFolder[] = [];
  const walk = (parentId: string | null, depth: number, seen: Set<string>) => {
    for (const folder of grouped.get(parentId) ?? []) {
      if (seen.has(folder.id)) continue;
      const nextSeen = new Set(seen).add(folder.id);
      ordered.push({ folder, depth });
      walk(folder.id, depth + 1, nextSeen);
    }
  };
  walk(null, 0, new Set());
  return ordered;
}

/**
 * Folder ids whose chat rows are visible, in the same order as FolderTree.
 * Children render before the parent's own chats. Collapsed subtrees contribute
 * no rows, so range selection cannot include chats the operator cannot see.
 */
export function visibleFolderIds(folders: ChatFolder[]): string[] {
  const grouped = groupFoldersByParent(folders);
  const visible: string[] = [];
  const walk = (parentId: string | null, seen: Set<string>) => {
    for (const folder of grouped.get(parentId) ?? []) {
      if (seen.has(folder.id) || folder.collapsed) continue;
      const nextSeen = new Set(seen).add(folder.id);
      walk(folder.id, nextSeen);
      visible.push(folder.id);
    }
  };
  walk(null, new Set());
  return visible;
}

/** A folder id plus all descendants. Cycle-safe. */
export function subtreeIds(folders: ChatFolder[], rootId: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const f of folders) {
    const p = f.parentId ?? null;
    if (p) (childrenOf.get(p) ?? childrenOf.set(p, []).get(p)!).push(f.id);
  }
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue; // guard against a malformed cycle
    out.add(id);
    for (const c of childrenOf.get(id) ?? []) stack.push(c);
  }
  return out;
}

/**
 * Move one folder immediately before or after another visible folder. The
 * target's parent becomes the moved folder's parent, while the moved folder's
 * descendants keep their existing relationships.
 */
export function reorderFolders(
  folders: ChatFolder[],
  folderId: string,
  targetId: string,
  position: SidebarOrderPosition,
): ChatFolder[] {
  if (folderId === targetId) return folders;
  const folder = folders.find((candidate) => candidate.id === folderId);
  const target = folders.find((candidate) => candidate.id === targetId);
  if (!folder || !target) return folders;

  const validIds = new Set(folders.map((candidate) => candidate.id));
  const targetParentId = target.parentId && validIds.has(target.parentId)
    ? target.parentId
    : null;
  if (targetParentId && subtreeIds(folders, folderId).has(targetParentId)) return folders;

  const next = folders.filter((candidate) => candidate.id !== folderId);
  const targetIndex = next.findIndex((candidate) => candidate.id === targetId);
  if (targetIndex < 0) return folders;
  next.splice(
    targetIndex + (position === "after" ? 1 : 0),
    0,
    { ...folder, parentId: targetParentId },
  );
  if (next.every((candidate, index) => (
    candidate.id === folders[index]?.id
    && (candidate.parentId ?? null) === (folders[index]?.parentId ?? null)
  ))) return folders;
  return next;
}

/**
 * Apply a stored pin order. Rows the order does not know come FIRST, in the
 * server's order: they are pins made under another scope (a project and All
 * projects keep separate orders), and a new pin lands at the top wherever it
 * is made. Ranked after the ordered pins they fell below the "Show" cut and
 * All projects looked as if it had lost them (#761).
 */
export function orderRowsByKeys<Row extends { key: string }>(
  rows: readonly Row[],
  order: readonly string[],
): Row[] {
  if (order.length === 0) return [...rows];
  const ranks = new Map(order.map((key, index) => [key, index]));
  return rows
    .map((row, index) => ({ row, index, rank: ranks.get(row.key) }))
    .sort((a, b) => {
      if (a.rank === undefined && b.rank === undefined) return a.index - b.index;
      if (a.rank === undefined) return -1;
      if (b.rank === undefined) return 1;
      return a.rank - b.rank;
    })
    .map(({ row }) => row);
}

/**
 * Move one or more visible keys around a target without disturbing ordered
 * keys hidden by the current agent filter.
 */
export function moveKeysAroundTarget(
  storedOrder: readonly string[],
  visibleOrder: readonly string[],
  draggedKeys: readonly string[],
  targetKey: string,
  position: SidebarOrderPosition,
): string[] {
  const dragged = new Set(draggedKeys);
  if (dragged.size === 0 || dragged.has(targetKey)) return [...storedOrder];

  const baseline = [...new Set([...storedOrder, ...visibleOrder])];
  const targetIndex = baseline.indexOf(targetKey);
  if (targetIndex < 0) return [...storedOrder];
  const moved = [
    ...visibleOrder.filter((key) => dragged.has(key)),
    ...draggedKeys.filter((key) => !visibleOrder.includes(key)),
  ].filter((key, index, keys) => key && keys.indexOf(key) === index);
  if (moved.length === 0) return [...storedOrder];

  const remaining = baseline.filter((key) => !dragged.has(key));
  const remainingTargetIndex = remaining.indexOf(targetKey);
  remaining.splice(
    remainingTargetIndex + (position === "after" ? 1 : 0),
    0,
    ...moved,
  );
  return remaining;
}

/** Roll direct database counts up through nested folders without reading chat rows. */
export function aggregateFolderStats(
  folders: ChatFolder[],
  direct: Readonly<Record<string, ChatFolderStats>>,
): Record<string, ChatFolderStats> {
  const children = groupFoldersByParent(folders);
  const memo = new Map<string, ChatFolderStats>();
  const visit = (folderId: string, visiting: Set<string>): ChatFolderStats => {
    const cached = memo.get(folderId);
    if (cached) return cached;
    const own = direct[folderId] ?? { chatCount: 0, unreadCount: 0 };
    if (visiting.has(folderId)) return own;
    const nextVisiting = new Set(visiting).add(folderId);
    const total = { ...own };
    for (const child of children.get(folderId) ?? []) {
      const childStats = visit(child.id, nextVisiting);
      total.chatCount += childStats.chatCount;
      total.unreadCount += childStats.unreadCount;
    }
    memo.set(folderId, total);
    return total;
  };

  return Object.fromEntries(
    folders.map((folder) => [folder.id, visit(folder.id, new Set())]),
  );
}

function normaliseProjectId(projectId: string): string {
  return projectId.trim() || "default";
}

function preferenceKey(projectId: string): string {
  return `${PREFS_KEY}:${normaliseProjectId(projectId)}`;
}

function storageKey(user: string | undefined, projectId: string): string {
  return `chat-folders:${(user || "default").toLowerCase()}:${normaliseProjectId(projectId)}`;
}

function allProjectsViewStorageKey(user: string | undefined): string {
  return `chat-folders-view:${(user || "default").toLowerCase()}:all-projects`;
}

// Never trust the persisted blob: bad folders are dropped, bad assignments
// ignored, and a non-string parentId collapses to top level.
function coerce(raw: unknown): ChatFoldersState {
  const p = (raw && typeof raw === "object" ? raw : {}) as Partial<ChatFoldersState>;
  const folders: ChatFolder[] = [];
  if (Array.isArray(p.folders)) {
    for (const value of p.folders) {
      if (!value || typeof value !== "object") continue;
      const folder = value as ChatFolder;
      if (typeof folder.id !== "string") continue;
      const name = uniqueFolderName(
        folders,
        typeof folder.name === "string" ? folder.name : "Folder",
      );
      if (!name) continue;
      folders.push({
        id: folder.id,
        name,
        collapsed: !!folder.collapsed,
        parentId: typeof folder.parentId === "string" ? folder.parentId : null,
      });
    }
  }
  const assign: Record<string, string> = {};
  if (p.assign && typeof p.assign === "object") {
    for (const [k, v] of Object.entries(p.assign)) if (typeof v === "string") assign[k] = v;
  }
  const pinnedOrder = Array.isArray(p.pinnedOrder)
    ? [...new Set(p.pinnedOrder.filter((key): key is string => typeof key === "string" && !!key))]
    : [];
  const pinnedMode = p.pinnedMode === "minimized" || p.pinnedMode === "expanded"
    ? p.pinnedMode
    : "default";
  return {
    folders,
    assign,
    pinnedOrder,
    pinnedMode,
    foldersHidden: p.foldersHidden === true,
  };
}

type AllProjectsFolderView = Pick<
  ChatFoldersState,
  "pinnedOrder" | "pinnedMode" | "foldersHidden"
>;

const EMPTY_ALL_PROJECTS_VIEW: AllProjectsFolderView = {
  pinnedOrder: [],
  pinnedMode: "default",
  foldersHidden: false,
};

function coerceAllProjectsView(raw: unknown): AllProjectsFolderView {
  const parsed = coerce(raw);
  return {
    pinnedOrder: parsed.pinnedOrder,
    pinnedMode: parsed.pinnedMode,
    foldersHidden: parsed.foldersHidden,
  };
}

function loadAllProjectsViewCache(user: string | undefined): AllProjectsFolderView {
  const key = allProjectsViewStorageKey(user);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return EMPTY_ALL_PROJECTS_VIEW;
    const parsed = coerceAllProjectsView(JSON.parse(raw));
    if (isEmptyAllProjectsView(parsed)) localStorage.removeItem(key);
    return parsed;
  } catch {
    return EMPTY_ALL_PROJECTS_VIEW;
  }
}

export function aggregateProjectChatFolders(
  projects: readonly ProjectChatFolderState[],
): { folders: ProjectChatFolder[]; assign: Record<string, string> } {
  const folders: ProjectChatFolder[] = [];
  const assign: Record<string, string> = {};
  for (const { projectId, state } of projects) {
    const validFolderIds = new Set(state.folders.map((folder) => folder.id));
    for (const folder of state.folders) {
      folders.push({
        ...folder,
        id: chatFolderKey({ projectId, folderId: folder.id }),
        folderId: folder.id,
        projectId,
        parentId: folder.parentId && validFolderIds.has(folder.parentId)
          ? chatFolderKey({ projectId, folderId: folder.parentId })
          : null,
      });
    }
    for (const [sessionKey, folderId] of Object.entries(state.assign)) {
      if (!validFolderIds.has(folderId)) continue;
      assign[sessionKey] = chatFolderKey({ projectId, folderId });
    }
  }
  return { folders, assign };
}

/**
 * Is this the state a project has before anyone touches it? Nothing is written
 * for such a state: every project a browser merely looked at used to leave a
 * `{"folders":[],"assign":{},...}` entry behind, and they piled up one per
 * project per user (operator, 2026-09-16).
 */
function isEmptyFoldersState(state: ChatFoldersState): boolean {
  return state.folders.length === 0
    && state.pinnedOrder.length === 0
    && Object.keys(state.assign).length === 0
    && state.pinnedMode === "default"
    && !state.foldersHidden;
}

function isEmptyAllProjectsView(view: AllProjectsFolderView): boolean {
  return view.pinnedOrder.length === 0
    && view.pinnedMode === "default"
    && !view.foldersHidden;
}

function loadCache(user: string | undefined, projectId: string): ChatFoldersState {
  const key = storageKey(user, projectId);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return EMPTY;
    const parsed = coerce(JSON.parse(raw));
    // Clutter already in the browser clears itself on the next read.
    if (isEmptyFoldersState(parsed)) localStorage.removeItem(key);
    return parsed;
  } catch {
    return EMPTY;
  }
}

/**
 * The one write path to the first-paint cache: an empty state removes the key
 * rather than writing it, so the cache holds only projects with something to
 * remember. The server copy in `ui.prefs` is unaffected and still wins.
 */
function saveCache(
  user: string | undefined,
  projectId: string,
  state: ChatFoldersState,
): void {
  const key = storageKey(user, projectId);
  try {
    if (isEmptyFoldersState(state)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(state));
  } catch { /* ignore */ }
}

function saveAllProjectsViewCache(
  user: string | undefined,
  view: AllProjectsFolderView,
): void {
  const key = allProjectsViewStorageKey(user);
  try {
    if (isEmptyAllProjectsView(view)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(view));
  } catch { /* ignore */ }
}

// The cache's own surface, named in full for the test that pins what it
// writes and what it clears away.
export {
  storageKey as chatFoldersStorageKey,
  allProjectsViewStorageKey as chatFoldersViewStorageKey,
  loadCache as loadChatFoldersCache,
  saveCache as saveChatFoldersCache,
  loadAllProjectsViewCache as loadChatFoldersViewCache,
  saveAllProjectsViewCache as saveChatFoldersViewCache,
};

function newId(): string {
  try {
    return crypto.randomUUID().slice(0, 8);
  } catch {
    return `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }
}

function createFolderState(
  state: ChatFoldersState,
  name: string,
  assignSessionKeys?: string | readonly string[],
  parentId?: string | null,
): { state: ChatFoldersState; folderId: string } | null {
  const uniqueName = uniqueFolderName(state.folders, name);
  if (!uniqueName) return null;
  const folderId = newId();
  const rawParentId = parentId && state.folders.some((folder) => folder.id === parentId)
    ? parentId
    : null;
  const sessionKeys = typeof assignSessionKeys === "string"
    ? [assignSessionKeys]
    : assignSessionKeys ?? [];
  const assign = { ...state.assign };
  for (const sessionKey of sessionKeys) assign[sessionKey] = folderId;
  return {
    folderId,
    state: {
      ...state,
      folders: [...state.folders, { id: folderId, name: uniqueName, parentId: rawParentId }],
      assign,
    },
  };
}

function renameFolderState(state: ChatFoldersState, id: string, name: string): ChatFoldersState {
  const uniqueName = uniqueFolderName(state.folders, name, id);
  return uniqueName
    ? {
        ...state,
        folders: state.folders.map((folder) => folder.id === id
          ? { ...folder, name: uniqueName }
          : folder),
      }
    : state;
}

function deleteFolderState(state: ChatFoldersState, id: string): ChatFoldersState {
  const deleted = subtreeIds(state.folders, id);
  return {
    ...state,
    folders: state.folders.filter((folder) => !deleted.has(folder.id)),
    assign: Object.fromEntries(
      Object.entries(state.assign).filter(([, folderId]) => !deleted.has(folderId)),
    ),
  };
}

function toggleFolderState(state: ChatFoldersState, id: string): ChatFoldersState {
  return {
    ...state,
    folders: state.folders.map((folder) => folder.id === id
      ? { ...folder, collapsed: !folder.collapsed }
      : folder),
  };
}

function moveFolderState(
  state: ChatFoldersState,
  id: string,
  parentId: string | null,
): ChatFoldersState {
  if (id === parentId) return state;
  if (parentId) {
    if (!state.folders.some((folder) => folder.id === parentId)) return state;
    if (subtreeIds(state.folders, id).has(parentId)) return state;
  }
  return {
    ...state,
    folders: state.folders.map((folder) => {
      if (folder.id === id) return { ...folder, parentId };
      if (parentId && folder.id === parentId && folder.collapsed) {
        return { ...folder, collapsed: false };
      }
      return folder;
    }),
  };
}

function assignFoldersState(
  state: ChatFoldersState,
  sessionKeys: Iterable<string>,
  folderId: string | null,
): ChatFoldersState {
  if (folderId && !state.folders.some((folder) => folder.id === folderId)) return state;
  const assign = { ...state.assign };
  for (const sessionKey of sessionKeys) {
    if (folderId) assign[sessionKey] = folderId;
    else delete assign[sessionKey];
  }
  return { ...state, assign };
}

export interface UseChatFolders extends ChatFoldersState {
  createFolder: (
    name: string,
    assignSessionKeys?: string | readonly string[],
    parentId?: string | null,
  ) => string | null;
  renameFolder: (id: string, name: string) => void;
  deleteFolder: (id: string) => void;
  toggleCollapsed: (id: string) => void;
  assignChat: (sessionKey: string, folderId: string | null) => void;
  assignChats: (sessionKeys: Iterable<string>, folderId: string | null) => void;
  /** Reparent a folder. No-op if it would create a cycle. */
  moveFolder: (id: string, newParentId: string | null) => void;
  /** Place a folder immediately before or after another folder row. */
  reorderFolder: (
    id: string,
    targetId: string,
    position: SidebarOrderPosition,
  ) => void;
  setPinnedOrder: (sessionKeys: Iterable<string>) => void;
  setPinnedMode: (mode: PinnedDisplayMode) => void;
  setFoldersHidden: (hidden: boolean) => void;
  folderOf: (sessionKey: string, projectId?: string | null) => string | null;
}

export function useChatFolders(
  user: string | undefined,
  projectId: string,
  enabled = true,
): UseChatFolders {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const scopedPreferenceKey = preferenceKey(projectId);
  const activePreferenceKey = enabled ? scopedPreferenceKey : null;
  const activePreferenceKeyRef = useRef<string | null>(activePreferenceKey);
  activePreferenceKeyRef.current = activePreferenceKey;
  const [scopedState, setScopedState] = useState(() => ({
    preferenceKey: activePreferenceKey,
    value: enabled ? loadCache(user, projectId) : EMPTY,
  }));
  const loadedPreferenceRef = useRef<string | null>(null);
  const previousEnabledRef = useRef(enabled);
  const previousStatusRef = useRef(status);
  // A server load may replace changes made before it started, but never a
  // local change made while that particular load was still in flight.
  const preferenceMutationGenerationRef = useRef(new Map<string, number>());

  // Several UI surfaces can edit the same project organisation state (the
  // sidebar and the open chat's actions menu). localStorage does not emit a
  // storage event in the tab that wrote it, so mirror local mutations explicitly
  // to every mounted hook instance.
  useEffect(() => {
    if (!enabled) return;
    const handleChange = (event: Event) => {
      const detail = (event as CustomEvent<{
        preferenceKey: string;
        value: ChatFoldersState;
      }>).detail;
      if (!detail || detail.preferenceKey !== scopedPreferenceKey) return;
      preferenceMutationGenerationRef.current.set(
        scopedPreferenceKey,
        (preferenceMutationGenerationRef.current.get(scopedPreferenceKey) ?? 0) + 1,
      );
      setScopedState((current) => current.preferenceKey === scopedPreferenceKey
        ? { ...current, value: detail.value }
        : current);
    };
    window.addEventListener(CHANGE_EVENT, handleChange);
    return () => window.removeEventListener(CHANGE_EVENT, handleChange);
  }, [enabled, scopedPreferenceKey]);

  // Agent tools and other connected clients write the same 1p.db preference.
  // Adopt the server's changed key directly so the open sidebar updates without
  // polling or reloading the full preference bucket.
  useEffect(() => {
    if (!enabled) return;
    return gateway.on("ui.prefs.updated", (raw: unknown) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const event = raw as { prefs?: unknown; sourceId?: unknown };
      const prefs = event.prefs;
      if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return;
      patchCachedUiPrefs(gateway, prefs as Record<string, unknown>);
      if (event.sourceId === UI_PREFS_SOURCE_ID) return;
      if (!(scopedPreferenceKey in prefs)) return;
      const remote = (prefs as Record<string, unknown>)[scopedPreferenceKey];
      const next = remote && typeof remote === "object" ? coerce(remote) : EMPTY;
      setScopedState((current) => current.preferenceKey === scopedPreferenceKey
        ? { ...current, value: next }
        : current);
      saveCache(user, projectId, next);
    });
  }, [enabled, gateway, projectId, scopedPreferenceKey, user]);

  // Project changes must replace folder state in the same render. Keeping the
  // scope beside the value prevents a frame of the previous project's folders.
  if (scopedState.preferenceKey !== activePreferenceKey) {
    setScopedState({
      preferenceKey: activePreferenceKey,
      value: enabled ? loadCache(user, projectId) : EMPTY,
    });
  }
  const state = scopedState.preferenceKey === activePreferenceKey
    ? scopedState.value
    : EMPTY;

  // Pull the authoritative copy once connected. If the server has none yet but
  // this browser has cached folders, migrate the cache up so nothing is lost.
  useEffect(() => {
    const previousEnabled = previousEnabledRef.current;
    previousEnabledRef.current = enabled;
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = status;
    if (!enabled) {
      loadedPreferenceRef.current = null;
      return;
    }
    if (status !== "connected") return;
    const resumed = !previousEnabled;
    const reconnected = previousStatus !== "connected";
    const force = resumed || reconnected;
    if (loadedPreferenceRef.current === scopedPreferenceKey && !force) return;
    if (force) invalidateUiPrefsCache(gateway);
    const loadMutationGeneration = preferenceMutationGenerationRef.current.get(
      scopedPreferenceKey,
    ) ?? 0;
    let cancelled = false;
    loadUiPrefs(gateway, { force })
      .then((prefs) => {
        if (cancelled || activePreferenceKeyRef.current !== scopedPreferenceKey) return;
        loadedPreferenceRef.current = scopedPreferenceKey;
        const remote = prefs[scopedPreferenceKey];
        if (remote && typeof remote === "object") {
          if (
            (preferenceMutationGenerationRef.current.get(scopedPreferenceKey) ?? 0)
            !== loadMutationGeneration
          ) return;
          const next = coerce(remote);
          setScopedState((current) => current.preferenceKey === scopedPreferenceKey
            ? { ...current, value: next }
            : current);
          saveCache(user, projectId, next);
        } else {
          const cached = loadCache(user, projectId);
          if (cached.folders.length > 0 || cached.pinnedOrder.length > 0) {
            patchCachedUiPrefs(gateway, { [scopedPreferenceKey]: cached });
            void gateway.request("ui.prefs.set", {
              prefs: { [scopedPreferenceKey]: cached },
              sourceId: UI_PREFS_SOURCE_ID,
            }).catch(() => {});
          }
        }
      })
      .catch(() => {
        if (activePreferenceKeyRef.current === scopedPreferenceKey) {
          loadedPreferenceRef.current = scopedPreferenceKey;
        }
      });
    return () => { cancelled = true; };
  }, [enabled, gateway, projectId, scopedPreferenceKey, status, user]);

  // Single write path: every mutator builds the next state and calls persist
  // exactly once, so two mutations in one tick cannot race. Both writes are
  // best-effort -- a failure degrades to local-only and never throws into render.
  const persist = useCallback(
    (next: ChatFoldersState) => {
      if (!enabled) return;
      preferenceMutationGenerationRef.current.set(
        scopedPreferenceKey,
        (preferenceMutationGenerationRef.current.get(scopedPreferenceKey) ?? 0) + 1,
      );
      setScopedState((current) => current.preferenceKey === scopedPreferenceKey
        ? { ...current, value: next }
        : current);
      saveCache(user, projectId, next);
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT, {
        detail: { preferenceKey: scopedPreferenceKey, value: next },
      }));
      patchCachedUiPrefs(gateway, { [scopedPreferenceKey]: next });
      try {
        void gateway.request("ui.prefs.set", {
          prefs: { [scopedPreferenceKey]: next },
          sourceId: UI_PREFS_SOURCE_ID,
        }).catch(() => {});
      } catch { /* ignore */ }
    },
    [enabled, gateway, projectId, scopedPreferenceKey, user],
  );

  const createFolder = useCallback(
    (
      name: string,
      assignSessionKeys?: string | readonly string[],
      parentId?: string | null,
    ): string | null => {
      if (!enabled) return null;
      const created = createFolderState(state, name, assignSessionKeys, parentId);
      if (!created) return null;
      persist(created.state);
      return created.folderId;
    },
    [enabled, state, persist],
  );

  const renameFolder = useCallback(
    (id: string, name: string) => {
      const next = renameFolderState(state, id, name);
      if (next !== state) persist(next);
    },
    [state, persist],
  );

  const deleteFolder = useCallback(
    (id: string) => {
      persist(deleteFolderState(state, id));
    },
    [state, persist],
  );

  const moveFolder = useCallback(
    (id: string, newParentId: string | null) => {
      const next = moveFolderState(state, id, newParentId);
      if (next !== state) persist(next);
    },
    [state, persist],
  );

  const reorderFolder = useCallback(
    (id: string, targetId: string, position: SidebarOrderPosition) => {
      const nextFolders = reorderFolders(state.folders, id, targetId, position);
      if (nextFolders === state.folders) return;
      persist({ ...state, folders: nextFolders });
    },
    [state, persist],
  );

  const setPinnedOrder = useCallback(
    (sessionKeys: Iterable<string>) => {
      const pinnedOrder = [...new Set(sessionKeys)].filter(Boolean);
      if (
        pinnedOrder.length === state.pinnedOrder.length
        && pinnedOrder.every((key, index) => key === state.pinnedOrder[index])
      ) return;
      persist({ ...state, pinnedOrder });
    },
    [state, persist],
  );

  const setPinnedMode = useCallback(
    (pinnedMode: PinnedDisplayMode) => {
      if (pinnedMode === state.pinnedMode) return;
      persist({ ...state, pinnedMode });
    },
    [state, persist],
  );

  const setFoldersHidden = useCallback(
    (foldersHidden: boolean) => {
      if (foldersHidden === state.foldersHidden) return;
      persist({ ...state, foldersHidden });
    },
    [state, persist],
  );

  const toggleCollapsed = useCallback(
    (id: string) => {
      persist(toggleFolderState(state, id));
    },
    [state, persist],
  );

  const assignChats = useCallback(
    (sessionKeys: Iterable<string>, folderId: string | null) => {
      const next = assignFoldersState(state, sessionKeys, folderId);
      if (next !== state) persist(next);
    },
    [state, persist],
  );

  const assignChat = useCallback(
    (sessionKey: string, folderId: string | null) => {
      assignChats([sessionKey], folderId);
    },
    [assignChats],
  );

  // Only report a folder that still exists. A dangling assignment (folder
  // deleted underneath it, or a bad write) falls back to null so the chat stays
  // visible in Recent instead of disappearing.
  const folderOf = useCallback(
    (sessionKey: string, sessionProjectId?: string | null) => {
      if (!sessionProjectId) return null;
      if (normaliseProjectId(sessionProjectId) !== normaliseProjectId(projectId)) {
        return null;
      }
      const fid = state.assign[sessionKey];
      return fid && state.folders.some((f) => f.id === fid) ? fid : null;
    },
    [projectId, state.assign, state.folders],
  );

  return {
    ...state,
    createFolder,
    renameFolder,
    deleteFolder,
    toggleCollapsed,
    assignChat,
    assignChats,
    moveFolder,
    reorderFolder,
    setPinnedOrder,
    setPinnedMode,
    setFoldersHidden,
    folderOf,
  };
}

export interface ScopedChatFolderAssignment {
  sessionKey: string;
  projectId: string;
}

export interface UseAllProjectChatFolders extends UseChatFolders {
  /** Folders belonging to one project, still carrying composite ids. */
  foldersForProject: (projectId: string) => ProjectChatFolder[];
  /** Create a folder when the owning project is known explicitly. */
  createFolderInProject: (
    projectId: string,
    name: string,
    assignSessionKeys?: string | readonly string[],
    parentId?: string | null,
  ) => string | null;
  /** Assign chats only when their project matches the destination owner. */
  assignScopedChats: (
    chats: Iterable<ScopedChatFolderAssignment>,
    folderId: string | null,
  ) => void;
}

function projectStateCache(
  user: string | undefined,
  projectIds: readonly string[],
): Record<string, ChatFoldersState> {
  return Object.fromEntries(
    projectIds.map((projectId) => [projectId, loadCache(user, projectId)]),
  );
}

/**
 * All-projects adapter over the existing per-project stores.
 *
 * Folder definitions and mutations remain owned by their original project;
 * only display state (global pin order/density and the Folders body toggle)
 * gets an All-specific preference. Composite ids keep identical raw ids in
 * separate projects from colliding in React keys, maps, parents or page caches.
 */
export function useAllProjectChatFolders(
  user: string | undefined,
  projectIdsInput: readonly string[],
  enabled = true,
): UseAllProjectChatFolders {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const projectScopeKey = JSON.stringify([
    ...new Set(projectIdsInput.map((projectId) => projectId.trim()).filter(Boolean)),
  ]);
  const projectIds = useMemo(
    () => JSON.parse(projectScopeKey) as string[],
    [projectScopeKey],
  );
  const activeScopeKey = enabled ? projectScopeKey : null;
  const activeScopeKeyRef = useRef<string | null>(activeScopeKey);
  activeScopeKeyRef.current = activeScopeKey;
  const [scopedState, setScopedState] = useState(() => ({
    scopeKey: activeScopeKey,
    projects: enabled ? projectStateCache(user, projectIds) : {},
    view: enabled ? loadAllProjectsViewCache(user) : EMPTY_ALL_PROJECTS_VIEW,
  }));
  const previousEnabledRef = useRef(enabled);
  const previousStatusRef = useRef(status);
  const loadedScopeRef = useRef<string | null>(null);
  const mutationGenerationRef = useRef(new Map<string, number>());

  if (scopedState.scopeKey !== activeScopeKey) {
    setScopedState({
      scopeKey: activeScopeKey,
      projects: enabled ? projectStateCache(user, projectIds) : {},
      view: enabled ? loadAllProjectsViewCache(user) : EMPTY_ALL_PROJECTS_VIEW,
    });
  }
  const projectStates = useMemo(
    () => scopedState.scopeKey === activeScopeKey ? scopedState.projects : {},
    [activeScopeKey, scopedState],
  );
  const view = useMemo(
    () => scopedState.scopeKey === activeScopeKey
      ? scopedState.view
      : EMPTY_ALL_PROJECTS_VIEW,
    [activeScopeKey, scopedState],
  );

  useEffect(() => {
    if (!enabled) return;
    const preferenceOwners = new Map(
      projectIds.map((projectId) => [preferenceKey(projectId), projectId]),
    );
    const handleChange = (event: Event) => {
      const detail = (event as CustomEvent<{
        preferenceKey: string;
        value: ChatFoldersState | AllProjectsFolderView;
      }>).detail;
      if (!detail) return;
      const projectId = preferenceOwners.get(detail.preferenceKey);
      if (projectId) {
        mutationGenerationRef.current.set(
          detail.preferenceKey,
          (mutationGenerationRef.current.get(detail.preferenceKey) ?? 0) + 1,
        );
        setScopedState((current) => current.scopeKey === activeScopeKey
          ? {
              ...current,
              projects: { ...current.projects, [projectId]: coerce(detail.value) },
            }
          : current);
        return;
      }
      if (detail.preferenceKey === ALL_PROJECTS_VIEW_PREFS_KEY) {
        mutationGenerationRef.current.set(
          detail.preferenceKey,
          (mutationGenerationRef.current.get(detail.preferenceKey) ?? 0) + 1,
        );
        setScopedState((current) => current.scopeKey === activeScopeKey
          ? { ...current, view: coerceAllProjectsView(detail.value) }
          : current);
      }
    };
    window.addEventListener(CHANGE_EVENT, handleChange);
    return () => window.removeEventListener(CHANGE_EVENT, handleChange);
  }, [activeScopeKey, enabled, projectIds, projectScopeKey]);

  useEffect(() => {
    if (!enabled) return;
    const preferenceOwners = new Map(
      projectIds.map((projectId) => [preferenceKey(projectId), projectId]),
    );
    return gateway.on("ui.prefs.updated", (raw: unknown) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const event = raw as { prefs?: unknown; sourceId?: unknown };
      if (!event.prefs || typeof event.prefs !== "object" || Array.isArray(event.prefs)) return;
      const prefs = event.prefs as Record<string, unknown>;
      patchCachedUiPrefs(gateway, prefs);
      if (event.sourceId === UI_PREFS_SOURCE_ID) return;
      const relevantEntries = Object.entries(prefs).filter(([key]) => (
        preferenceOwners.has(key) || key === ALL_PROJECTS_VIEW_PREFS_KEY
      ));
      if (relevantEntries.length === 0) return;
      for (const [key] of relevantEntries) {
        mutationGenerationRef.current.set(
          key,
          (mutationGenerationRef.current.get(key) ?? 0) + 1,
        );
      }
      setScopedState((current) => {
        if (current.scopeKey !== activeScopeKey) return current;
        let projects = current.projects;
        let nextView = current.view;
        for (const [key, value] of relevantEntries) {
          const projectId = preferenceOwners.get(key);
          if (projectId) {
            const next = value && typeof value === "object" ? coerce(value) : EMPTY;
            projects = {
              ...projects,
              [projectId]: next,
            };
            saveCache(user, projectId, next);
          } else if (key === ALL_PROJECTS_VIEW_PREFS_KEY) {
            nextView = value && typeof value === "object"
              ? coerceAllProjectsView(value)
              : EMPTY_ALL_PROJECTS_VIEW;
            saveAllProjectsViewCache(user, nextView);
          }
        }
        return projects === current.projects && nextView === current.view
          ? current
          : { ...current, projects, view: nextView };
      });
    });
  }, [activeScopeKey, enabled, gateway, projectIds, projectScopeKey, user]);

  useEffect(() => {
    const previousEnabled = previousEnabledRef.current;
    previousEnabledRef.current = enabled;
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = status;
    if (!enabled) {
      loadedScopeRef.current = null;
      return;
    }
    if (status !== "connected") return;
    const force = !previousEnabled || previousStatus !== "connected";
    if (loadedScopeRef.current === projectScopeKey && !force) return;
    if (force) invalidateUiPrefsCache(gateway);
    const loadGenerations = new Map(
      [
        ...projectIds.map(preferenceKey),
        ALL_PROJECTS_VIEW_PREFS_KEY,
      ].map((key) => [key, mutationGenerationRef.current.get(key) ?? 0]),
    );
    let cancelled = false;
    void loadUiPrefs(gateway, { force }).then((prefs) => {
      if (
        cancelled
        || activeScopeKeyRef.current !== projectScopeKey
      ) return;
      loadedScopeRef.current = projectScopeKey;
      const projectUpdates = Object.fromEntries(projectIds.flatMap((projectId) => {
        const key = preferenceKey(projectId);
        if (
          (mutationGenerationRef.current.get(key) ?? 0)
          !== loadGenerations.get(key)
        ) return [];
        const remote = prefs[key];
        const next = remote && typeof remote === "object"
          ? coerce(remote)
          : loadCache(user, projectId);
        saveCache(user, projectId, next);
        return [[projectId, next] as const];
      }));
      const viewUnchanged = (
        (mutationGenerationRef.current.get(ALL_PROJECTS_VIEW_PREFS_KEY) ?? 0)
        === loadGenerations.get(ALL_PROJECTS_VIEW_PREFS_KEY)
      );
      const nextView = viewUnchanged
        ? prefs[ALL_PROJECTS_VIEW_PREFS_KEY] && typeof prefs[ALL_PROJECTS_VIEW_PREFS_KEY] === "object"
          ? coerceAllProjectsView(prefs[ALL_PROJECTS_VIEW_PREFS_KEY])
          : loadAllProjectsViewCache(user)
        : null;
      if (nextView) {
        saveAllProjectsViewCache(user, nextView);
      }
      setScopedState((current) => current.scopeKey === projectScopeKey
        ? {
            ...current,
            projects: { ...current.projects, ...projectUpdates },
            view: nextView ?? current.view,
          }
        : current);
    }).catch(() => {
      if (activeScopeKeyRef.current === projectScopeKey) {
        loadedScopeRef.current = projectScopeKey;
      }
    });
    return () => { cancelled = true; };
  }, [enabled, gateway, projectIds, projectScopeKey, status, user]);

  const persistPreference = useCallback((
    preferenceKeyValue: string,
    value: ChatFoldersState | AllProjectsFolderView,
  ) => {
    mutationGenerationRef.current.set(
      preferenceKeyValue,
      (mutationGenerationRef.current.get(preferenceKeyValue) ?? 0) + 1,
    );
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, {
      detail: { preferenceKey: preferenceKeyValue, value },
    }));
    patchCachedUiPrefs(gateway, { [preferenceKeyValue]: value });
    try {
      void gateway.request("ui.prefs.set", {
        prefs: { [preferenceKeyValue]: value },
        sourceId: UI_PREFS_SOURCE_ID,
      }).catch(() => {});
    } catch { /* ignore */ }
  }, [gateway]);

  const persistProject = useCallback((projectId: string, next: ChatFoldersState) => {
    if (!enabled || !projectIds.includes(projectId)) return;
    setScopedState((current) => current.scopeKey === projectScopeKey
      ? { ...current, projects: { ...current.projects, [projectId]: next } }
      : current);
    saveCache(user, projectId, next);
    persistPreference(preferenceKey(projectId), next);
  }, [enabled, persistPreference, projectIds, projectScopeKey, user]);

  const persistView = useCallback((next: AllProjectsFolderView) => {
    if (!enabled) return;
    setScopedState((current) => current.scopeKey === projectScopeKey
      ? { ...current, view: next }
      : current);
    saveAllProjectsViewCache(user, next);
    persistPreference(ALL_PROJECTS_VIEW_PREFS_KEY, next);
  }, [enabled, persistPreference, projectScopeKey, user]);

  const aggregated = useMemo(
    () => aggregateProjectChatFolders(
      projectIds.map((projectId) => ({
        projectId,
        state: projectStates[projectId] ?? EMPTY,
      })),
    ),
    [projectIds, projectStates],
  );

  const createFolderInProject = useCallback((
    projectId: string,
    name: string,
    assignSessionKeys?: string | readonly string[],
    parentId?: string | null,
  ): string | null => {
    const state = projectStates[projectId];
    if (!enabled || !state) return null;
    const parentRef = parentId ? chatFolderRef(parentId) : null;
    if (parentId && (!parentRef || parentRef.projectId !== projectId)) return null;
    const rawParentId = parentRef?.folderId ?? null;
    const created = createFolderState(
      state,
      name,
      assignSessionKeys,
      rawParentId,
    );
    if (!created) return null;
    persistProject(projectId, created.state);
    return chatFolderKey({ projectId, folderId: created.folderId });
  }, [enabled, persistProject, projectStates]);

  // A composite parent carries the owner for New subfolder. Ownerless top-level
  // creation stays unavailable in All projects.
  const createFolder = useCallback((
    name: string,
    assignSessionKeys?: string | readonly string[],
    parentId?: string | null,
  ): string | null => {
    const parent = parentId ? chatFolderRef(parentId) : null;
    return parent
      ? createFolderInProject(
          parent.projectId,
          name,
          assignSessionKeys,
          parentId,
        )
      : null;
  }, [createFolderInProject]);

  const renameFolder = useCallback((id: string, name: string) => {
    const ref = chatFolderRef(id);
    if (!ref) return;
    const state = projectStates[ref.projectId];
    if (!state) return;
    const next = renameFolderState(state, ref.folderId, name);
    if (next !== state) persistProject(ref.projectId, next);
  }, [persistProject, projectStates]);

  const deleteFolder = useCallback((id: string) => {
    const ref = chatFolderRef(id);
    if (!ref) return;
    const state = projectStates[ref.projectId];
    if (!state) return;
    persistProject(ref.projectId, deleteFolderState(state, ref.folderId));
  }, [persistProject, projectStates]);

  const toggleCollapsed = useCallback((id: string) => {
    const ref = chatFolderRef(id);
    if (!ref) return;
    const state = projectStates[ref.projectId];
    if (!state) return;
    persistProject(ref.projectId, toggleFolderState(state, ref.folderId));
  }, [persistProject, projectStates]);

  const assignScopedChats = useCallback((
    chats: Iterable<ScopedChatFolderAssignment>,
    folderId: string | null,
  ) => {
    const destination = folderId ? chatFolderRef(folderId) : null;
    const scopedChats = [...chats];
    if (
      (!!folderId && !destination)
      || (destination && scopedChats.some((chat) => chat.projectId !== destination.projectId))
    ) return;
    const grouped = new Map<string, string[]>();
    for (const chat of scopedChats) {
      const keys = grouped.get(chat.projectId) ?? [];
      keys.push(chat.sessionKey);
      grouped.set(chat.projectId, keys);
    }
    for (const [projectId, sessionKeys] of grouped) {
      const state = projectStates[projectId];
      if (!state) continue;
      const next = assignFoldersState(
        state,
        sessionKeys,
        destination?.folderId ?? null,
      );
      if (next !== state) persistProject(projectId, next);
    }
  }, [persistProject, projectStates]);

  const assignChats = useCallback(() => undefined, []);
  const assignChat = useCallback(() => undefined, []);

  const moveFolder = useCallback((id: string, newParentId: string | null) => {
    const ref = chatFolderRef(id);
    const parentRef = newParentId ? chatFolderRef(newParentId) : null;
    if (!ref || (newParentId && (!parentRef || parentRef.projectId !== ref.projectId))) return;
    const state = projectStates[ref.projectId];
    if (!state) return;
    const next = moveFolderState(
      state,
      ref.folderId,
      parentRef?.folderId ?? null,
    );
    if (next !== state) persistProject(ref.projectId, next);
  }, [persistProject, projectStates]);

  const reorderFolder = useCallback((
    id: string,
    targetId: string,
    position: SidebarOrderPosition,
  ) => {
    const ref = chatFolderRef(id);
    const targetRef = chatFolderRef(targetId);
    if (!ref || !targetRef || ref.projectId !== targetRef.projectId) return;
    const state = projectStates[ref.projectId];
    if (!state) return;
    const nextFolders = reorderFolders(
      state.folders,
      ref.folderId,
      targetRef.folderId,
      position,
    );
    if (nextFolders !== state.folders) {
      persistProject(ref.projectId, { ...state, folders: nextFolders });
    }
  }, [persistProject, projectStates]);

  const folderOf = useCallback((sessionKey: string, sessionProjectId?: string | null) => {
    if (!sessionProjectId) return null;
    const projectId = normaliseProjectId(sessionProjectId);
    const ownerState = projectStates[projectId];
    const folderId = ownerState?.assign[sessionKey];
    return folderId && ownerState.folders.some((folder) => folder.id === folderId)
      ? chatFolderKey({ projectId, folderId })
      : null;
  }, [projectStates]);

  const setPinnedOrder = useCallback((sessionKeys: Iterable<string>) => {
    const pinnedOrder = [...new Set(sessionKeys)].filter(Boolean);
    if (
      pinnedOrder.length === view.pinnedOrder.length
      && pinnedOrder.every((sessionKey, index) => sessionKey === view.pinnedOrder[index])
    ) return;
    persistView({ ...view, pinnedOrder });
  }, [persistView, view]);
  const setPinnedMode = useCallback((pinnedMode: PinnedDisplayMode) => {
    if (pinnedMode !== view.pinnedMode) persistView({ ...view, pinnedMode });
  }, [persistView, view]);
  const setFoldersHidden = useCallback((foldersHidden: boolean) => {
    if (foldersHidden !== view.foldersHidden) persistView({ ...view, foldersHidden });
  }, [persistView, view]);

  return {
    folders: aggregated.folders,
    assign: aggregated.assign,
    pinnedOrder: view.pinnedOrder,
    pinnedMode: view.pinnedMode,
    foldersHidden: view.foldersHidden,
    createFolder,
    renameFolder,
    deleteFolder,
    toggleCollapsed,
    assignChat,
    assignChats,
    moveFolder,
    reorderFolder,
    setPinnedOrder,
    setPinnedMode,
    setFoldersHidden,
    folderOf,
    foldersForProject: (projectId: string) => aggregated.folders.filter(
      (folder) => folder.projectId === projectId,
    ),
    createFolderInProject,
    assignScopedChats,
  };
}
