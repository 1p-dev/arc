import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { GripHorizontal, X } from "lucide-react";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { useNotes, type NoteEntry, type StickerEntry } from "@/contexts/NotesContext";

interface NoteStickerProps {
  sticker: StickerEntry;
  note: NoteEntry;
}

const MIN_W = 220;
const MIN_H = 200;
const Z_BASE = 30;

export function NoteSticker({ sticker, note }: NoteStickerProps) {
  const {
    saveNote,
    unpinSticker,
    moveSticker,
    resizeSticker,
    bringStickerToFront,
  } = useNotes();

  // Local position/size during drag; pushed to global state on pointerup so
  // we don't thrash the React tree on every move.
  const [pos, setPos] = useState({ x: sticker.x, y: sticker.y });
  const [size, setSize] = useState({ w: sticker.w, h: sticker.h });

  // Sync from props when external state changes (e.g. window resize clamp).
  useEffect(() => { setPos({ x: sticker.x, y: sticker.y }); }, [sticker.x, sticker.y]);
  useEffect(() => { setSize({ w: sticker.w, h: sticker.h }); }, [sticker.w, sticker.h]);

  const dragRef = useRef<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);
  const resizeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startW: number;
    startH: number;
  } | null>(null);

  // Drag handlers -----------------------------------------------------------

  const handleHeaderPointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      bringStickerToFront(note.id);
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        pointerId: e.pointerId,
        offsetX: e.clientX - pos.x,
        offsetY: e.clientY - pos.y,
      };
    },
    [bringStickerToFront, note.id, pos.x, pos.y],
  );

  const handleHeaderPointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      const newX = e.clientX - d.offsetX;
      const newY = e.clientY - d.offsetY;
      const maxX = window.innerWidth - size.w - 4;
      const maxY = window.innerHeight - 36;
      setPos({
        x: Math.min(Math.max(4, newX), maxX),
        y: Math.min(Math.max(4, newY), maxY),
      });
    },
    [size.w],
  );

  const handleHeaderPointerUp = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      dragRef.current = null;
      moveSticker(note.id, pos.x, pos.y);
    },
    [moveSticker, note.id, pos.x, pos.y],
  );

  // Resize handlers ---------------------------------------------------------

  const handleResizePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      bringStickerToFront(note.id);
      e.currentTarget.setPointerCapture(e.pointerId);
      resizeRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startW: size.w,
        startH: size.h,
      };
    },
    [bringStickerToFront, note.id, size.w, size.h],
  );

  const handleResizePointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const r = resizeRef.current;
      if (!r || r.pointerId !== e.pointerId) return;
      const dx = e.clientX - r.startX;
      const dy = e.clientY - r.startY;
      const maxW = window.innerWidth - pos.x - 4;
      const maxH = window.innerHeight - pos.y - 4;
      setSize({
        w: Math.min(Math.max(MIN_W, r.startW + dx), maxW),
        h: Math.min(Math.max(MIN_H, r.startH + dy), maxH),
      });
    },
    [pos.x, pos.y],
  );

  const handleResizePointerUp = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const r = resizeRef.current;
      if (!r || r.pointerId !== e.pointerId) return;
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      resizeRef.current = null;
      resizeSticker(note.id, size.w, size.h);
    },
    [resizeSticker, note.id, size.w, size.h],
  );

  // Auto-save with debounce -------------------------------------------------

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<string | null>(null);
  const noteIdRef = useRef(note.id);
  noteIdRef.current = note.id;

  // Flush pending edits when the sticker is unmounted (closed/unpinned).
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (pendingRef.current !== null) {
        const value = pendingRef.current;
        pendingRef.current = null;
        void saveNote(noteIdRef.current, value);
      }
    };
  }, [saveNote]);

  const handleChange = useCallback(
    (md: string) => {
      pendingRef.current = md;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        const v = pendingRef.current ?? "";
        pendingRef.current = null;
        void saveNote(noteIdRef.current, v);
      }, 500);
    },
    [saveNote],
  );

  return (
    <div
      onPointerDownCapture={() => bringStickerToFront(note.id)}
      style={{
        position: "fixed",
        left: pos.x,
        top: pos.y,
        width: size.w,
        height: size.h,
        zIndex: Z_BASE + sticker.z,
      }}
      className="bg-yellow-100 text-gray-900 rounded-md shadow-xl border border-yellow-300/80 flex flex-col overflow-hidden"
    >
      <div
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
        onPointerCancel={handleHeaderPointerUp}
        className="flex items-center gap-1 px-2 h-7 cursor-grab active:cursor-grabbing bg-yellow-200/70 border-b border-yellow-300/70 shrink-0 touch-none select-none"
      >
        <GripHorizontal className="w-3.5 h-3.5 text-yellow-900/70" />
        <div className="flex-1" />
        <button
          onClick={(e) => { e.stopPropagation(); unpinSticker(note.id); }}
          onPointerDown={(e) => e.stopPropagation()}
          className="flex items-center justify-center w-5 h-5 rounded hover:bg-yellow-300/80 transition-colors"
          title="Close (note stays in Notes)"
        >
          <X className="w-3 h-3 text-yellow-900" />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-2 scrollbar-thin">
        <MarkdownEditor
          value={note.content}
          readOnly={false}
          onChange={handleChange}
          placeholder="Write..."
          className="prose prose-sm max-w-none focus:outline-none min-h-full text-sm text-gray-900"
        />
      </div>
      <div
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={handleResizePointerUp}
        onPointerCancel={handleResizePointerUp}
        className="absolute bottom-0 right-0 w-3.5 h-3.5 cursor-nwse-resize touch-none"
        style={{
          background:
            "linear-gradient(135deg, transparent 50%, rgba(120, 100, 0, 0.45) 50%)",
        }}
      />
    </div>
  );
}
