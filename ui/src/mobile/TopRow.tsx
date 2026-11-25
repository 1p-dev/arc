import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SHELL_PHONE_ROW_CLEAR_PX, SHELL_PHONE_ROW_INSET_PX, SHELL_PHONE_ROW_PX } from "@/components/shell/usePhoneShellRow";

export interface TopRowProps {
  /** The sidebar icon at the left (SidebarToggle), the Menu's trigger. */
  toggle: ReactNode;
  /** Where the lane's middle stands; an open chat portals its own controls into it (shell/phone-lane). */
  onLaneSlot: (slot: HTMLDivElement | null) => void;
  /** The page's assistant's button (AssistButton), at the right before the bell; it renders nothing where a page has none. */
  assist?: ReactNode;
  /** The status corner at the right (ShellCorner, the bell alone on a phone), or null where there is none. */
  corner: ReactNode | null;
}

/**
 * The phone frame's top row (private-repo/1p/plans/mobile-shell/, section 04, "the top row"): today's lane, laid
 * out in the frame as its own row rather than as padding at the top of the page column. The sidebar icon at the left,
 * the page's own controls in the middle, the corner at the right (the bell alone: mobile shell section 04), each a
 * 32px control 6px down in a 44px row (SHELL_PHONE_ROW_PX; mobile shell section 03, Frank 2026-11-15). On every phone
 * page, Admin included. It is the page's own colour, with no border, shadow or blur: the page's wash runs up under it
 * (PhoneFrame).
 */
/** The row's inset from the right edge, and the gap between the assistant's button and the corner. */
const ROW_EDGE_PX = 12;
const ASSIST_GAP_PX = 8;
/** The corner's width when it is the bell alone, until it is measured. */
const BELL_PX = 32;

/**
 * How wide the corner is now. It is the bell alone, unless the page draws a control of its own beside it (an app's
 * menu, `corner-page-slot.ts`), and the assistant's button must stand clear of all of it.
 */
function useCornerWidth(): [(element: HTMLDivElement | null) => void, number] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(BELL_PX);
  const latest = useRef(width);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => {
      const next = Math.ceil(element.offsetWidth) || BELL_PX;
      if (next !== latest.current) {
        latest.current = next;
        setWidth(next);
      }
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [element]);
  return [setElement, width];
}

export function TopRow({ toggle, onLaneSlot, assist = null, corner }: TopRowProps) {
  const [cornerRef, cornerWidth] = useCornerWidth();
  return (
    <div data-phone-top-row className="relative shrink-0" style={{ height: SHELL_PHONE_ROW_PX }}>
      <div data-sidebar-toggle-holder className="absolute left-3 z-50" style={{ top: SHELL_PHONE_ROW_INSET_PX }}>
        {toggle}
      </div>
      {/* The lane's middle (B48, shell/phone-lane): an open chat's own controls stand here, clear of the icon, on the
          same row. As wide as what it holds; the bell alone at the right leaves it room at 320px. */}
      <div
        ref={onLaneSlot}
        data-shell-phone-lane-slot
        className="pointer-events-none absolute z-50 flex h-8 items-center"
        style={{ left: `${SHELL_PHONE_ROW_CLEAR_PX}px`, top: SHELL_PHONE_ROW_INSET_PX }}
      />
      {assist ? (
        // Before the corner, or at the right edge where there is no corner (Admin): 12px in, then the corner's width (the
        // bell's 32px, or more with a page's own control beside it) and the row's 8px gap.
        <div
          data-phone-assist-slot
          className="absolute z-50"
          style={{ top: SHELL_PHONE_ROW_INSET_PX, right: corner ? ROW_EDGE_PX + cornerWidth + ASSIST_GAP_PX : ROW_EDGE_PX }}
        >
          {assist}
        </div>
      ) : null}
      {corner ? (
        <div data-shell-corner-layer className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0">
          <div ref={cornerRef} data-shell-corner-anchor="bell" className="absolute right-3" style={{ top: SHELL_PHONE_ROW_INSET_PX }}>
            {corner}
          </div>
        </div>
      ) : null}
    </div>
  );
}
