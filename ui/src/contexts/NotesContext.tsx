import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import {
  deleteNote as apiDeleteNote,
  ensureNotesWorkspace,
  listNotes,
  notePreview,
  newNoteId,
  readNote,
  writeNote,
  type NoteMeta,
} from "@/lib/notes-api";
import {
  NOTES_STICKER_LIMIT,
  NotesContext,
  type NoteEntry,
  type NotesContextValue,
  type StickerEntry,
  type StickerLayout,
} from "./useNotes";

// Generate a noteId on the client and write an empty file for it. Empty
// notes are silently dropped at close time (see deleteIfEmpty).
async function apiCreateEmptyNote(
  gw: ReturnType<typeof useGateway>,
  workspaceId: string,
): Promise<{ id: string; modifiedAt: string }> {
  const id = newNoteId();
  const result = await writeNote(gw, workspaceId, id, "");
  return { id, modifiedAt: result.modifiedAt };
}

// Grace window before the deferred server delete fires. Slightly longer than
// the toast duration (5s) so a last-moment Undo click can still find the
// pending entry.
const DELETE_GRACE_MS = 6000;
const STICKERS_LS_KEY = "agency-agent:notes:open-stickers";
const STICKER_POSITIONS_LS_KEY = "agency-agent:notes:sticker-positions";
// Cached content for currently-pinned notes only. Lets stickers render
// instantly on reload (with last-known content) before the gateway refresh
// returns. Notes that are not on the desk aren't cached -- the popover loads
// them lazily from the gateway.
const ACTIVE_NOTES_CACHE_LS_KEY = "agency-agent:notes:active-cache";

function readStickersFromStorage(): StickerEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STICKERS_LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is StickerEntry =>
        s &&
        typeof s.noteId === "string" &&
        typeof s.x === "number" &&
        typeof s.y === "number" &&
        typeof s.w === "number" &&
        typeof s.h === "number" &&
        typeof s.z === "number",
    );
  } catch {
    return [];
  }
}

function writeStickersToStorage(stickers: StickerEntry[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STICKERS_LS_KEY, JSON.stringify(stickers));
  } catch {
    // ignore quota errors
  }
}

