/**
 * Lightbox: any picture in a card, viewed full screen (DECISIONS 56). A click
 * or tap on a picture opens it fitted to the screen over a scrim; the picture
 * grows from its thumbnail's measured rect in the fan's move (270 ms, bounce
 * 0, transform and a clip only, nothing left on it at rest) and goes back the
 * same way. Pinch, the scroll wheel and a double click or double tap zoom, a
 * drag pans the zoomed picture (react-zoom-pan-pinch, the workspace viewer's
 * library, loaded with the first lightbox); the arrow buttons, the arrow keys
 * and a swipe move between the item's pictures, with a counter and the
 * caption or alt text as a line; Esc or the close button closes. Focus is
 * trapped while it is open and returns to the picture that opened it; the
 * scroll under it is locked with its gutter kept (scroll-lock.ts, the fan's
 * lock). Reduced motion opens and closes at once; nothing animates at idle.
 *
 * While it is open the viewer owns the keyboard and focus (live check 2,
 * fault 3): it holds the page's "modal open" signal (lib/modal-open.ts), which
 * the chat's composer reads before it takes focus on a run start or stops a
 * reply on Esc; Esc is caught on the window in the capture phase, before any
 * listener in the thread, and stopped there; and focus that anything else
 * takes while it is open comes straight back to the viewer.
 *
 * `collectPictures` reads the pictures of the item a picture belongs to from
 * the page: the nearest card around it (a row, a tile, a deck face, an opened
 * card), else the whole card surface (a gallery), in reading order. The chat's
 * own images can use `Lightbox` the same way: give it the pictures, the index
 * and the element that opened it.
 */
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { useHoldModal } from "@/lib/modal-open";
import { createPortal } from "react-dom";
import { animate } from "framer-motion";
import { ChromeIcon } from "./icons";
import { SPRING_DECK, useReduce } from "./motion";
import { fitRect, fromThumbnail, poseAt, type Pose } from "./lightbox-geometry";
import { lockScroll } from "./scroll-lock";

export type { LightboxPicture } from "./lightbox-geometry";
import type { LightboxPicture } from "./lightbox-geometry";

export interface LightboxProps {
  pictures: LightboxPicture[];
  /** The picture shown first. */
  index: number;
  /** The element the lightbox opened from: the picture grows from its rect, and focus returns to it. */
  opener: HTMLElement | null;
  onClose: () => void;
}

/** What the zoom layer reports and takes: the scale, and the calls the buttons and keys make. */
export type ZoomApi = { zoomIn: () => void; zoomOut: () => void; reset: () => void };

const Zoom = lazyWithRetry(() => import("./lightbox-zoom"));

/**
 * Moves the figure between its thumbnail and its fitted rect on the main thread
 * (no WAAPI, nothing promoted), the fan's move: a 270 ms spring, bounce 0. At
 * the fitted end it leaves no transform and no clip on the picture.
 */
function grow(el: HTMLElement, start: Pose, from: number, to: number, scrim: HTMLElement | null): Promise<void> {
  const apply = (progress: number) => {
    const styles = poseAt(start, progress);
    el.style.transform = styles.transform;
    el.style.clipPath = styles.clipPath;
    if (scrim) scrim.style.opacity = String(Math.min(Math.max(progress, 0), 1));
  };
  apply(from);
  return new Promise((done) => {
    animate(from, to, {
      ...SPRING_DECK,
      onUpdate: apply,
      onComplete: () => {
        if (to === 1) {
          el.style.transform = "";
          el.style.clipPath = "";
          if (scrim) scrim.style.opacity = "";
        }
        done();
      },
    });
  });
}

