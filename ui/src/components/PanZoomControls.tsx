import { Minus, Plus, Scan } from "lucide-react";

import { cn } from "@/lib/utils";

/** A round control on the surface tier, as the map's other corner buttons are: 32px, taking a 44px press. */
const BUTTON =
  "relative flex h-8 w-8 items-center justify-center rounded-full bg-card text-foreground shadow-surface transition-colors duration-150 before:absolute before:-inset-1.5 hover:bg-accent disabled:pointer-events-none disabled:opacity-40";

/**
 * The zoom controls of a map that zooms (`PanViewport` with `zoom`): zoom in, the level, zoom out and fit, in a column
 * at the frame's bottom right, over the picture but outside the surface that scrolls, so they never move with it.
 */
export function PanZoomControls({
  level,
  min,
  max,
  onZoomIn,
  onZoomOut,
  onFit,
  className,
}: {
  level: number;
  min: number;
  max: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  className?: string;
}) {
  return (
    <div role="group" aria-label="Zoom" data-pan-zoom-controls className={cn("absolute bottom-3 right-3 z-10 flex flex-col items-center gap-1.5", className)}>
      <button type="button" className={BUTTON} onClick={onZoomIn} disabled={level >= max} aria-label="Zoom in" title="Zoom in">
        <Plus aria-hidden className="h-4 w-4" />
      </button>
      <span aria-live="off" data-pan-zoom-level className="text-[10px] tabular-nums text-muted-foreground">
        {Math.round(level * 100)}%
      </span>
      <button type="button" className={BUTTON} onClick={onZoomOut} disabled={level <= min} aria-label="Zoom out" title="Zoom out">
        <Minus aria-hidden className="h-4 w-4" />
      </button>
      <button type="button" className={BUTTON} onClick={onFit} aria-label="Fit to the view" title="Fit to the view">
        <Scan aria-hidden className="h-4 w-4" />
      </button>
    </div>
  );
}
