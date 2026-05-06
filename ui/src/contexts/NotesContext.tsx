import {
  createContext,
  useCallback,
  useContext,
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

// Generate a noteId on the client and write empty content for it.
async function apiCreateEmptyNote(
  gw: ReturnType<typeof useGateway>,
  workspaceId: string,
): Promise<{ id: string; modifiedAt: string }> {
  const id = newNoteId();
  const result = await writeNote(gw, workspaceId, id, "");
  return { id, modifiedAt: result.modifiedAt };
}

export type StickerEntry = {
  noteId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
};

export type NoteEntry = {
  id: string;
  modifiedAt: string;
  size: number;
  content: string;
  preview: { first: string; second: string };
};

interface NotesContextValue {
  ready: boolean;
  workspaceId: string | null;
  loading: boolean;
  error: string | null;
  notes: NoteEntry[];
  refresh: () => Promise<void>;

  getContent: (id: string) => Promise<string>;
  createNote: () => Promise<string | null>;
  saveNote: (id: string, markdown: string) => Promise<void>;
  deleteNote: (id: string) => void;
  undoDelete: (id: string) => boolean;

  openStickers: StickerEntry[];
  isPinned: (id: string) => boolean;
  pinSticker: (id: string) => boolean;
  unpinSticker: (id: string) => void;
  moveSticker: (id: string, x: number, y: number) => void;
  resizeSticker: (id: string, w: number, h: number) => void;
  bringStickerToFront: (id: string) => void;
}

const STICKER_LIMIT = 5;
const DELETE_GRACE_MS = 5000;
const STICKERS_LS_KEY = "agency-agent:notes:open-stickers";

const NotesContext = createContext<NotesContextValue | null>(null);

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

function sortByMtimeDesc(a: NoteEntry, b: NoteEntry): number {
  return b.modifiedAt.localeCompare(a.modifiedAt);
}

export function NotesProvider({ children }: { children: ReactNode }) {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [notesById, setNotesById] = useState<Map<string, NoteEntry>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openStickers, setOpenStickers] = useState<StickerEntry[]>(() =>
    readStickersFromStorage(),
  );

  // Pending deletions: noteId -> timer + snapshot for undo.
  const pendingDeletesRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; snapshot: NoteEntry }>>(
    new Map(),
  );

  // Latest workspaceId for use inside async closures and event listeners.
  const workspaceIdRef = useRef<string | null>(null);
  useEffect(() => { workspaceIdRef.current = workspaceId; }, [workspaceId]);

  // Persist sticker list to localStorage whenever it changes.
  useEffect(() => {
    writeStickersToStorage(openStickers);
  }, [openStickers]);

  // -- Initial workspace setup -----------------------------------------------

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

  // -- Refresh: list metadata then fetch all content in parallel -------------

  const refresh = useCallback(async () => {
    const wsId = workspaceIdRef.current;
    if (!wsId) return;
    setLoading(true);
    try {
      const metas: NoteMeta[] = await listNotes(gw, wsId);
      // Fetch content in parallel; reuse cached content when mtime hasn't moved.
      const entries = await Promise.all(
        metas.map(async (m) => {
          const cached = notesById.get(m.id);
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
      // Skip notes that are pending deletion locally so they don't reappear.
      const pendingIds = new Set(pendingDeletesRef.current.keys());
      const next = new Map<string, NoteEntry>();
      for (const e of entries) {
        if (pendingIds.has(e.id)) continue;
        next.set(e.id, e);
      }
      setNotesById(next);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [gw, notesById]);

  // First refresh after workspace becomes ready.
  useEffect(() => {
    if (!workspaceId) return;
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  // -- Live sync: refresh on workspace.files.updated for the notes ws --------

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

  // -- CRUD ------------------------------------------------------------------

  const getContent = useCallback(
    async (id: string): Promise<string> => {
      const wsId = workspaceIdRef.current;
      if (!wsId) return "";
      const cached = notesById.get(id);
      if (cached) return cached.content;
      try {
        return await readNote(gw, wsId, id);
      } catch {
        return "";
      }
    },
    [gw, notesById],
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
      // Optimistic local update -- so previews and editors stay coherent
      // before the round-trip resolves.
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
    const snapshot = notesById.get(id);
    if (!snapshot) return;

    // Optimistic local removal.
    setNotesById((m) => {
      const next = new Map(m);
      next.delete(id);
      return next;
    });
    setOpenStickers((s) => s.filter((st) => st.noteId !== id));

    // Schedule the actual server delete after the grace window.
    const timer = setTimeout(async () => {
      pendingDeletesRef.current.delete(id);
      try {
        await apiDeleteNote(gw, wsId, id);
      } catch (err) {
        // If the server delete fails, restore the note locally.
        setNotesById((m) => {
          const next = new Map(m);
          next.set(id, snapshot);
          return next;
        });
        setError((err as Error).message);
      }
    }, DELETE_GRACE_MS);

    pendingDeletesRef.current.set(id, { timer, snapshot });
  }, [gw, notesById]);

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

  // -- Sticker management ----------------------------------------------------

  const isPinned = useCallback(
    (id: string) => openStickers.some((s) => s.noteId === id),
    [openStickers],
  );

  const pinSticker = useCallback((id: string): boolean => {
    let success = true;
    setOpenStickers((current) => {
      if (current.some((s) => s.noteId === id)) return current;
      if (current.length >= STICKER_LIMIT) {
        success = false;
        return current;
      }
      // New stickers appear "out from the corner toward the middle". Cascade
      // each subsequent sticker so they don't stack exactly.
      const w = 320;
      const h = 360;
      const offset = current.length * 28;
      const baseX = Math.max(40, window.innerWidth - w - 80 - offset);
      const baseY = Math.max(
        40,
        Math.floor(window.innerHeight / 2) - Math.floor(h / 2) + offset,
      );
      const maxZ = current.reduce((acc, s) => Math.max(acc, s.z), 0);
      return [...current, { noteId: id, x: baseX, y: baseY, w, h, z: maxZ + 1 }];
    });
    return success;
  }, []);

  const unpinSticker = useCallback((id: string) => {
    setOpenStickers((current) => current.filter((s) => s.noteId !== id));
  }, []);

  const moveSticker = useCallback((id: string, x: number, y: number) => {
    setOpenStickers((current) =>
      current.map((s) => (s.noteId === id ? { ...s, x, y } : s)),
    );
  }, []);

  const resizeSticker = useCallback((id: string, w: number, h: number) => {
    setOpenStickers((current) =>
      current.map((s) => (s.noteId === id ? { ...s, w, h } : s)),
    );
  }, []);

  const bringStickerToFront = useCallback((id: string) => {
    setOpenStickers((current) => {
      const target = current.find((s) => s.noteId === id);
      if (!target) return current;
      const maxZ = current.reduce((acc, s) => Math.max(acc, s.z), 0);
      if (target.z === maxZ) return current;
      return current.map((s) => (s.noteId === id ? { ...s, z: maxZ + 1 } : s));
    });
  }, []);

  // -- Final list (sorted) ---------------------------------------------------

  const notes = useMemo(() => {
    return Array.from(notesById.values()).sort(sortByMtimeDesc);
  }, [notesById]);

  // Drop stickers whose note no longer exists (e.g. deleted on another device).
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

export function useNotes(): NotesContextValue {
  const ctx = useContext(NotesContext);
  if (!ctx) {
    throw new Error("useNotes must be used within NotesProvider");
  }
  return ctx;
}

export const NOTES_STICKER_LIMIT = STICKER_LIMIT;
