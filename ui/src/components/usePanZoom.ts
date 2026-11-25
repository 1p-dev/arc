import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { clampZoom, fitZoom, floorFitZoom, MAX_ZOOM, MIN_ZOOM, wheelZoomStep, ZOOM_BUTTON_STEP } from "./pan-zoom";

/** Room left round a picture that is fitted, in pixels. */
const FIT_PAD_PX = 24;
/** A scroll that lands within this of the one a zoom wants holds its point: a browser rounds a scroll to a whole pixel. */
const SCROLL_TOLERANCE_PX = 1;
/** A zoom settles in three passes at most (measure, place, add room); the cap keeps a box that will not scroll from looping. */
const MAX_PLACE_PASSES = 5;

type Point = { x: number; y: number };

/** Which wheel zooms: every one (a map that has the page to itself), or only ctrl or cmd + wheel (a map inside a page that scrolls). */
export type ZoomWheel = "always" | "modifier";

/** Room added round the picture on each side, in pixels: scroll range beyond the picture, for a zoom that needs it. */
type Room = { left: number; top: number; right: number; bottom: number };

/**
 * The room a zoomable picture always has round it: half the box on each side, so any part of it, an edge or a corner
 * too, can be dragged to the middle of the box at every zoom, and no further (Frank, 25 Nov 2026: "there should always
 * be some allowed room for people to drag something to the center").
 */
function dragRoom(viewport: HTMLElement | null): Room {
  const x = Math.round((viewport?.clientWidth ?? 0) / 2);
  const y = Math.round((viewport?.clientHeight ?? 0) / 2);
  return { left: x, top: y, right: x, bottom: y };
}

/**
 * The zoom of a `PanViewport` that opts in (`zoom`). The viewport still pans by scrolling; the picture is drawn in a
 * layer scaled from its top left corner, inside a sizer the size of the scaled picture and the room round it, so the
 * scroll range follows the zoom and the overlay bars still read right. The room is half the box on each side
 * (`dragRoom`): any part of the picture, an edge or a corner, can be dragged to the middle of the box at every zoom,
 * and the view never strays further than that into empty canvas.
 *
 * - **Nothing moves under the pointer** (Frank's rule): a zoom keeps the picture point under the cursor under it, at every
 *   zoom and every scroll. A scroll position cannot go below 0 or past the content's end, so a zoom out at an edge wants a
 *   scroll the browser would clamp, and the picture would shrink towards its corner instead. Where that happens the
 *   picture gets room round it, as much as the zoom needs and no more (`Room`, drawn by `draw`), and the scroll then
 *   reaches. The room stays, as a margin of the map, until the next zoom works out its own or fit takes it back.
 * - **Wheel** zooms at the cursor (ctrl + wheel, a trackpad pinch, at a finer rate). The page does not scroll under it.
 *   With `wheel: "modifier"`, for a map inside a page that scrolls, only ctrl or cmd + wheel and a trackpad pinch zoom;
 *   a plain wheel is left to the browser, which scrolls the box and hands over to the page at its end.
 * - **Two fingers** pinch, holding the point between them; one finger pans, as a mouse does.
 * - **Controls** (+, −, fit) zoom about the viewport's middle.
 * - The size and the scroll are written to the DOM directly, in the event, so a wheel at sixty events a second never
 *   waits on a render; `level` follows a frame later, for the readout only.
 */
