/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * The band's controls slot (planning/panels ruling 7): the one interface a tab
 * kind uses to put its controls on the band. A pane renders its own buttons,
 * with its own handlers and menus, and this portals them into the slot of the
 * visible tab, so the controls live on the band and nothing floats over the
 * preview (B5). A tab that is not visible gets no slot and renders nothing.
 *
 * `undefined` means the pane is not inside the panels host (the Easy Rider
 * viewer window, the old single-slot pane), where it keeps its own pill.
 */
const PanelControlsSlotContext = createContext<HTMLElement | null | undefined>(undefined);

export function PanelControlsSlotProvider({ slot, children }: { slot: HTMLElement | null; children: ReactNode }) {
  return <PanelControlsSlotContext.Provider value={slot}>{children}</PanelControlsSlotContext.Provider>;
}

/** `undefined` outside the host; `null` inside it while this tab is not visible; the slot element when it is. */
export function usePanelControlsSlot(): HTMLElement | null | undefined {
  return useContext(PanelControlsSlotContext);
}

/** Render a pane's controls into the band when it has a slot. */
export function PanelBandControls({ slot, children }: { slot: HTMLElement | null; children: ReactNode }) {
  return slot ? createPortal(<div className="flex items-center gap-1">{children}</div>, slot) : null;
}

/** The band's round icon buttons: 32px, the muted glyph, the Hover tone (the corner's and the pill's look). */
export const PANEL_BAND_BUTTON =
  "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full [corner-shape:round] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 aria-expanded:bg-accent aria-expanded:text-foreground";
