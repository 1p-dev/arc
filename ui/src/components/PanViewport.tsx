import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { PanZoomControls } from "@/components/PanZoomControls";
import { usePanZoom, type ZoomWheel } from "@/components/usePanZoom";
import { cn } from "@/lib/utils";

/** A scroll range smaller than this is not worth moving: the content barely
 *  overflows, and centring it would only jitter the edges (operator,
 *  2026-09-15, on the helpers map). */
const MIN_SCROLL_RANGE_PX = 20;

/** Not centred yet: unequal to any key a caller passes, `undefined` included. */
const UNCENTRED = Symbol("uncentred");

type Grab = { pointerId: number; startX: number; startY: number; left: number; top: number };

export type PanViewportProps = {
  children: ReactNode;
  /** Classes for the frame: the box the viewport and its two overlay bars fill. */
  className?: string;
  /** Classes for the viewport, the element that scrolls: its size and any look the surface wears. */
  viewportClassName?: string;
  /** Inline style for the viewport, such as padding or a background the surface computes. */
  viewportStyle?: CSSProperties;
  /** The element to centre on, looked for inside the viewport; none centres the content's middle. */
  focus?: (viewport: HTMLElement) => Element | null;
  /**
   * When to centre: on mount and each time this changes; null holds the view
   * (a dialog closing). Nothing else moves it, so a refresh or a new row
   * never shifts the view under the pointer.
   */
  focusKey?: unknown;
  /** True while the surface around it settles (a dialog popping in): nothing scrolls until it is false. */
  frozen?: boolean;
  /**
   * A finger scrolls it as the browser scrolls any box, handing over to the
   * page at its edges, rather than grabbing it: for a viewport inside a page
   * that scrolls, where a grab would trap the page under the finger.
   */
  nativeTouch?: boolean;
  /**
   * Makes it a map that zooms: the wheel zooms at the cursor (and the page does not scroll under it), two fingers pinch,
   * and +, − and fit controls sit in its corner. The zoom is `pan-zoom.ts`'s, the flow canvas's bounds and arithmetic.
   * Off, the wheel scrolls it, as the helpers map and the team tree have it. On, a finger pans it rather than scrolling
   * the page past it, since two fingers are the pinch (`nativeTouch` is ignored unless `zoomWheel` is "modifier"). Its content is laid out at its own
   * natural size, unwrapped by the viewport's width, and drawn scaled.
   */
  zoom?: boolean;
  /** With `zoom`: false leaves the corner controls to the caller. */
  zoomControls?: boolean;
  /**
   * With `zoom`: which wheel zooms. `"always"` (the default) is a map that has the page to itself, such as the full page
   * or an app's own tab. `"modifier"` is a map drawn inside a page that scrolls (a chart in a chat reply): only ctrl or
   * cmd + wheel and a trackpad pinch zoom; a plain wheel is the browser's (it scrolls the box and hands over to the page
   * at its end) and a finger scrolls as it scrolls any box (`nativeTouch` holds), so the map never takes the wheel the
   * page needs. The corner controls and a mouse drag still work.
   */
  zoomWheel?: ZoomWheel;
  /**
   * With `zoom`: fits the whole picture in the view, as the corner's fit button does, each time this changes, and when it
   * mounts with one (`undefined` never fits). A caller that wants a fit on open, or after the content is replaced,
   * passes a number it raises; nothing else fits for it, so a live update never resets a view the person has set.
   */
  fitKey?: unknown;
  /**
   * With `fitKey`: the least zoom that fit may choose (`pan-zoom.ts`, `OPEN_FIT_FLOOR`), for a map that opens fitted
   * and must open legible. The corner's fit button ignores it and fits the whole picture.
   */
  fitFloor?: number;
} & { [data: `data-${string}`]: string | undefined };

