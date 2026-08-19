import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  invalidateUiPrefsCache,
  loadUiPrefs,
  patchCachedUiPrefs,
} from "@/gateway/uiPrefsCache";

// Chat folders: group sidebar chats into named, nestable folders.
//
// State lives on the gateway under a project-specific ui.prefs key so folders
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
const CHANGE_EVENT = "easy:chat-folders-changed";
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

/** Apply a stored key order while preserving the server order of new rows. */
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
      if (a.rank === undefined) return 1;
      if (b.rank === undefined) return -1;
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

function loadCache(user: string | undefined, projectId: string): ChatFoldersState {
  try {
    const raw = localStorage.getItem(storageKey(user, projectId));
    return raw ? coerce(JSON.parse(raw)) : EMPTY;
  } catch {
    return EMPTY;
  }
}

function newId(): string {
  try {
    return crypto.randomUUID().slice(0, 8);
  } catch {
    return `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }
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
  folderOf: (sessionKey: string) => string | null;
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

  // Agent tools and other connected clients write the same easy.db preference.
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
      try {
        localStorage.setItem(storageKey(user, projectId), JSON.stringify(next));
      } catch { /* ignore */ }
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
          try {
            localStorage.setItem(storageKey(user, projectId), JSON.stringify(next));
          } catch { /* ignore */ }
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
      try {
        localStorage.setItem(storageKey(user, projectId), JSON.stringify(next));
      } catch { /* ignore */ }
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
      const uniqueName = uniqueFolderName(state.folders, name);
      if (!uniqueName) return null;
      const id = newId();
      // Create + assign in ONE persist. As two back-to-back calls they both read
      // the same stale `state` closure and the second clobbers the first: the
      // folder is dropped and the chat is left pointing at a folder that no
      // longer exists, so it vanishes from the list entirely.
      const parent = parentId && state.folders.some((f) => f.id === parentId) ? parentId : null;
      const sessionKeys = typeof assignSessionKeys === "string"
        ? [assignSessionKeys]
        : assignSessionKeys ?? [];
      const assign = sessionKeys.length > 0 ? { ...state.assign } : state.assign;
      for (const sessionKey of sessionKeys) assign[sessionKey] = id;
      persist({
        ...state,
        folders: [...state.folders, { id, name: uniqueName, parentId: parent }],
        assign,
      });
      return id;
    },
    [enabled, state, persist],
  );

  const renameFolder = useCallback(
    (id: string, name: string) => {
      const uniqueName = uniqueFolderName(state.folders, name, id);
      if (!uniqueName) return;
      persist({
        ...state,
        folders: state.folders.map((f) => (f.id === id ? { ...f, name: uniqueName } : f)),
      });
    },
    [state, persist],
  );

  const deleteFolder = useCallback(
    (id: string) => {
      // Remove the whole subtree and free every chat inside it back to Recent.
      const doomed = subtreeIds(state.folders, id);
      const assign: Record<string, string> = {};
      for (const [k, v] of Object.entries(state.assign)) if (!doomed.has(v)) assign[k] = v;
      persist({ ...state, folders: state.folders.filter((f) => !doomed.has(f.id)), assign });
    },
    [state, persist],
  );

  const moveFolder = useCallback(
    (id: string, newParentId: string | null) => {
      if (id === newParentId) return;
      if (newParentId) {
        if (!state.folders.some((f) => f.id === newParentId)) return; // parent gone
        if (subtreeIds(state.folders, id).has(newParentId)) return; // would cycle
      }
      persist({
        ...state,
        folders: state.folders.map((f) => {
          if (f.id === id) return { ...f, parentId: newParentId };
          if (newParentId && f.id === newParentId && f.collapsed) {
            return { ...f, collapsed: false };
          }
          return f;
        }),
      });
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
      persist({
        ...state,
        folders: state.folders.map((f) => (f.id === id ? { ...f, collapsed: !f.collapsed } : f)),
      });
    },
    [state, persist],
  );

  const assignChats = useCallback(
    (sessionKeys: Iterable<string>, folderId: string | null) => {
      const assign = { ...state.assign };
      for (const sessionKey of sessionKeys) {
        if (!folderId) delete assign[sessionKey];
        else assign[sessionKey] = folderId;
      }
      persist({ ...state, assign });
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
    (sessionKey: string) => {
      const fid = state.assign[sessionKey];
      return fid && state.folders.some((f) => f.id === fid) ? fid : null;
    },
    [state.assign, state.folders],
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
