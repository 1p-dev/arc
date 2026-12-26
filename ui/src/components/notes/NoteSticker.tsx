import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { GripVertical, X } from "lucide-react";
import {
  MarkdownEditorContent,
  MarkdownEditorRoot,
} from "@/components/MarkdownEditor";
import { isEffectivelyEmpty } from "@/lib/notes-api";
import { EditorBody } from "./EditorBody";
import { NotesToolbar } from "./NotesToolbar";
import { STICKER_FRAME_CLASS, STICKER_TOOLBAR_CLASS, STICKER_Z_BASE } from "./sticker-frame";
import { useNotes, type NoteEntry, type StickerEntry } from "@/contexts/useNotes";
import "./note-editor.css";

interface NoteStickerProps {
  sticker: StickerEntry;
  note: NoteEntry;
}

const MIN_W = 220;
const MIN_H = 200;

export function NoteSticker({ sticker, note }: NoteStickerProps) {
  const {
    saveNote,
    unpinSticker,
    moveSticker,
    resizeSticker,
    bringStickerToFront,
    deleteIfEmpty,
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
      // Don't start a drag when the user is clicking an interactive control
      // inside the toolbar (markdown buttons, close X, etc).
      const target = e.target as HTMLElement;
      if (target.closest("button, input, [role=\"button\"]")) return;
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

  // Latest content from props -- used by the unmount cleanup to know the
  // committed (last-saved) value without depending on async cache freshness.
  const contentRef = useRef(note.content);
  useEffect(() => { contentRef.current = note.content; }, [note.content]);

  // Refs to the latest saveNote / deleteIfEmpty so the unmount cleanup can
  // be registered with empty deps (= run only on real unmount, never on
  // intermediate re-renders where the callback identity might shift).
  const saveNoteRef = useRef(saveNote);
  saveNoteRef.current = saveNote;
  const deleteIfEmptyRef = useRef(deleteIfEmpty);
  deleteIfEmptyRef.current = deleteIfEmpty;

  // On tear-down: flush any pending save AND silently drop the note if it
  // ended up empty (covers "user popped open a fresh sticker, didn't type,
  // closed it" — we don't want orphan empty notes piling up).
  useEffect(() => {
    return () => {
      const id = noteIdRef.current;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const pending = pendingRef.current;
      pendingRef.current = null;

      const finalContent = pending !== null ? pending : contentRef.current;

      if (isEffectivelyEmpty(finalContent)) {
        void deleteIfEmptyRef.current(id, finalContent);
        return;
      }
      if (pending !== null) {
        void saveNoteRef.current(id, pending);
      }
    };
  }, []);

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
        zIndex: STICKER_Z_BASE + sticker.z,
      }}
      className={STICKER_FRAME_CLASS}
    >
      <MarkdownEditorRoot
        value={note.content}
        readOnly={false}
        onChange={handleChange}
      >
        {/* Floating toolbar: replaces the old window-style header. The whole
            row is the drag-handle (cursor-grab on empty space), but pointer
            events on individual buttons skip the drag (see handler). */}
        <div
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
          className={`${STICKER_TOOLBAR_CLASS} flex items-center gap-1 px-1.5 py-1 cursor-grab active:cursor-grabbing touch-none select-none`}
        >
          {/* Drag affordance: pinned to the left of the toolbar so it's
              always visible even when the markdown buttons overflow into
              their horizontal scroll area. */}
          <GripVertical
            aria-hidden
            className="shrink-0 w-3.5 h-3.5 text-yellow-800/55"
          />
          <div className="flex-1 min-w-0 overflow-x-auto scrollbar-none">
            <NotesToolbar />
          </div>
          <button
            onClick={(e) => { e.stopPropagation(); unpinSticker(note.id); }}
            onPointerDown={(e) => e.stopPropagation()}
            className="shrink-0 flex items-center justify-center w-6 h-6 rounded hover:bg-yellow-200/70 transition-colors"
            title="Close (note stays in Notes)"
          >
            <X className="w-3.5 h-3.5 text-yellow-800" />
          </button>
        </div>
        <EditorBody>
          <MarkdownEditorContent
            placeholder="Write..."
            className="note-editor prose prose-sm max-w-none focus:outline-none min-h-full px-3 py-2 text-sm text-gray-900"
          />
        </EditorBody>
      </MarkdownEditorRoot>
      <div
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={handleResizePointerUp}
        onPointerCancel={handleResizePointerUp}
        className="absolute bottom-0 right-0 p-1 cursor-nwse-resize touch-none flex items-end justify-end"
        title="Drag to resize"
      >
        {/* Triangle of dots: 1 / 2 / 3 from top-right to bottom row,
            concentrated in the corner like a stair-step grip. */}
        <svg
          aria-hidden
          viewBox="0 0 12 12"
          className="w-3 h-3 text-yellow-700/45"
        >
          <circle cx="10" cy="4" r="1" fill="currentColor" />
          <circle cx="7" cy="7" r="1" fill="currentColor" />
          <circle cx="10" cy="7" r="1" fill="currentColor" />
          <circle cx="4" cy="10" r="1" fill="currentColor" />
          <circle cx="7" cy="10" r="1" fill="currentColor" />
          <circle cx="10" cy="10" r="1" fill="currentColor" />
        </svg>
      </div>
    </div>
  );
}
