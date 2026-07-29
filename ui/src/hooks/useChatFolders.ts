import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

// Chat folders: group sidebar chats into named, nestable folders.
//
// State lives on the gateway (ui.prefs, key "chatFolders") so folders follow the
// user across browsers and the native wrappers; localStorage is a first-paint
// cache and offline fallback, and the server copy wins once it answers. A chat
// belongs to at most one folder at any depth, independent of pin state.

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

const EMPTY: ChatFoldersState = { folders: [], assign: {} };
const PREFS_KEY = "chatFolders";

function storageKey(user: string | undefined): string {
  return `chat-folders:${(user || "default").toLowerCase()}`;
}

// Never trust the persisted blob: bad folders are dropped, bad assignments
// ignored, and a non-string parentId collapses to top level.
function coerce(raw: unknown): ChatFoldersState {
  const p = (raw && typeof raw === "object" ? raw : {}) as Partial<ChatFoldersState>;
  const folders: ChatFolder[] = Array.isArray(p.folders)
    ? p.folders
        .filter((f): f is ChatFolder => !!f && typeof f === "object" && typeof (f as ChatFolder).id === "string")
        .map((f) => ({
          id: f.id,
          name: typeof f.name === "string" ? f.name : "Folder",
          collapsed: !!f.collapsed,
          parentId: typeof f.parentId === "string" ? f.parentId : null,
        }))
    : [];
  const assign: Record<string, string> = {};
  if (p.assign && typeof p.assign === "object") {
    for (const [k, v] of Object.entries(p.assign)) if (typeof v === "string") assign[k] = v;
  }
  return { folders, assign };
}

function loadCache(user: string | undefined): ChatFoldersState {
  try {
    const raw = localStorage.getItem(storageKey(user));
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
  createFolder: (name: string, assignSessionKey?: string, parentId?: string | null) => string | null;
  renameFolder: (id: string, name: string) => void;
  deleteFolder: (id: string) => void;
  toggleCollapsed: (id: string) => void;
  assignChat: (sessionKey: string, folderId: string | null) => void;
  /** Reparent a folder. No-op if it would create a cycle. */
  moveFolder: (id: string, newParentId: string | null) => void;
  folderOf: (sessionKey: string) => string | null;
}

export function useChatFolders(user: string | undefined): UseChatFolders {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [state, setState] = useState<ChatFoldersState>(() => loadCache(user));
  const loadedRef = useRef(false);
  // Set by the first local mutation. The server load must not clobber a change
  // the user made while it was still in flight.
  const dirtyRef = useRef(false);

  // Pull the authoritative copy once connected. If the server has none yet but
  // this browser has cached folders, migrate the cache up so nothing is lost.
  useEffect(() => {
    if (status !== "connected" || loadedRef.current) return;
    let cancelled = false;
    gateway
      .request("ui.prefs.get", {})
      .then((res) => {
        if (cancelled) return;
        loadedRef.current = true;
        const remote = res.ok
          ? (res.payload as { prefs?: Record<string, unknown> } | undefined)?.prefs?.[PREFS_KEY]
          : undefined;
        if (remote && typeof remote === "object") {
          if (dirtyRef.current) return;
          const next = coerce(remote);
          setState(next);
          try { localStorage.setItem(storageKey(user), JSON.stringify(next)); } catch { /* ignore */ }
        } else {
          const cached = loadCache(user);
          if (cached.folders.length > 0) {
            void gateway.request("ui.prefs.set", { prefs: { [PREFS_KEY]: cached } }).catch(() => {});
          }
        }
      })
      .catch(() => {
        loadedRef.current = true;
      });
    return () => { cancelled = true; };
  }, [gateway, status, user]);

  // Single write path: every mutator builds the next state and calls persist
  // exactly once, so two mutations in one tick cannot race. Both writes are
  // best-effort -- a failure degrades to local-only and never throws into render.
  const persist = useCallback(
    (next: ChatFoldersState) => {
      dirtyRef.current = true;
      setState(next);
      try { localStorage.setItem(storageKey(user), JSON.stringify(next)); } catch { /* ignore */ }
      try {
        void gateway.request("ui.prefs.set", { prefs: { [PREFS_KEY]: next } }).catch(() => {});
      } catch { /* ignore */ }
    },
    [gateway, user],
  );

  const createFolder = useCallback(
    (name: string, assignSessionKey?: string, parentId?: string | null): string | null => {
      const clean = name.trim().slice(0, 60);
      if (!clean) return null;
      const id = newId();
      // Create + assign in ONE persist. As two back-to-back calls they both read
      // the same stale `state` closure and the second clobbers the first: the
      // folder is dropped and the chat is left pointing at a folder that no
      // longer exists, so it vanishes from the list entirely.
      const parent = parentId && state.folders.some((f) => f.id === parentId) ? parentId : null;
      const assign = assignSessionKey ? { ...state.assign, [assignSessionKey]: id } : state.assign;
      persist({ folders: [...state.folders, { id, name: clean, parentId: parent }], assign });
      return id;
    },
    [state, persist],
  );

  const renameFolder = useCallback(
    (id: string, name: string) => {
      const clean = name.trim().slice(0, 60);
      if (!clean) return;
      persist({ ...state, folders: state.folders.map((f) => (f.id === id ? { ...f, name: clean } : f)) });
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

  const assignChat = useCallback(
    (sessionKey: string, folderId: string | null) => {
      const assign = { ...state.assign };
      if (!folderId) delete assign[sessionKey];
      else assign[sessionKey] = folderId;
      persist({ ...state, assign });
    },
    [state, persist],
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

  return { ...state, createFolder, renameFolder, deleteFolder, toggleCollapsed, assignChat, moveFolder, folderOf };
}
