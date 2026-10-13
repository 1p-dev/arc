/**
 * The 4px seam on a sidebar's right edge that sets its width: a drag with the
 * mouse (useSidebarResize), and a focusable window splitter for the keyboard
 * (the WAI-ARIA window splitter pattern, WCAG 2.1.1). It is a separator with
 * its value: the width in pixels between the sidebar's narrowest and widest.
 * Left and Right arrows move it a step, Home and End to either end, and the
 * width is kept as a finished drag keeps it.
 *
 * Focused, the seam fills with the keyboard ring's colour (--focus-ring, at
 * least 4:1 on the sidebar and the page in both themes) as a solid 4px bar
 * down the edge, in place of the outline, which the sidebar's own clip would
 * cut off.
 */
import type { KeyboardEvent } from "react";
import { useSidebarResize } from "@/hooks/useSidebarResize";
import { cn } from "@/lib/utils";

/** How far one arrow press moves the seam, in pixels. */
export const SIDEBAR_RESIZE_STEP = 16;

export interface SidebarResizeSeamProps {
  width: number;
  setWidth: (width: number) => void;
  /** Where the width is kept (localStorage). */
  storageKey: string;
  min: number;
  max: number;
  /** The separator's name. */
  label: string;
  className?: string;
}

export function SidebarResizeSeam({ width, setWidth, storageKey, min, max, label, className }: SidebarResizeSeamProps) {
  const onDragStart = useSidebarResize({ width, setWidth, storageKey, min, max });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = width - SIDEBAR_RESIZE_STEP; break;
      case "ArrowRight": next = width + SIDEBAR_RESIZE_STEP; break;
      case "Home": next = min; break;
      case "End": next = max; break;
      default: return;
    }
    event.preventDefault();
    next = Math.min(max, Math.max(min, next));
    if (next === width) return;
    setWidth(next);
    try {
      window.localStorage.setItem(storageKey, String(next));
    } catch {
      // Storage refused (a private window): the width still holds for this visit.
    }
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={`${width} pixels wide`}
      tabIndex={0}
      data-sidebar-resize-seam
      onMouseDown={onDragStart}
      onKeyDown={onKeyDown}
      className={cn(
        "absolute right-0 top-0 bottom-0 z-40 w-1 cursor-col-resize bg-primary/0 transition-colors duration-200 hover:bg-primary/20 focus-visible:outline-none focus-visible:bg-[hsl(var(--focus-ring))]",
        className,
      )}
    />
  );
}
