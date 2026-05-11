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
  isEffectivelyEmpty,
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
  const vw = window.innerWidth || 1920;
  const vh = window.innerHeight || 1080;
  try {
    const raw = window.localStorage.getItem(STICKERS_LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: StickerEntry[] = [];
    for (const s of parsed) {
      if (!s || typeof s !== "object") continue;
      if (typeof s.noteId !== "string") continue;
      if (typeof s.w !== "number" || typeof s.h !== "number") continue;
      if (typeof s.z !== "number") continue;
      // Canonical position is xPct/yPct. If absent (legacy entries that
      // stored only pixels), derive percentages from the current viewport
      // — best-effort, but keeps positions sane.
      const hasPct =
        typeof s.xPct === "number" && typeof s.yPct === "number";
      const xPct = hasPct ? s.xPct : (typeof s.x === "number" ? s.x / vw : 0.5);
      const yPct = hasPct ? s.yPct : (typeof s.y === "number" ? s.y / vh : 0.3);
      // ALWAYS rederive pixel x/y from canonical xPct/yPct against the
      // CURRENT viewport. Stored x/y is from whatever viewport was active
      // at save time and is stale on reload (different monitor / size).
      // Clamp visually so stickers stay on-screen.
      const maxX = Math.max(4, vw - s.w - 4);
      const maxY = Math.max(4, vh - 36);
      const x = Math.min(Math.max(4, xPct * vw), maxX);
      const y = Math.min(Math.max(4, yPct * vh), maxY);
      out.push({ noteId: s.noteId, x, y, xPct, yPct, w: s.w, h: s.h, z: s.z });
    }
    return out;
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
  const vw = window.innerWidth || 1920;
  const vh = window.innerHeight || 1080;
  try {
    const raw = window.localStorage.getItem(STICKER_POSITIONS_LS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, StickerLayout> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const r = v as Partial<StickerLayout> & { x?: number; y?: number };
      if (typeof r.w !== "number" || typeof r.h !== "number") continue;
      const xPct =
        typeof r.xPct === "number"
          ? r.xPct
          : typeof r.x === "number"
          ? r.x / vw
          : 0.5;
      const yPct =
        typeof r.yPct === "number"
          ? r.yPct
          : typeof r.y === "number"
          ? r.y / vh
          : 0.3;
      out[k] = { xPct, yPct, w: r.w, h: r.h };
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
      if (!isEffectivelyEmpty(content)) return false;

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
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn("[Notes] deleteIfEmpty server delete failed", { id, err });
      }
      setTimeout(() => silentlyDeletedRef.current.delete(id), 3000);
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

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const w = 320;
      const h = 360;
      const maxZ = current.reduce((acc, s) => Math.max(acc, s.z), 0);

      const remembered = positionsRef.current[id];
      if (remembered) {
        const clampedW = Math.min(remembered.w, Math.max(220, vw - 8));
        const clampedH = Math.min(remembered.h, Math.max(200, vh - 8));
        const x = Math.min(
          Math.max(4, remembered.xPct * vw),
          Math.max(4, vw - clampedW - 4),
        );
        const y = Math.min(
          Math.max(4, remembered.yPct * vh),
          Math.max(4, vh - 36),
        );
        return [
          ...current,
          {
            noteId: id,
            x,
            y,
            xPct: remembered.xPct,
            yPct: remembered.yPct,
            w: clampedW,
            h: clampedH,
            z: maxZ + 1,
          },
        ];
      }

      // Pop the new sticker out from whichever side the corner peek is on
      // (user preference, persisted under "agency-agent:notes:corner-side").
      // Cascade subsequent stickers diagonally so they don't stack exactly.
      const offset = current.length * 28;
      let cornerSide: "left" | "right" = "right";
      try {
        const raw = window.localStorage.getItem("agency-agent:notes:corner-side");
        if (raw === "left" || raw === "right") cornerSide = raw;
      } catch { /* ignore */ }
      const baseX = cornerSide === "right"
        ? Math.max(40, vw - w - 80 - offset)
        : Math.max(40, 80 + offset);
      const baseY = Math.max(40, Math.floor(vh / 2) - Math.floor(h / 2) + offset);
      return [
        ...current,
        {
          noteId: id,
          x: baseX,
          y: baseY,
          xPct: vw > 0 ? baseX / vw : 0.5,
          yPct: vh > 0 ? baseY / vh : 0.3,
          w,
          h,
          z: maxZ + 1,
        },
      ];
    });
    return success;
  }, []);

  const unpinSticker = useCallback((id: string) => {
    const sticker = openStickersRef.current.find((s) => s.noteId === id);
    if (sticker) {
      positionsRef.current[id] = {
        xPct: sticker.xPct,
        yPct: sticker.yPct,
        w: sticker.w,
        h: sticker.h,
      };
      persistPositions();
    }
    setOpenStickers((current) => current.filter((s) => s.noteId !== id));
  }, [persistPositions]);

  const moveSticker = useCallback((id: string, x: number, y: number) => {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const xPct = x / vw;
    const yPct = y / vh;
    setOpenStickers((current) =>
      current.map((s) =>
        s.noteId === id ? { ...s, x, y, xPct, yPct } : s,
      ),
    );
    const layout = positionsRef.current[id];
    if (layout) {
      positionsRef.current[id] = { ...layout, xPct, yPct };
    } else {
      const cur = openStickersRef.current.find((s) => s.noteId === id);
      if (cur) positionsRef.current[id] = { xPct, yPct, w: cur.w, h: cur.h };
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
      if (cur) {
        positionsRef.current[id] = {
          xPct: cur.xPct,
          yPct: cur.yPct,
          w,
          h,
        };
      }
    }
    persistPositions();
  }, [persistPositions]);

  const applyViewport = useCallback(() => {
    if (typeof window === "undefined") return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    setOpenStickers((curr) => {
      let mutated = false;
      const next = curr.map((s) => {
        const maxW = Math.max(220, vw - 8);
        const maxH = Math.max(200, vh - 8);
        const w = Math.min(s.w, maxW);
        const h = Math.min(s.h, maxH);
        const maxX = Math.max(4, vw - w - 4);
        const maxY = Math.max(4, vh - 36);
        const x = Math.min(Math.max(4, s.xPct * vw), maxX);
        const y = Math.min(Math.max(4, s.yPct * vh), maxY);
        if (x === s.x && y === s.y && w === s.w && h === s.h) return s;
        mutated = true;
        // IMPORTANT: keep xPct / yPct untouched. The clamp to current
        // viewport bounds is a *render* concern; the user's canonical
        // position must survive shrink-then-expand cycles.
        return { ...s, x, y, w, h };
      });
      return mutated ? next : curr;
    });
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
    applyViewport,
    bringStickerToFront,
  };

  return <NotesContext.Provider value={value}>{children}</NotesContext.Provider>;
}
