import { Suspense, useEffect } from "react";
import { createPortal } from "react-dom";
import { useNotes } from "@/contexts/useNotes";
import { LazyNoteSticker } from "./editor-chunks";
import { StickerPlaceholder } from "./NoteEditorPlaceholder";
import { useStickerCapable } from "./useStickerCapable";

export function StickyLayer() {
  const { openStickers, notes, applyViewport } = useNotes();
  const stickerCapable = useStickerCapable();

  // On window resize / monitor change: re-derive every sticker's pixel
  // position from its canonical xPct/yPct for the new viewport. Pure render
  // adjustment -- the user's canonical position is preserved, so when the
  // window grows back the sticker returns to the same relative spot.
  useEffect(() => {
    if (!stickerCapable) return;
    const handler = () => applyViewport();
    window.addEventListener("resize", handler);
    return () => window.removeEventListener("resize", handler);
  }, [stickerCapable, applyViewport]);

  if (!stickerCapable) return null;
  if (openStickers.length === 0) return null;
  if (typeof document === "undefined") return null;

  return createPortal(
    <>
      {openStickers.map((s) => {
        const note = notes.find((n) => n.id === s.noteId);
        if (!note) return null;
        return (
          <Suspense key={s.noteId} fallback={<StickerPlaceholder sticker={s} />}>
            <LazyNoteSticker sticker={s} note={note} />
          </Suspense>
        );
      })}
    </>,
    document.body,
  );
}