/**
 * Scroll `viewport` so `target` sits at its middle, on each axis with room to
 * move; with no target, the content's middle. Measured from the boxes on
 * screen and divided by the frame's own scale, so a dialog still popping in
 * (drawn at 90% on its first frame) centres where it will settle.
 *
 * With `picture` (a zoomable viewport's layer), never above the picture's top: a zoomed picture has half the box of
 * drag room round it (`usePanZoom`, 25 Nov 2026), so the clamp at 0 that kept a chart's top row at the box's top no
 * longer bound, and the org chart opened with its first node in the middle and empty room above (the 26 Nov gate).
 */
function centreOn(viewport: HTMLElement, target: Element | null, picture?: Element | null): void {
  const frame = viewport.getBoundingClientRect();
  const scale = viewport.offsetWidth > 0 && frame.width > 0 ? frame.width / viewport.offsetWidth : 1;
  const box = target?.getBoundingClientRect();
  const x = box
    ? (box.left + box.width / 2 - frame.left) / scale - viewport.clientLeft + viewport.scrollLeft
    : viewport.scrollWidth / 2;
  const y = box
    ? (box.top + box.height / 2 - frame.top) / scale - viewport.clientTop + viewport.scrollTop
    : viewport.scrollHeight / 2;
  if (viewport.scrollWidth - viewport.clientWidth >= MIN_SCROLL_RANGE_PX) {
    viewport.scrollLeft = Math.max(0, x - viewport.clientWidth / 2);
  }
  if (viewport.scrollHeight - viewport.clientHeight >= MIN_SCROLL_RANGE_PX) {
    const pictureTop = picture
      ? (picture.getBoundingClientRect().top - frame.top) / scale - viewport.clientTop + viewport.scrollTop
      : 0;
    viewport.scrollTop = Math.max(0, pictureTop, y - viewport.clientHeight / 2);
  }
}

/**
 * A frame for a picture larger than itself, such as a tree of agents, that
 * moves inside it: the behaviour the helpers map was built with, and no look
 * of its own (the map's grid, padding and size are the map's).
 *
 * - The wheel and a trackpad scroll it both ways. The native bars are hidden;
 *   an overlay bar per axis fades in while it moves and takes no space.
 * - A press on the space between the controls grabs it and drags it under
 *   the pointer. A press on a button or a link is left to that control, so a
 *   pan never swallows a click. The grab lets go on any release, cancel or
 *   lost focus, and on a move with no button down (a release outside the
 *   window that never reached it).
 * - Nothing in it is dragged natively. A text selection made around it (across
 *   the page, or the whole page) covers it although nothing in it can be
 *   selected, and the browser drags a press inside a selection as the
 *   selection: a ghost of the whole surface, and no pan (operator, 2026-11-13).
 *   A grab clears the selection, as a press on any other text does, and a
 *   native drag that starts inside is cancelled.
 * - It centres on `focus` on mount and when `focusKey` changes, on each axis
 *   that has room to move, and then stays where the person puts it.
 * - The keyboard moves through the controls inside it, and the browser
 *   scrolls the focused one into view.
 */