function readPositionsFromStorage(): Record<string, StickerLayout> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STICKER_POSITIONS_LS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, StickerLayout> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as StickerLayout).x === "number" &&
        typeof (v as StickerLayout).y === "number" &&
        typeof (v as StickerLayout).w === "number" &&
        typeof (v as StickerLayout).h === "number"
      ) {
        out[k] = v as StickerLayout;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePositionsToStorage(map: Record<string, StickerLayout>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STICKER_POSITIONS_LS_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

function readActiveNotesFromStorage(): Map<string, NoteEntry> {
  if (typeof window === "undefined") return new Map();
  try {
    const raw = window.localStorage.getItem(ACTIVE_NOTES_CACHE_LS_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return new Map();
    const map = new Map<string, NoteEntry>();
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as NoteEntry).id === "string" &&
        typeof (v as NoteEntry).modifiedAt === "string" &&
        typeof (v as NoteEntry).content === "string"
      ) {
        const n = v as NoteEntry;
        map.set(k, {
          id: n.id,
          modifiedAt: n.modifiedAt,
          size: typeof n.size === "number" ? n.size : 0,
          content: n.content,
          preview: n.preview ?? notePreview(n.content),
        });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function writeActiveNotesToStorage(map: Map<string, NoteEntry>): void {
  if (typeof window === "undefined") return;
  try {
    const obj: Record<string, NoteEntry> = {};
    for (const [k, v] of map.entries()) obj[k] = v;
    window.localStorage.setItem(ACTIVE_NOTES_CACHE_LS_KEY, JSON.stringify(obj));
  } catch {
    // ignore quota errors
  }
}

function sortByMtimeDesc(a: NoteEntry, b: NoteEntry): number {
  return b.modifiedAt.localeCompare(a.modifiedAt);
}

export function NotesProvider({ children }: { children: ReactNode }) {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [notesById, setNotesById] = useState<Map<string, NoteEntry>>(() =>
    readActiveNotesFromStorage(),
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openStickers, setOpenStickers] = useState<StickerEntry[]>(() =>
    readStickersFromStorage(),
  );

  const pendingDeletesRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; snapshot: NoteEntry }>>(
    new Map(),
  );
  const silentlyDeletedRef = useRef<Set<string>>(new Set());

  const workspaceIdRef = useRef<string | null>(null);
  useEffect(() => { workspaceIdRef.current = workspaceId; }, [workspaceId]);

  const notesByIdRef = useRef<Map<string, NoteEntry>>(notesById);
  useEffect(() => { notesByIdRef.current = notesById; }, [notesById]);

  const openStickersRef = useRef<StickerEntry[]>(openStickers);
  useEffect(() => { openStickersRef.current = openStickers; }, [openStickers]);

  const positionsRef = useRef<Record<string, StickerLayout>>(
    readPositionsFromStorage(),
  );
  const persistPositions = useCallback(() => {
    writePositionsToStorage(positionsRef.current);
  }, []);

  useEffect(() => {
    writeStickersToStorage(openStickers);
  }, [openStickers]);

  useEffect(() => {
    if (openStickers.length === 0) {
      try { window.localStorage.removeItem(ACTIVE_NOTES_CACHE_LS_KEY); } catch { /* ignore */ }
      return;
    }
    const pinnedIds = new Set(openStickers.map((s) => s.noteId));
    const subset = new Map<string, NoteEntry>();
    for (const [id, note] of notesById.entries()) {
      if (pinnedIds.has(id)) subset.set(id, note);
    }
    writeActiveNotesToStorage(subset);
  }, [notesById, openStickers]);

  useEffect(() => {
    if (status !== "connected") return;
    if (workspaceIdRef.current) return;
    let cancelled = false;
    void (async () => {
      try {
        const id = await ensureNotesWorkspace(gw);
        if (cancelled) return;
        setWorkspaceId(id);
      } catch (err) {
        if (cancelled) return;
        setError((err as Error).message);
      }
    })();
    return () => { cancelled = true; };
  }, [status, gw]);

  const refresh = useCallback(async () => {
    const wsId = workspaceIdRef.current;
    if (!wsId) return;
    setLoading(true);
    try {
      const metas: NoteMeta[] = await listNotes(gw, wsId);
      const cache = notesByIdRef.current;
      const entries = await Promise.all(
        metas.map(async (m) => {
          const cached = cache.get(m.id);
          if (cached && cached.modifiedAt === m.modifiedAt) {
            return cached;
          }
          let content = "";
          try {
            content = await readNote(gw, wsId, m.id);
          } catch {
            content = cached?.content ?? "";
          }
          return {
            id: m.id,
            modifiedAt: m.modifiedAt,
            size: m.size,
            content,
            preview: notePreview(content),
          } satisfies NoteEntry;
        }),
      );
      const pendingIds = new Set(pendingDeletesRef.current.keys());
      const silentIds = silentlyDeletedRef.current;
      const next = new Map<string, NoteEntry>();
      for (const e of entries) {
        if (pendingIds.has(e.id)) continue;
        if (silentIds.has(e.id)) continue;
        next.set(e.id, e);
      }
      setNotesById(next);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [gw]);

  useEffect(() => {
    if (!workspaceId) return;
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refresh();
    }, 250);
  }, [refresh]);

  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (event.type !== "workspace.files.updated") return;
        if (!workspaceIdRef.current) return;
        if (event.workspaceId !== workspaceIdRef.current) return;
        scheduleRefresh();
      },
      [scheduleRefresh],
    ),
  );

  const getContent = useCallback(
    async (id: string): Promise<string> => {
      const wsId = workspaceIdRef.current;
      if (!wsId) return "";
      const cached = notesByIdRef.current.get(id);
      if (cached) return cached.content;
      try {
        return await readNote(gw, wsId, id);
      } catch {
        return "";
      }
    },
    [gw],
  );

  const createNote = useCallback(async (): Promise<string | null> => {
    const wsId = workspaceIdRef.current;
    if (!wsId) return null;
    try {
      const { id, modifiedAt } = await apiCreateEmptyNote(gw, wsId);
      const entry: NoteEntry = {
        id,
        modifiedAt,
        size: 0,
        content: "",
        preview: { first: "", second: "" },
      };
      setNotesById((m) => {
        const next = new Map(m);
        next.set(id, entry);
        return next;
      });
      return id;
    } catch (err) {
      setError((err as Error).message);
      return null;
    }
  }, [gw]);

  const saveNote = useCallback(
    async (id: string, markdown: string) => {
      const wsId = workspaceIdRef.current;
      if (!wsId) return;
      setNotesById((m) => {
        const prev = m.get(id);
        const next = new Map(m);
        next.set(id, {
          id,
          modifiedAt: prev?.modifiedAt ?? new Date().toISOString(),
          size: markdown.length,
          content: markdown,
          preview: notePreview(markdown),
        });
        return next;
      });
      try {
        const { modifiedAt } = await writeNote(gw, wsId, id, markdown);
        setNotesById((m) => {
          const cur = m.get(id);
          if (!cur) return m;
          const next = new Map(m);
          next.set(id, { ...cur, modifiedAt });
          return next;
        });
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [gw],
  );

  const deleteNote = useCallback((id: string) => {
    const wsId = workspaceIdRef.current;
    if (!wsId) return;
    const snapshot = notesByIdRef.current.get(id);
    if (!snapshot) return;

    const prior = pendingDeletesRef.current.get(id);
    if (prior) clearTimeout(prior.timer);

    setNotesById((m) => {
      const next = new Map(m);
      next.delete(id);
      return next;
    });
    setOpenStickers((s) => s.filter((st) => st.noteId !== id));

    const timer = setTimeout(async () => {
      pendingDeletesRef.current.delete(id);
      try {
        await apiDeleteNote(gw, wsId, id);
      } catch (err) {
        setNotesById((m) => {
          const next = new Map(m);
          next.set(id, snapshot);
          return next;
        });
        setError((err as Error).message);
      }
    }, DELETE_GRACE_MS);

    pendingDeletesRef.current.set(id, { timer, snapshot });
  }, [gw]);

  const undoDelete = useCallback((id: string): boolean => {
    const pending = pendingDeletesRef.current.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    pendingDeletesRef.current.delete(id);
    setNotesById((m) => {
      const next = new Map(m);
      next.set(id, pending.snapshot);
      return next;
    });
    return true;
  }, []);

  const deleteIfEmpty = useCallback(
    async (id: string, expectedContent?: string): Promise<boolean> => {
      const wsId = workspaceIdRef.current;
      if (!wsId) return false;

      let content: string;
      if (expectedContent !== undefined) {
        content = expectedContent;
      } else {
        const note = notesByIdRef.current.get(id);
        if (!note) return false;
        content = note.content;
      }
      if (content.trim().length > 0) return false;

      silentlyDeletedRef.current.add(id);

      setNotesById((m) => {
        if (!m.has(id)) return m;
        const next = new Map(m);
        next.delete(id);
        return next;
      });
      setOpenStickers((s) => s.filter((st) => st.noteId !== id));

      try {
        await apiDeleteNote(gw, wsId, id);
      } catch {
        // best-effort
      } finally {
        silentlyDeletedRef.current.delete(id);
      }
      return true;
    },
    [gw],
  );

  const isPinned = useCallback(
    (id: string) => openStickers.some((s) => s.noteId === id),
    [openStickers],
  );

  const pinSticker = useCallback((id: string): boolean => {
    let success = true;
    setOpenStickers((current) => {
      if (current.some((s) => s.noteId === id)) return current;
      if (current.length >= NOTES_STICKER_LIMIT) {
        success = false;
        return current;
      }

      const w = 320;
      const h = 360;
      const maxZ = current.reduce((acc, s) => Math.max(acc, s.z), 0);

      const remembered = positionsRef.current[id];
      if (remembered) {
        const clampedW = Math.min(remembered.w, Math.max(220, window.innerWidth - 8));
        const clampedH = Math.min(remembered.h, Math.max(200, window.innerHeight - 8));
        const maxX = Math.max(4, window.innerWidth - clampedW - 4);
        const maxY = Math.max(4, window.innerHeight - 36);
        const x = Math.min(Math.max(4, remembered.x), maxX);
        const y = Math.min(Math.max(4, remembered.y), maxY);
        return [
          ...current,
          { noteId: id, x, y, w: clampedW, h: clampedH, z: maxZ + 1 },
        ];
      }

      const offset = current.length * 28;
      const baseX = Math.max(40, window.innerWidth - w - 80 - offset);
      const baseY = Math.max(
        40,
        Math.floor(window.innerHeight / 2) - Math.floor(h / 2) + offset,
      );
      return [...current, { noteId: id, x: baseX, y: baseY, w, h, z: maxZ + 1 }];
    });
    return success;
  }, []);

  const unpinSticker = useCallback((id: string) => {
    const sticker = openStickersRef.current.find((s) => s.noteId === id);
    if (sticker) {
      positionsRef.current[id] = {
        x: sticker.x,
        y: sticker.y,
        w: sticker.w,
        h: sticker.h,
      };
      persistPositions();
    }
    setOpenStickers((current) => current.filter((s) => s.noteId !== id));
  }, [persistPositions]);

  const moveSticker = useCallback((id: string, x: number, y: number) => {
    setOpenStickers((current) =>
      current.map((s) => (s.noteId === id ? { ...s, x, y } : s)),
    );
    const layout = positionsRef.current[id];
    if (layout) {
      positionsRef.current[id] = { ...layout, x, y };
    } else {
      const cur = openStickersRef.current.find((s) => s.noteId === id);
      if (cur) positionsRef.current[id] = { x, y, w: cur.w, h: cur.h };
    }
    persistPositions();
  }, [persistPositions]);

  const resizeSticker = useCallback((id: string, w: number, h: number) => {
    setOpenStickers((current) =>
      current.map((s) => (s.noteId === id ? { ...s, w, h } : s)),
    );
    const layout = positionsRef.current[id];
    if (layout) {
      positionsRef.current[id] = { ...layout, w, h };
    } else {
      const cur = openStickersRef.current.find((s) => s.noteId === id);
      if (cur) positionsRef.current[id] = { x: cur.x, y: cur.y, w, h };
    }
    persistPositions();
  }, [persistPositions]);

  const bringStickerToFront = useCallback((id: string) => {
    setOpenStickers((current) => {
      const target = current.find((s) => s.noteId === id);
      if (!target) return current;
      const maxZ = current.reduce((acc, s) => Math.max(acc, s.z), 0);
      if (target.z === maxZ) return current;
      return current.map((s) => (s.noteId === id ? { ...s, z: maxZ + 1 } : s));
    });
  }, []);

  const notes = useMemo(() => {
    return Array.from(notesById.values()).sort(sortByMtimeDesc);
  }, [notesById]);

  useEffect(() => {
    if (openStickers.length === 0) return;
    const missing = openStickers.filter((s) => !notesById.has(s.noteId));
    if (missing.length === 0) return;
    setOpenStickers((current) =>
      current.filter((s) => notesById.has(s.noteId)),
    );
  }, [notesById, openStickers]);

  const value: NotesContextValue = {
    ready: workspaceId !== null,
    workspaceId,
    loading,
    error,
    notes,
    refresh,
    getContent,
    createNote,
    saveNote,
    deleteNote,
    undoDelete,
    deleteIfEmpty,
    openStickers,
    isPinned,
    pinSticker,
    unpinSticker,
    moveSticker,
    resizeSticker,
    bringStickerToFront,
  };

  return <NotesContext.Provider value={value}>{children}</NotesContext.Provider>;
}
