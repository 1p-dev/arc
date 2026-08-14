import { useCallback, useRef } from "react";

export interface SidebarResizeOptions {
  /** Live width, so a drag that starts mid-animation picks up the real value. */
  width: number;
  setWidth: (width: number) => void;
  /** localStorage key. Each sidebar keeps its own. */
  storageKey: string;
  min: number;
  max: number;
  /** Which way the sidebar grows: the left sidebar widens as the pointer moves
   *  right, a right-hand panel would be the reverse. */
  direction?: 1 | -1;
}

/**
 * Drag-to-resize for a sidebar's edge seam.
 *
 * Listeners go on the document rather than the handle: the pointer routinely
 * outruns a 4px strip mid-drag, and a handle-local listener drops the gesture
 * the moment it does. The width is written to state on every move (so the
 * layout tracks the pointer) but persisted only on release, which keeps the
 * drag off localStorage's synchronous write path.
 */
export function useSidebarResize({
  width,
  setWidth,
  storageKey,
  min,
  max,
  direction = 1,
}: SidebarResizeOptions): (e: React.MouseEvent) => void {
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const latestWidthRef = useRef(width);
  latestWidthRef.current = width;

  return useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startWidth: latestWidthRef.current };
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const delta = (ev.clientX - dragRef.current.startX) * direction;
      const newWidth = Math.min(max, Math.max(min, dragRef.current.startWidth + delta));
      setWidth(newWidth);
      latestWidthRef.current = newWidth;
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      localStorage.setItem(storageKey, String(latestWidthRef.current));
      dragRef.current = null;
    };
    // Held on the body for the whole gesture: without them the cursor flickers
    // back to a text caret whenever the pointer crosses text mid-drag.
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [setWidth, storageKey, min, max, direction]);
}
