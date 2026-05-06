import { useEffect } from "react";
import { createPortal } from "react-dom";
import { useNotes } from "@/contexts/NotesContext";
import { NoteSticker } from "./NoteSticker";
import { useStickerCapable } from "./useStickerCapable";

export function StickyLayer() {
  const { openStickers, notes, moveSticker, resizeSticker } = useNotes();
  const stickerCapable = useStickerCapable();

  // Clamp sticker positions/sizes back into the viewport when the window
  // shrinks. We accept a stale sticker for one tick to avoid lag.
  useEffect(() => {
    if (!stickerCapable) return;
    const handler = () => {
      for (const s of openStickers) {
        const maxW = Math.max(220, window.innerWidth - 8);
        const maxH = Math.max(200, window.innerHeight - 8);
        const newW = Math.min(s.w, maxW);
        const newH = Math.min(s.h, maxH);
        const maxX = window.innerWidth - newW - 4;
        const maxY = window.innerHeight - 36;
        const newX = Math.min(Math.max(4, s.x), Math.max(4, maxX));
        const newY = Math.min(Math.max(4, s.y), Math.max(4, maxY));
        if (newW !== s.w || newH !== s.h) resizeSticker(s.noteId, newW, newH);
        if (newX !== s.x || newY !== s.y) moveSticker(s.noteId, newX, newY);
      }
    };
    window.addEventListener("resize", handler);
    return () => window.removeEventListener("resize", handler);
  }, [openStickers, stickerCapable, moveSticker, resizeSticker]);

  if (!stickerCapable) return null;
  if (openStickers.length === 0) return null;
  if (typeof document === "undefined") return null;

  return createPortal(
    <>
      {openStickers.map((s) => {
        const note = notes.find((n) => n.id === s.noteId);
        if (!note) return null;
        return <NoteSticker key={s.noteId} sticker={s} note={note} />;
      })}
    </>,
    document.body,
  );
}
