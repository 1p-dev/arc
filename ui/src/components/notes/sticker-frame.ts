/**
 * A sticker's frame, shared by the sticker and the placeholder that stands in
 * for it while the editor chunk loads (`editor-chunks.ts`), so the two cannot
 * drift apart. This module must stay light: it is on the first load.
 */
export const STICKER_Z_BASE = 30;

export const STICKER_FRAME_CLASS =
  "bg-yellow-50 text-gray-900 rounded-xl shadow-xl border border-yellow-200/70 flex flex-col overflow-hidden";

/** The toolbar strip's colours; the sticker adds its controls and drag-handle behaviour. */
export const STICKER_TOOLBAR_CLASS = "bg-yellow-100/70 border-b border-yellow-200/60 shrink-0";