export default function Lightbox({ pictures: given, index: first, opener, onClose }: LightboxProps) {
  const reduce = useReduce();
  // A picture that fails to load here leaves the set: the arrows and the counter skip it.
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const pictures = given.filter((picture) => !failed.has(picture.src));
  const [index, setIndex] = useState(() => Math.min(Math.max(first, 0), Math.max(given.length - 1, 0)));
  const [scale, setScale] = useState(1);
  const [shown, setShown] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const dialog = useRef<HTMLDivElement>(null);
  const figure = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const zoom = useRef<ZoomApi | null>(null);
  const closing = useRef(false);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const at = Math.min(index, Math.max(pictures.length - 1, 0));
  const picture = pictures[at];
  const count = pictures.length;
  const onReady = useCallback((api: ZoomApi) => {
    zoom.current = api;
  }, []);
  // The same size twice is no change: the zoom layer may report it more than once.
  const onNatural = useCallback((size: { width: number; height: number }) => {
    setNatural((current) => (current && current.width === size.width && current.height === size.height ? current : size));
  }, []);
  const onFailed = useCallback(() => {
    if (!picture) return;
    setFailed((current) => new Set(current).add(picture.src));
    setNatural(null);
  }, [picture]);
  // Nothing left to show: the viewer closes.
  useEffect(() => {
    if (pictures.length === 0) onClose();
  }, [pictures.length, onClose]);
  const fit = natural ? fitRect(natural, viewport) : null;

  // The scroll under it is locked with its gutter kept, in the same commit as it opens and closes.
  useLayoutEffect(() => lockScroll(opener), [opener]);
  // The thread keeps its hands off the keyboard and focus while the viewer is open.
  useHoldModal();
  useEffect(() => {
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // Focus moves into the viewer and stays there: whatever takes it while the viewer is open (the composer on a
  // run start, an autofocus elsewhere) hands it back to where it was in the viewer. On close it goes back to the
  // picture that opened it, once the trap has gone.
  const lastInside = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const box = dialog.current;
    box?.querySelector<HTMLElement>("[data-lightbox-close]")?.focus({ preventScroll: true });
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!box || !target || box.contains(target)) return;
      const back = lastInside.current && box.contains(lastInside.current) ? lastInside.current : box.querySelector<HTMLElement>("[data-lightbox-close]");
      back?.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      opener?.focus({ preventScroll: true });
    };
  }, [opener]);

  // The first picture grows from its thumbnail once its size is known; a later one simply appears.
  const grown = useRef(false);
  useLayoutEffect(() => {
    const el = figure.current;
    if (!el || !fit || grown.current) return;
    grown.current = true;
    const thumb = opener?.getBoundingClientRect();
    if (reduce || !thumb || thumb.width === 0) {
      setShown(true);
      return;
    }
    void grow(el, fromThumbnail(thumb, fit), 0, 1, scrim.current).then(() => setShown(true));
  }, [fit, opener, reduce]);

  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const el = figure.current;
    const thumb = opener?.getBoundingClientRect();
    if (reduce || !el || !fit || !thumb || thumb.width === 0 || index !== first) {
      onClose();
      return;
    }
    zoom.current?.reset();
    void grow(el, fromThumbnail(thumb, fit), 1, 0, scrim.current).then(onClose);
  }, [opener, reduce, fit, index, first, onClose]);

  // Esc is the viewer's: caught on the window in the capture phase, before the composer's Esc-to-stop (a document
  // capture listener) or anything else on the page can see it, and stopped there. The fan under an opened picture
  // keeps its own Esc for the next press.
  const closeNow = useRef(close);
  closeNow.current = close;
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeNow.current();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  const go = useCallback(
    (step: number) => {
      if (count < 2) return;
      zoom.current?.reset();
      setScale(1);
      setNatural(null);
      setIndex((current) => (Math.min(current, count - 1) + step + count) % count);
    },
    [count],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      go(1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      go(-1);
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoom.current?.zoomIn();
    } else if (event.key === "-") {
      event.preventDefault();
      zoom.current?.zoomOut();
    } else if (event.key === "0") {
      event.preventDefault();
      zoom.current?.reset();
    } else if (event.key === "Tab" && dialog.current) {
      const nodes = [...dialog.current.querySelectorAll<HTMLElement>("button:not([disabled])")];
      if (nodes.length === 0) return;
      const at = nodes.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && at <= 0) {
        event.preventDefault();
        nodes[nodes.length - 1]?.focus();
      } else if (!event.shiftKey && at === nodes.length - 1) {
        event.preventDefault();
        nodes[0]?.focus();
      }
    }
  };

  // A swipe moves between pictures while the picture is not zoomed; a zoomed picture pans instead.
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    swipe.current = scale <= 1 ? { x: event.clientX, y: event.clientY } : null;
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = swipe.current;
    swipe.current = null;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
  };

  if (!picture) return null;
  const caption = picture.caption || picture.alt;
  const place = fit ? ({ left: fit.left, top: fit.top, width: fit.width, height: fit.height } as CSSProperties) : ({ visibility: "hidden" } as CSSProperties);
  return createPortal(
    <div
      ref={dialog}
      className="ui-card uc-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={count > 1 ? `Picture ${at + 1} of ${count}${picture.alt ? `: ${picture.alt}` : ""}` : picture.alt || "Picture"}
      data-zoom={scale > 1 ? "in" : "fit"}
      data-shown={shown ? "true" : undefined}
      onKeyDown={(event) => {
        // A portal still bubbles through the cards around the picture: none of them may see a key or a click from here.
        event.stopPropagation();
        onKeyDown(event);
      }}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onFocus={(event) => {
        lastInside.current = event.target as HTMLElement;
      }}
    >
      <div ref={scrim} className="uc-lightbox-scrim" onClick={close} />
      <div className="uc-lightbox-bar">
        <span className="uc-lightbox-count uc-tnum" aria-hidden={count < 2 ? "true" : undefined}>
          {count > 1 ? `${at + 1} / ${count}` : ""}
        </span>
        <span className="uc-lightbox-tools">
          <button type="button" className="uc-btn" data-size="icon" aria-label="Zoom out" onClick={() => zoom.current?.zoomOut()} disabled={scale <= 1}>
            <ChromeIcon name="minus" />
          </button>
          <button type="button" className="uc-btn" data-size="icon" aria-label="Zoom in" onClick={() => zoom.current?.zoomIn()}>
            <ChromeIcon name="plus" />
          </button>
          <button type="button" className="uc-btn" data-size="icon" aria-label="Close" data-lightbox-close onClick={close}>
            <ChromeIcon name="x" />
          </button>
        </span>
      </div>
      <div ref={figure} className="uc-lightbox-figure" style={place} onPointerDown={onPointerDown} onPointerUp={onPointerUp}>
        <Suspense fallback={<img className="uc-lightbox-img" src={picture.src} alt={picture.alt} draggable={false} />}>
          <Zoom
            key={picture.src}
            src={picture.src}
            alt={picture.alt}
            onReady={onReady}
            onScale={setScale}
            onNatural={onNatural}
            onFailed={onFailed}
          />
        </Suspense>
      </div>
      {count > 1 ? (
        <>
          <button type="button" className="uc-btn uc-lightbox-prev" data-size="icon" aria-label="Previous picture" onClick={() => go(-1)}>
            <ChromeIcon name="chevron-left" />
          </button>
          <button type="button" className="uc-btn uc-lightbox-next" data-size="icon" aria-label="Next picture" onClick={() => go(1)}>
            <ChromeIcon name="chevron-right" />
          </button>
        </>
      ) : null}
      {caption ? <p className="uc-lightbox-caption">{caption}</p> : null}
    </div>,
    document.body,
  );
}
