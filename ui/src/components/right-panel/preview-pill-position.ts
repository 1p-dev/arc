import { useState } from "react";

/**
 * Shared, persisted position for the draggable glass controls pill that floats
 * over the preview panes (FilePreviewPane + UrlPreviewPane). The operator drags
 * it once and it stays put -- globally per site (one localStorage key shared by
 * both panes and every page), NOT per page/session.
 *
 * Offsets are measured from the bottom-right of the preview area: `right` = px
 * from the right edge, `bottom` = px from the bottom. Only one preview pane is mounted at a
 * time, so each reads the saved position on mount; there's no need for live
 * cross-instance sync.
 */
const KEY = "player-one:preview-pill-pos:v2";

export interface PillPos {
  right: number;
  bottom: number;
}

export const DEFAULT_PILL_POS: PillPos = { right: 12, bottom: 12 };

export function loadPillPos(): PillPos {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_PILL_POS;
    const parsed = JSON.parse(raw) as Partial<PillPos> | null;
    if (parsed && typeof parsed.right === "number" && typeof parsed.bottom === "number") {
      return { right: parsed.right, bottom: parsed.bottom };
    }
  } catch {
    /* corrupt/unavailable storage -- fall back to default */
  }
  return DEFAULT_PILL_POS;
}

export function savePillPos(pos: PillPos): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(pos));
  } catch {
    /* storage unavailable (private mode/quota) -- position just won't persist */
  }
}

/**
 * Position state seeded from localStorage. Update `pos` live during a drag for
 * smooth movement; call `savePillPos(pos)` once on pointer-up to persist (avoids
 * hammering localStorage on every pointermove).
 */
export function usePillPosition(): [PillPos, React.Dispatch<React.SetStateAction<PillPos>>] {
  return useState<PillPos>(loadPillPos);
}