export function usePanZoom(viewportRef: RefObject<HTMLDivElement | null>, enabled: boolean, wheel: ZoomWheel = "always") {
  const sizerRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(1);
  const natural = useRef({ width: 0, height: 0 });
  /** The room round the picture: half the box each side (`dragRoom`), and more where a zoom at an edge needs it. */
  const room = useRef<Room>({ left: 0, top: 0, right: 0, bottom: 0 });
  /** Whether the room is laid yet: the first measure lays it and places the picture in view. */
  const laid = useRef(false);
  const [level, setLevel] = useState(1);
  const frame = useRef<number | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const pinch = useRef<{ distance: number; mid: Point } | null>(null);

  /** Draw the layer at the current zoom: its transform, the sizer the scroll range comes from, and the room round the picture. */
  const draw = useCallback(() => {
    const sizer = sizerRef.current;
    const layer = layerRef.current;
    if (!sizer || !layer) return;
    const zoom = zoomRef.current;
    const { left, top, right, bottom } = room.current;
    layer.style.transform = `scale(${zoom})`;
    layer.style.left = left ? `${left}px` : "";
    layer.style.top = top ? `${top}px` : "";
    sizer.style.width = `${left + Math.ceil(natural.current.width * zoom) + right}px`;
    sizer.style.height = `${top + Math.ceil(natural.current.height * zoom) + bottom}px`;
    sizer.style.margin = "0";
    viewportRef.current?.setAttribute("data-pan-zoom", zoom.toFixed(2));
  }, [viewportRef]);

  const commitLevel = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setLevel(zoomRef.current);
    });
  }, []);

  /**
   * The picture's size, before the zoom, drawn into the sizer. The first time, the room is laid and the picture put in
   * view: centred on an axis where it is smaller than the box, from its start where it is larger.
   */
  const measure = useCallback(() => {
    const layer = layerRef.current;
    const viewport = viewportRef.current;
    if (!layer) return;
    natural.current = { width: layer.offsetWidth, height: layer.offsetHeight };
    if (!laid.current && viewport) {
      laid.current = true;
      room.current = dragRoom(viewport);
      draw();
      const zoom = zoomRef.current;
      viewport.scrollLeft = room.current.left + Math.min(0, (natural.current.width * zoom - viewport.clientWidth) / 2);
      viewport.scrollTop = room.current.top + Math.min(0, (natural.current.height * zoom - viewport.clientHeight) / 2);
      return;
    }
    draw();
  }, [draw, viewportRef]);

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
   * (`toX`, `toY`): the cursor for a wheel, the fingers' middle for a pinch. The scroll that holds it can lie past the
   * ends of the scroll range (zooming out with the view at an edge, or a box the shrunken picture no longer fills), so
   * room is added round the picture on the side that falls short until the browser lets the scroll land.
   */
  const zoomTo = useCallback(
    (next: number, fromX: number, fromY: number, toX = fromX, toY = fromY) => {
      const viewport = viewportRef.current;
      const sizer = sizerRef.current;
      if (!viewport || !sizer) return;
      const before = zoomRef.current;
      const zoom = clampZoom(next);
      if (zoom === before) return;
      // The point's place in the picture, in the picture's own units: independent of the zoom, the scroll and the room.
      const cx = (viewport.scrollLeft + fromX - sizer.offsetLeft - room.current.left) / before;
      const cy = (viewport.scrollTop + fromY - sizer.offsetTop - room.current.top) / before;
      zoomRef.current = zoom;
      room.current = dragRoom(viewport);
      for (let pass = 0; pass < MAX_PLACE_PASSES; pass += 1) {
        draw();
        const wantX = cx * zoom + sizer.offsetLeft + room.current.left - toX;
        const wantY = cy * zoom + sizer.offsetTop + room.current.top - toY;
        viewport.scrollLeft = wantX;
        viewport.scrollTop = wantY;
        const lacksX = Math.abs(wantX - viewport.scrollLeft) > SCROLL_TOLERANCE_PX;
        const lacksY = Math.abs(wantY - viewport.scrollTop) > SCROLL_TOLERANCE_PX;
        if ((!lacksX && !lacksY) || pass === MAX_PLACE_PASSES - 1) break;
        // Past the drag room (a zoom far out at a corner): add room before the picture for a scroll below 0 (it moves
        // the picture on, so the scroll becomes 0), after it for a scroll past the end, by what the content lacks to
        // reach it, measured from where the content ends, not from the scroll the browser allowed.
        const grown = { ...room.current };
        if (lacksX) {
          if (wantX < 0) grown.left -= wantX;
          else grown.right += Math.max(0, wantX - (sizer.offsetLeft + sizer.offsetWidth - viewport.clientWidth));
        }
        if (lacksY) {
          if (wantY < 0) grown.top -= wantY;
          else grown.bottom += Math.max(0, wantY - (sizer.offsetTop + sizer.offsetHeight - viewport.clientHeight));
        }
        room.current = grown;
      }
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
      // A trackpad pinch arrives as a wheel with ctrlKey set. A plain wheel over a map in a scrolling page is the page's.
      if (wheel === "modifier" && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const at = local(event.clientX, event.clientY);
      zoomTo(zoomRef.current + wheelZoomStep(event.deltaY, event.deltaMode, event.ctrlKey), at.x, at.y);
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [enabled, wheel, viewportRef, local, zoomTo]);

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

  /**
   * Fit the whole picture in the viewport, never larger than it is, and bring it into view. With a `floor` (a map
   * opening), never smaller than that zoom either: a picture that still does not fit shows its top, centred across,
   * and the rest is reached by panning.
   */
  const fit = useCallback((floor?: number) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const style = getComputedStyle(viewport);
    const fitRoom = {
      width: viewport.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
      height: viewport.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0),
    };
    zoomRef.current = floor === undefined ? fitZoom(fitRoom, natural.current, FIT_PAD_PX) : floorFitZoom(fitRoom, natural.current, FIT_PAD_PX, floor);
    // The picture centred in the box, inside its drag room; a floored one taller than the box shows its top (an org
    // chart's top node), and one wider shows its middle across, where that top node sits.
    laid.current = true;
    room.current = dragRoom(viewport);
    draw();
    const width = natural.current.width * zoomRef.current;
    const height = natural.current.height * zoomRef.current;
    viewport.scrollLeft = room.current.left + width / 2 - viewport.clientWidth / 2;
    viewport.scrollTop = room.current.top + (height <= viewport.clientHeight ? height / 2 - viewport.clientHeight / 2 : -FIT_PAD_PX);
    commitLevel();
  }, [viewportRef, draw, commitLevel]);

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