export function PanViewport({
  children,
  className,
  viewportClassName,
  viewportStyle,
  focus,
  focusKey,
  frozen = false,
  nativeTouch: nativeTouchProp = false,
  zoom = false,
  zoomControls = true,
  zoomWheel = "always",
  fitKey,
  fitFloor,
  ...data
}: PanViewportProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // A zoom that takes the wheel takes the fingers too (two are the pinch); a modifier-only zoom leaves both to the page.
  const nativeTouch = nativeTouchProp && (!zoom || zoomWheel === "modifier");
  const panZoom = usePanZoom(viewportRef, zoom, zoomWheel);
  // The latest finder, read when a centring is due: a new function each
  // render is not a reason to centre again.
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const centredKey = useRef<unknown>(UNCENTRED);
  useLayoutEffect(() => {
    if (centredKey.current === focusKey) return;
    centredKey.current = focusKey;
    const viewport = viewportRef.current;
    if (!viewport || focusKey === null) return;
    centreOn(viewport, focusRef.current?.(viewport) ?? null, zoom ? panZoom.layerRef.current : null);
  }, [focusKey, zoom, panZoom.layerRef]);

  // After the centring above, so a fit asked with a new focus wins: the whole picture is in view then.
  const fittedKey = useRef<unknown>(UNCENTRED);
  useLayoutEffect(() => {
    if (!zoom || fitKey === undefined || fittedKey.current === fitKey) return;
    fittedKey.current = fitKey;
    panZoom.fit(fitFloor);
  }, [zoom, fitKey, fitFloor, panZoom.fit]);

  const grabRef = useRef<Grab | null>(null);
  const [grabbing, setGrabbing] = useState(false);
  const endGrab = () => {
    grabRef.current = null;
    setGrabbing(false);
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (nativeTouch && event.pointerType === "touch") return;
    // The second finger is a pinch: the first one's pan lets go.
    if (panZoom.pointerDown(event)) {
      endGrab();
      return;
    }
    if ((event.target as Element).closest("button, a")) return;
    window.getSelection()?.removeAllRanges();
    const viewport = event.currentTarget;
    grabRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    };
    viewport.setPointerCapture(event.pointerId);
    setGrabbing(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (panZoom.pointerMove(event)) return;
    const grab = grabRef.current;
    if (!grab || grab.pointerId !== event.pointerId) return;
    // A move with no button down is a release this window never saw: past
    // the browser edge, or out of the Sidekick panel into the extension's own
    // chrome, the pointer-up went to another window and no up, cancel or blur
    // reached us (operator, 2026-09-16: the drag stuck to the pointer).
    if (event.buttons === 0) {
      endGrab();
      return;
    }
    event.currentTarget.scrollLeft = grab.left - (event.clientX - grab.startX);
    event.currentTarget.scrollTop = grab.top - (event.clientY - grab.startY);
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    panZoom.pointerUp(event);
    const grab = grabRef.current;
    if (!grab || grab.pointerId !== event.pointerId) return;
    endGrab();
  };
  // A grab lets go on ANY pointer-up, a cancelled pointer, lost capture or
  // the window losing focus, not only on the one delivered to the captured
  // viewport: a release it never saw (over a tooltip, over a dialog's title
  // row, outside the window) left the map stuck to the pointer until the next
  // click (operator, 2026-09-16).
  useEffect(() => {
    if (!grabbing) return;
    const release = () => {
      grabRef.current = null;
      setGrabbing(false);
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", release);
    };
  }, [grabbing]);

  return (
    <div className={cn("relative", className)}>
      <div
        {...data}
        ref={viewportRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={onPointerUp}
        onDragStart={(event) => event.preventDefault()}
        className={cn(
          "scrollbar-none relative select-none",
          nativeTouch ? "touch-manipulation" : "touch-none",
          frozen ? "overflow-hidden" : "overflow-auto",
          // The zoom sizer is laid from the box's start, with its own drag room round the picture (`usePanZoom`).
          zoom && "flex",
          grabbing ? "cursor-grabbing" : "cursor-grab",
          viewportClassName,
        )}
        // A zoom reads the scroll back right after it writes it, to see whether the browser let it land: a page that sets
        // `scroll-behavior: smooth` on the box (an app's own stylesheet) would answer with the old offset, add room that
        // is not needed and glide the picture under the wheel. Inline, so no rule of the page outranks it.
        style={zoom ? { ...viewportStyle, scrollBehavior: "auto", overflowAnchor: "none" } : viewportStyle}
      >
        {zoom ? (
          <div ref={panZoom.sizerRef} className="relative m-auto shrink-0">
            <div ref={panZoom.layerRef} className="absolute left-0 top-0 w-max origin-top-left">
              {children}
            </div>
          </div>
        ) : (
          children
        )}
      </div>
      <OverlayScrollbar scrollRef={viewportRef} axis="y" />
      <OverlayScrollbar scrollRef={viewportRef} axis="x" />
      {zoom && zoomControls ? (
        <PanZoomControls
          level={panZoom.level}
          min={panZoom.min}
          max={panZoom.max}
          onZoomIn={panZoom.zoomIn}
          onZoomOut={panZoom.zoomOut}
          onFit={() => panZoom.fit()}
        />
      ) : null}
    </div>
  );
}
