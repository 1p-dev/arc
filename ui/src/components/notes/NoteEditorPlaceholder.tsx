import type { CSSProperties } from "react";
import type { StickerEntry } from "@/contexts/useNotes";
import { cn } from "@/lib/utils";
import { STICKER_FRAME_CLASS, STICKER_TOOLBAR_CLASS, STICKER_Z_BASE } from "./sticker-frame";

/**
 * What a notes surface shows while its editor chunk loads (`editor-chunks.ts`):
 * the surface's frame with an empty toolbar strip and body, so nothing moves
 * when the editor arrives, and an accessible loading status.
 */
export function NoteEditorPlaceholder({
  toolbarClassName,
  bodyClassName,
  className,
  style,
}: {
  toolbarClassName: string;
  bodyClassName?: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div role="status" aria-label="Loading note" className={cn("flex flex-col", className)} style={style}>
      <div aria-hidden className={toolbarClassName} />
      <div aria-hidden className={bodyClassName} />
    </div>
  );
}

/** A sticker's frame at the sticker's own place and size. */
export function StickerPlaceholder({ sticker }: { sticker: StickerEntry }) {
  return (
    <NoteEditorPlaceholder
      className={STICKER_FRAME_CLASS}
      style={{
        position: "fixed",
        left: sticker.x,
        top: sticker.y,
        width: sticker.w,
        height: sticker.h,
        zIndex: STICKER_Z_BASE + sticker.z,
      }}
      // The real strip's height: py-1 around its 24 px close button.
      toolbarClassName={cn("h-8", STICKER_TOOLBAR_CLASS)}
      bodyClassName="flex-1"
    />
  );
}
