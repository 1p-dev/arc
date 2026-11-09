import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";

/**
 * "Copied!" shown where the person clicked. A long code block's label sat above the block, which was often
 * scrolled out of view, so a copy looked like it had done nothing (operator, 2026-11-08). The pill is fixed to the
 * viewport at the pointer; a keyboard copy has no pointer and shows it at the top of the block's visible part.
 */

export const COPIED_POPUP_MS = 1500;
/** How far above the pointer the pill sits, so the cursor does not cover it. */
const POINTER_GAP_PX = 14;
/** Keeps the pill's centre this far inside the viewport's edges. */
const EDGE_PX = 40;

type Point = { x: number; y: number };

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Where the pill goes: the pointer for a click, the block's visible top for a key. */
export function copiedPopupPoint(
  event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
  viewport: { width: number; height: number },
): Point {
  if ("clientX" in event && (event.clientX !== 0 || event.clientY !== 0)) {
    return {
      x: clamp(event.clientX, EDGE_PX, viewport.width - EDGE_PX),
      y: clamp(event.clientY - POINTER_GAP_PX, EDGE_PX, viewport.height - EDGE_PX),
    };
  }
  const rect = event.currentTarget.getBoundingClientRect();
  return {
    x: clamp(rect.left + rect.width / 2, EDGE_PX, viewport.width - EDGE_PX),
    y: clamp(rect.top, EDGE_PX, viewport.height - EDGE_PX),
  };
}

export function useCopiedPopup() {
  const [point, setPoint] = useState<Point | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const show = useCallback((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
    setPoint(copiedPopupPoint(event, { width: window.innerWidth, height: window.innerHeight }));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setPoint(null), COPIED_POPUP_MS);
  }, []);

  const popup =
    point && typeof document !== "undefined"
      ? createPortal(
          <span
            role="status"
            className="select-none pointer-events-none fixed z-[1000] -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm"
            style={{ left: point.x, top: point.y }}
          >
            Copied!
          </span>,
          document.body,
        )
      : null;

  return { copied: point !== null, show, popup };
}
