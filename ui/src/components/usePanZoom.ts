import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { clampZoom, fitZoom, MAX_ZOOM, MIN_ZOOM, wheelZoomStep, ZOOM_BUTTON_STEP } from "./pan-zoom";

/** Room left round a picture that is fitted, in pixels. */
const FIT_PAD_PX = 24;

type Point = { x: number; y: number };

/**
 * The zoom of a `PanViewport` that opts in (`zoom`). The viewport still pans by scrolling; the picture is drawn in a
 * layer scaled from its top left corner, inside a sizer the size of the scaled picture, so the scroll range follows the
 * zoom and the overlay bars still read right. The sizer centres itself by auto margins while it is smaller than the
 * viewport and scrolls from its start once it is larger, so nothing is out of reach at any zoom.
 *
 * - **Wheel** zooms at the cursor (ctrl + wheel, a trackpad pinch, at a finer rate). The page does not scroll under it.
 * - **Two fingers** pinch, holding the point between them; one finger pans, as a mouse does.
 * - **Controls** (+, −, fit) zoom about the viewport's middle.
 * - The size and the scroll are written to the DOM directly, in the event, so a wheel at sixty events a second never
 *   waits on a render; `level` follows a frame later, for the readout only.
 */
export function usePanZoom(viewportRef: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const sizerRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(1);
  const natural = useRef({ width: 0, height: 0 });
  const [level, setLevel] = useState(1);
  const frame = useRef<number | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const pinch = useRef<{ distance: number; mid: Point } | null>(null);

  /** Draw the layer at the current zoom: its transform, and the sizer the scroll range comes from. */
  const draw = useCallback(() => {
    const sizer = sizerRef.current;
    const layer = layerRef.current;
    if (!sizer || !layer) return;
    const zoom = zoomRef.current;
    layer.style.transform = `scale(${zoom})`;
    sizer.style.width = `${Math.ceil(natural.current.width * zoom)}px`;
    sizer.style.height = `${Math.ceil(natural.current.height * zoom)}px`;
    viewportRef.current?.setAttribute("data-pan-zoom", zoom.toFixed(2));
  }, [viewportRef]);

  const commitLevel = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setLevel(zoomRef.current);
    });
  }, []);

  /** The picture's size, before the zoom, drawn into the sizer. */
  const measure = useCallback(() => {
    const layer = layerRef.current;
    if (!layer) return;
    natural.current = { width: layer.offsetWidth, height: layer.offsetHeight };
    draw();
  }, [draw]);

  // After every render of the viewport, in the commit itself: a chart that grows is in its new size before the frame is
  // drawn, and before a caller's own layout effect measures it (the org chart's glide to its new places).
  useLayoutEffect(() => {
    if (enabled) measure();
  });

  // And when it changes with no render of ours: fonts arriving, a node's text wrapping.
  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!enabled || !layer || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(layer);
    return () => observer.disconnect();
  }, [enabled, measure]);

  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );

  /**
   * Zoom to `next`, keeping the picture point that was under (`fromX`, `fromY`) (viewport coordinates) under
   * (`toX`, `toY`): the cursor for a wheel, the fingers' middle for a pinch.
   */
  const zoomTo = useCallback(
    (next: number, fromX: number, fromY: number, toX = fromX, toY = fromY) => {
      const viewport = viewportRef.current;
      const sizer = sizerRef.current;
      if (!viewport || !sizer) return;
      const before = zoomRef.current;
      const zoom = clampZoom(next);
      if (zoom === before) return;
      const cx = (viewport.scrollLeft + fromX - sizer.offsetLeft) / before;
      const cy = (viewport.scrollTop + fromY - sizer.offsetTop) / before;
      zoomRef.current = zoom;
      draw();
      viewport.scrollLeft = cx * zoom + sizer.offsetLeft - toX;
      viewport.scrollTop = cy * zoom + sizer.offsetTop - toY;
      commitLevel();
    },
    [viewportRef, draw, commitLevel],
  );

  /** A point of the viewport's box, from a pointer's page position. */
  const local = useCallback(
    (clientX: number, clientY: number): Point => {
      const viewport = viewportRef.current;
      const box = viewport?.getBoundingClientRect();
      return { x: clientX - (box?.left ?? 0) - (viewport?.clientLeft ?? 0), y: clientY - (box?.top ?? 0) - (viewport?.clientTop ?? 0) };
    },
    [viewportRef],
  );

  // A native listener: React's `onWheel` is passive, and a wheel that zooms must stop the page scrolling under it.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!enabled || !viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      const at = local(event.clientX, event.clientY);
      zoomTo(zoomRef.current + wheelZoomStep(event.deltaY, event.deltaMode, event.ctrlKey), at.x, at.y);
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [enabled, viewportRef, local, zoomTo]);

  const middle = useCallback((): Point => {
    const viewport = viewportRef.current;
    return { x: (viewport?.clientWidth ?? 0) / 2, y: (viewport?.clientHeight ?? 0) / 2 };
  }, [viewportRef]);

  const zoomBy = useCallback(
    (delta: number) => {
      const at = middle();
      zoomTo(zoomRef.current + delta, at.x, at.y);
    },
    [middle, zoomTo],
  );

  /** Fit the whole picture in the viewport, never larger than it is, and bring it into view. */
  const fit = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const style = getComputedStyle(viewport);
    const room = {
      width: viewport.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
      height: viewport.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0),
    };
    const next = fitZoom(room, natural.current, FIT_PAD_PX);
    const at = middle();
    zoomTo(next, at.x, at.y);
    viewport.scrollLeft = 0;
    viewport.scrollTop = 0;
  }, [viewportRef, middle, zoomTo]);

  /** A touch went down. True when it is the second, which starts a pinch: the caller lets go of its pan. */
  const pointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): boolean => {
      if (!enabled || event.pointerType !== "touch") return false;
      // The first finger starts afresh: a lift the viewport never saw must not leave a ghost finger to pinch with.
      if (event.isPrimary) pointers.current.clear();
      pointers.current.set(event.pointerId, local(event.clientX, event.clientY));
      if (pointers.current.size !== 2) return false;
      const [a, b] = [...pointers.current.values()];
      pinch.current = { distance: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      return true;
    },
    [enabled, local],
  );

  /** A touch moved. True while a pinch is under way, which owns the move. */
  const pointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): boolean => {
      if (!pointers.current.has(event.pointerId)) return false;
      pointers.current.set(event.pointerId, local(event.clientX, event.clientY));
      const start = pinch.current;
      if (!start || pointers.current.size < 2) return false;
      const [a, b] = [...pointers.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (start.distance > 0 && distance > 0) zoomTo(zoomRef.current * (distance / start.distance), start.mid.x, start.mid.y, mid.x, mid.y);
      pinch.current = { distance, mid };
      return true;
    },
    [local, zoomTo],
  );

  const pointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  }, []);

  return {
    sizerRef,
    layerRef,
    level,
    min: MIN_ZOOM,
    max: MAX_ZOOM,
    zoomIn: useCallback(() => zoomBy(ZOOM_BUTTON_STEP), [zoomBy]),
    zoomOut: useCallback(() => zoomBy(-ZOOM_BUTTON_STEP), [zoomBy]),
    fit,
    pointerDown,
    pointerMove,
    pointerUp,
  };
}
