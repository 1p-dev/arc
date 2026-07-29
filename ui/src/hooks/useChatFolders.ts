import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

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
}

export interface ChatFolderStats {
  chatCount: number;
  unreadCount: number;
}

export const MAX_FOLDER_NAME_LENGTH = 40;
const EMPTY: ChatFoldersState = { folders: [], assign: {} };
const PREFS_KEY = "chatFolders";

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
  return { folders, assign };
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
  folderOf: (sessionKey: string) => string | null;
}

export function useChatFolders(user: string | undefined, projectId: string): UseChatFolders {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const scopedPreferenceKey = preferenceKey(projectId);
  const activePreferenceKeyRef = useRef(scopedPreferenceKey);
  activePreferenceKeyRef.current = scopedPreferenceKey;
  const [scopedState, setScopedState] = useState(() => ({
    preferenceKey: scopedPreferenceKey,
    value: loadCache(user, projectId),
  }));
  const loadedPreferenceRef = useRef<string | null>(null);
  // Set by the first local mutation. The server load must not clobber a change
  // the user made while it was still in flight.
  const dirtyPreferencesRef = useRef(new Set<string>());

  // Project changes must replace folder state in the same render. Keeping the
  // scope beside the value prevents a frame of the previous project's folders.
  if (scopedState.preferenceKey !== scopedPreferenceKey) {
    setScopedState({
      preferenceKey: scopedPreferenceKey,
      value: loadCache(user, projectId),
    });
  }
  const state = scopedState.preferenceKey === scopedPreferenceKey
    ? scopedState.value
    : EMPTY;

  // Pull the authoritative copy once connected. If the server has none yet but
  // this browser has cached folders, migrate the cache up so nothing is lost.
  useEffect(() => {
    if (status !== "connected" || loadedPreferenceRef.current === scopedPreferenceKey) return;
    let cancelled = false;
    gateway
      .request("ui.prefs.get", {})
      .then((res) => {
        if (cancelled || activePreferenceKeyRef.current !== scopedPreferenceKey) return;
        loadedPreferenceRef.current = scopedPreferenceKey;
        const remote = res.ok
          ? (res.payload as { prefs?: Record<string, unknown> } | undefined)?.prefs?.[scopedPreferenceKey]
          : undefined;
        if (remote && typeof remote === "object") {
          if (dirtyPreferencesRef.current.has(scopedPreferenceKey)) return;
          const next = coerce(remote);
          setScopedState((current) => current.preferenceKey === scopedPreferenceKey
            ? { ...current, value: next }
            : current);
          try {
            localStorage.setItem(storageKey(user, projectId), JSON.stringify(next));
          } catch { /* ignore */ }
        } else {
          const cached = loadCache(user, projectId);
          if (cached.folders.length > 0) {
            void gateway.request("ui.prefs.set", {
              prefs: { [scopedPreferenceKey]: cached },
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
  }, [gateway, projectId, scopedPreferenceKey, status, user]);

  // Single write path: every mutator builds the next state and calls persist
  // exactly once, so two mutations in one tick cannot race. Both writes are
  // best-effort -- a failure degrades to local-only and never throws into render.
  const persist = useCallback(
    (next: ChatFoldersState) => {
      dirtyPreferencesRef.current.add(scopedPreferenceKey);
      setScopedState((current) => current.preferenceKey === scopedPreferenceKey
        ? { ...current, value: next }
        : current);
      try {
        localStorage.setItem(storageKey(user, projectId), JSON.stringify(next));
      } catch { /* ignore */ }
      try {
        void gateway.request("ui.prefs.set", {
          prefs: { [scopedPreferenceKey]: next },
        }).catch(() => {});
      } catch { /* ignore */ }
    },
    [gateway, projectId, scopedPreferenceKey, user],
  );

  const createFolder = useCallback(
    (
      name: string,
      assignSessionKeys?: string | readonly string[],
      parentId?: string | null,
    ): string | null => {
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
        folders: [...state.folders, { id, name: uniqueName, parentId: parent }],
        assign,
      });
      return id;
    },
    [state, persist],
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
      persist({ folders: state.folders.filter((f) => !doomed.has(f.id)), assign });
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
        folders: state.folders.map((f) => (f.id === id ? { ...f, parentId: newParentId } : f)),
      });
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
    folderOf,
  };
}
