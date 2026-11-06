/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";

/**
 * The band's controls slot (private-repo/1p/plans/panels/ ruling 7): the one interface a tab
 * kind uses to put its controls on the band. A pane renders its own buttons,
 * with its own handlers and menus, and this portals them into the slot of the
 * visible tab, so the controls live on the band and nothing floats over the
 * preview (B5). A tab that is not visible gets no slot and renders nothing.
 *
 * `undefined` means the pane is not inside the panels host (the Sidekick
 * viewer window, the old single-slot pane), where it keeps its own pill.
 */
const PanelControlsSlotContext = createContext<HTMLElement | null | undefined>(undefined);
/**
 * The band's pager slot: a place of its own for previous and next, just left of full screen, so the pager never
 * lands among the tab's other controls when it remounts and its arrows stay where the pointer is (operator,
 * 2026-10-26: "it moves around when i page and the clicks hit different icons").
 */
const PanelPagerSlotContext = createContext<HTMLElement | null | undefined>(undefined);

export function PanelControlsSlotProvider({
  slot,
  pagerSlot = null,
  children,
}: {
  slot: HTMLElement | null;
  pagerSlot?: HTMLElement | null;
  children: ReactNode;
}) {
  return (
    <PanelControlsSlotContext.Provider value={slot}>
      <PanelPagerSlotContext.Provider value={pagerSlot}>{children}</PanelPagerSlotContext.Provider>
    </PanelControlsSlotContext.Provider>
  );
}

/** `undefined` outside the host; `null` inside it while this tab is not visible; the slot element when it is. */
export function usePanelControlsSlot(): HTMLElement | null | undefined {
  return useContext(PanelControlsSlotContext);
}

/** The pager's slot, as `usePanelControlsSlot` is for the controls. */
export function usePanelPagerSlot(): HTMLElement | null | undefined {
  return useContext(PanelPagerSlotContext);
}

/** Render a pane's controls into the band when it has a slot. */
export function PanelBandControls({ slot, children }: { slot: HTMLElement | null; children: ReactNode }) {
  return slot ? createPortal(<div className="flex items-center gap-1">{children}</div>, slot) : null;
}

/** The band's round icon buttons: 32px, the muted glyph, the Hover tone (the corner's and the pill's look). */
export const PANEL_BAND_BUTTON =
  "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full [corner-shape:round] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 aria-expanded:bg-accent aria-expanded:text-foreground";

/**
 * Previous, "n / m" and next on the band's pager slot. Its width holds still while paging: the buttons are the band's
 * fixed 32px, and the count sits over an invisible copy of its widest form (every digit an 8, in tabular figures), so
 * "9 / 12" and "10 / 12" take the same room and nothing beside the pager moves.
 */
export function PanelBandPager({
  index,
  count,
  onPrevious,
  onNext,
  hasPrevious,
  hasNext,
  noun,
}: {
  /** The one shown, from 0. */
  index: number;
  count: number;
  onPrevious: () => void;
  onNext: () => void;
  hasPrevious: boolean;
  hasNext: boolean;
  /** What is paged through, for the titles: "file" gives "Previous file (←)". */
  noun: string;
}) {
  const slot = usePanelPagerSlot();
  if (!slot) return null;
  const widest = "8".repeat(String(count).length);
  return createPortal(
    <div data-panels-pager="" className="flex shrink-0 items-center gap-1">
      <button type="button" onClick={onPrevious} disabled={!hasPrevious} className={PANEL_BAND_BUTTON} title={`Previous ${noun} (←)`} aria-label={`Previous ${noun}`}>
        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
      </button>
      <span className="grid shrink-0 text-xs tabular-nums text-muted-foreground">
        <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-pre">
          {`${widest} / ${widest}`}
        </span>
        <span className="col-start-1 row-start-1 whitespace-pre text-center">{`${index + 1} / ${count}`}</span>
      </span>
      <button type="button" onClick={onNext} disabled={!hasNext} className={PANEL_BAND_BUTTON} title={`Next ${noun} (→)`} aria-label={`Next ${noun}`}>
        <ChevronRight className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>,
    slot,
  );
}
