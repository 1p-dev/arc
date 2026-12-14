/**
 * Lightbox: any picture in a card, viewed full screen (DECISIONS 56). A click
 * or tap on a picture opens it fitted to the screen over a scrim; the picture
 * grows from its thumbnail in the fan's move (270 ms, bounce 0, transform and
 * a clip only, nothing left on it at rest) and goes back the same way.
 *
 * The move starts and ends on the thumbnail's own drawing (lane viewer-fit):
 * the pose at the thumbnail end is read from how the thumbnail draws its
 * picture (its box, object-fit, object-position and the rounded well that
 * clips it), so a `contain` product picture lands as the whole picture inside
 * its well and a `cover` one on its crop. The thumbnail's own picture is
 * hidden from the first frame the moving picture draws until the frame it
 * lands, and the two swap inside that one frame, so nothing changes at either
 * handoff. The move's clock starts on the frame that first draws it, after the
 * picture is decoded, so a slow first frame never skips the start; the scrim
 * and the viewer's chrome follow the move (`--uc-lightbox-in`). The scrim's
 * backdrop blur is on only while the picture stands still (DECISIONS 87, as
 * the fan's): it arrives once the open has landed and leaves before the
 * picture moves back.
 *
 * A picture is never shown smaller than the card drew it (DECISIONS 80, lane
 * viewer-min): fitted at the larger of its own size and the size of the whole
 * picture as its thumbnail draws it (object-fit and any transform included),
 * capped by the screen, and the moves land on that size.
 *
 * Pinch, the scroll wheel and a double click or double tap zoom, a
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
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { useHoldModal } from "@/lib/modal-open";
import { createPortal, flushSync } from "react-dom";
import { cancelFrame, frame as nextFrame } from "framer-motion";
import { ChromeIcon } from "./icons";
import { afterAnimations, SPRING_DECK, tween, useReduce } from "./motion";
import { fitRect, fitWidthRect, fromThumbnail, isTallPicture, poseAt, readThumbnail, type Pose } from "./lightbox-geometry";
import { lockScroll } from "./scroll-lock";
import { useHitAreas } from "./hit-areas";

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

/** How far the viewer is in (0 over the thumbnail, 1 fitted): the scrim and the chrome read it as their opacity. */
const IN = "--uc-lightbox-in";

/** One frame of the move: the figure's pose (the clip carries its corners while it moves) and how far the viewer is in. */
function pose(el: HTMLElement, dialog: HTMLElement | null, start: Pose, progress: number) {
  const styles = poseAt(start, progress);
  el.style.transform = styles.transform;
  el.style.clipPath = styles.clipPath;
  el.style.borderRadius = "0px";
  dialog?.style.setProperty(IN, String(Math.min(Math.max(progress, 0), 1)));
}

/** Fitted and at rest: no transform, no clip, the viewer fully in; nothing left on the figure. */
function settle(el: HTMLElement, dialog: HTMLElement | null) {
  el.style.transform = "";
  el.style.clipPath = "";
  el.style.borderRadius = "";
  dialog?.style.removeProperty(IN);
}

export default function Lightbox({ pictures: given, index: first, opener, onClose }: LightboxProps) {
  const reduce = useReduce();
  // A picture that fails to load here leaves the set: the arrows and the counter skip it.
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const pictures = given.filter((picture) => !failed.has(picture.src));
  const [index, setIndex] = useState(() => Math.min(Math.max(first, 0), Math.max(given.length - 1, 0)));
  const [scale, setScale] = useState(1);
  // Very tall pictures open filled to width and scrolling vertically, with a toggle back to fit-to-screen.
  const [userMode, setUserMode] = useState<"width" | "fit" | null>(null);
  const [shown, setShown] = useState(false);
  // The scrim's blur: on once the picture has landed, off before it moves back (the stylesheet runs both).
  const [blurred, setBlurred] = useState(false);
  const scrim = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const dialog = useRef<HTMLDivElement>(null);
  // The viewer's buttons pressed on a touch screen, fitted as a card's are.
  useHitAreas(dialog);
  const figure = useRef<HTMLDivElement>(null);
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
  // Never smaller than the card drew it (DECISIONS 80): the img the card draws this picture in (else the opener, for
  // the picture it opened on) is read once the picture's size is known, and again when the window changes.
  const drawing = picture?.thumb ?? (index === first ? opener : null);
  const { fit, widthFit, tall } = useMemo(() => {
    if (!natural) return { fit: null, widthFit: null, tall: false };
    const shownSize = readThumbnail(drawing, natural)?.frame.picture;
    return {
      fit: fitRect(natural, viewport, shownSize),
      widthFit: fitWidthRect(natural, viewport, shownSize),
      tall: isTallPicture(natural, viewport, shownSize),
    };
  }, [natural, viewport, drawing]);
  const scrollMode = tall && (userMode ?? "width") === "width";
  const activeFit = scrollMode ? widthFit : fit;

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

  // The thumbnail's own picture is hidden while the moving picture stands in for it, and shown again in the frame
  // the moving picture lands on it. Its inline visibility is put back exactly, and always on unmount.
  const held = useRef<{ img: HTMLImageElement; before: string } | null>(null);
  const hideThumbnail = useCallback((img: HTMLImageElement | null | undefined) => {
    if (!img || held.current) return;
    held.current = { img, before: img.style.visibility };
    img.style.visibility = "hidden";
  }, []);
  const showThumbnail = useCallback(() => {
    const hold = held.current;
    held.current = null;
    if (hold) hold.img.style.visibility = hold.before;
  }, []);
  useEffect(() => showThumbnail, [showThumbnail]);

  // The thumbnail now (the page may have moved under the viewer) and the pose that puts the fitted picture on its
  // own frame.
  const toThumbnail = useCallback(() => {
    if (!activeFit) return null;
    const now = readThumbnail(opener, natural);
    if (!now) return null;
    let target = activeFit;
    if (scrollMode && figure.current && figure.current.offsetWidth > 0 && figure.current.offsetHeight > 0) {
      const box = scroller.current?.getBoundingClientRect();
      target = {
        left: (box?.left ?? 0) + figure.current.offsetLeft,
        top: (box?.top ?? activeFit.top) + figure.current.offsetTop - (scroller.current?.scrollTop ?? 0),
        width: figure.current.offsetWidth,
        height: figure.current.offsetHeight,
      };
    }
    return { img: now.img, pose: fromThumbnail(now.frame, target) };
  }, [opener, natural, activeFit, scrollMode]);

  // The move, retargetable: a close during the open runs back from where the open had got to.
  const progress = useRef(0);
  const moving = useRef<{ stop: () => void } | null>(null);
  const started = useRef(false);
  const run = useCallback(
    (to: 0 | 1, startPose: () => Pose | null, onStart: () => void, onDone: () => void) => {
      moving.current?.stop();
      const el = figure.current;
      const box = dialog.current;
      let controls: { stop: () => void } | null = null;
      // Begins inside a frame, so the clock starts with the first frame the move draws: whatever the browser does
      // before that frame (a decode, a long task) does not eat into the move and the first frame is the start pose.
      const begin = () => {
        const start = startPose();
        if (!el || !start) return onDone();
        const from = progress.current;
        pose(el, box, start, from);
        onStart();
        controls = tween(from, to, {
          ...SPRING_DECK,
          onUpdate: (value) => {
            progress.current = value;
            pose(el, box, start, value);
          },
          onComplete: () => {
            progress.current = to;
            pose(el, box, start, to);
            onDone();
          },
        });
      };
      nextFrame.read(begin);
      moving.current = {
        stop: () => {
          cancelFrame(begin);
          controls?.stop();
        },
      };
    },
    [],
  );
  useEffect(() => () => moving.current?.stop(), []);

  // Until the picture moves, the scrim and the chrome stay out and the thumbnail stays as it is (no dark frame
  // before the picture appears). Reduced motion is in at once.
  useLayoutEffect(() => {
    if (!reduce) dialog.current?.style.setProperty(IN, "0");
  }, [reduce]);

  // The first picture grows from its thumbnail once its size is known and it is decoded; a later one simply appears.
  const grown = useRef(false);
  useLayoutEffect(() => {
    const el = figure.current;
    if (!el || !activeFit || grown.current) return;
    grown.current = true;
    const thumb = toThumbnail();
    if (reduce || !thumb) {
      started.current = true;
      hideThumbnail(thumb?.img);
      progress.current = 1;
      settle(el, dialog.current);
      setShown(true);
      setBlurred(true);
      return;
    }
    // Kept out of sight until its first frame: the thumbnail is what shows until then.
    el.style.visibility = "hidden";
    const img = el.querySelector("img");
    void Promise.resolve(img?.decode?.())
      .catch(() => undefined)
      .then(() => {
        if (closing.current || !figure.current) return;
        let img: HTMLImageElement | null = null;
        run(
          1,
          () => {
            const now = toThumbnail();
            img = now?.img ?? null;
            return now?.pose ?? null;
          },
          () => {
            // The swap at the open, inside the first frame: the moving picture shows on the thumbnail's frame and the
            // thumbnail's own picture goes.
            started.current = true;
            el.style.visibility = "";
            hideThumbnail(img);
          },
          () => {
            el.style.visibility = "";
            settle(el, dialog.current);
            setShown(true);
            setBlurred(true);
          },
        );
      });
  }, [activeFit, reduce, run, toThumbnail, hideThumbnail]);

  // Another picture of the item on screen: the opener's thumbnail is itself again; back to it, hidden again.
  useEffect(() => {
    if (!started.current) return;
    if (index === first) hideThumbnail(readThumbnail(opener, null)?.img);
    else showThumbnail();
  }, [index, first, opener, hideThumbnail, showThumbnail]);

  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const el = figure.current;
    // The swap at the close, inside the frame the moving picture lands on the thumbnail's frame: the thumbnail's own
    // picture shows and the moving one goes, then the viewer unmounts.
    const finish = () => {
      showThumbnail();
      if (el) el.style.visibility = "hidden";
      onClose();
    };
    const scrolled = scrollMode && ((scroller.current?.scrollTop ?? 0) > 2 || (scroller.current?.scrollLeft ?? 0) > 2 || scale > 1);
    if (reduce || !el || !started.current || index !== first || scrolled || !toThumbnail()) {
      moving.current?.stop();
      showThumbnail();
      onClose();
      return;
    }
    zoom.current?.reset();
    const back = () => {
      if (figure.current) run(0, () => toThumbnail()?.pose ?? null, () => undefined, finish);
    };
    // Closed during the open: no blur yet, and the move runs back from where it had got to.
    if (!blurred) return back();
    // The blur leaves first; the picture moves once it has gone.
    flushSync(() => setBlurred(false));
    afterAnimations(scrim.current, back, { transitions: true });
  }, [reduce, index, first, onClose, run, toThumbnail, showThumbnail, blurred, scrollMode, scale]);

  // Esc is the viewer's: caught on the window in the capture phase, before the composer's Esc-to-stop (a document
  // capture listener) or anything else on the page can see it, and stopped there. The fan under an opened picture
  // keeps its own Esc for the next press.
  const closeNow = useRef(close);
  closeNow.current = close;
  // In the commit, not after it: the first open is a lazily loaded chunk committed on its own, and an Esc pressed
  // between the dialog's appearing and a passive effect was lost (1 run in about 50 of the ui lane's zoom test, 25 Nov
  // 2026), in a browser as much as in a test.
  useLayoutEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeNow.current();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  const zoomScroll = useCallback((next: number) => {
    const clamped = next < 1.05 ? 1 : Math.min(6, Math.round(next * 100) / 100);
    const box = scroller.current;
    if (box && box.scrollHeight > 0) {
      const ratioY = (box.scrollTop + box.clientHeight / 2) / box.scrollHeight;
      const ratioX = box.scrollWidth > 0 ? (box.scrollLeft + box.clientWidth / 2) / box.scrollWidth : 0.5;
      flushSync(() => setScale(clamped));
      box.scrollTop = Math.max(0, ratioY * box.scrollHeight - box.clientHeight / 2);
      box.scrollLeft = Math.max(0, ratioX * box.scrollWidth - box.clientWidth / 2);
    } else {
      setScale(clamped);
    }
  }, []);

  const zoomIn = useCallback(() => {
    if (scrollMode) zoomScroll(scale * 1.5);
    else if (tall) {
      zoom.current?.reset();
      setScale(1);
      setUserMode("width");
    } else zoom.current?.zoomIn();
  }, [scrollMode, tall, scale, zoomScroll]);

  const zoomOut = useCallback(() => {
    if (scale <= 1) return;
    if (scrollMode) zoomScroll(scale / 1.5);
    else zoom.current?.zoomOut();
  }, [scrollMode, scale, zoomScroll]);

  const resetZoom = useCallback(() => {
    if (scrollMode) zoomScroll(1);
    else zoom.current?.reset();
  }, [scrollMode, zoomScroll]);

  const toggleFitMode = useCallback(() => {
    if (!tall) return;
    zoom.current?.reset();
    setScale(1);
    setUserMode(scrollMode ? "fit" : "width");
  }, [tall, scrollMode]);

  const onScrollWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    zoomScroll(scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15));
  };

  const go = useCallback(
    (step: number) => {
      if (count < 2) return;
      zoom.current?.reset();
      setScale(1);
      setUserMode(null);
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
    } else if (scrollMode && scroller.current && (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "PageDown" || event.key === "PageUp")) {
      event.preventDefault();
      const page = Math.round(scroller.current.clientHeight * 0.85);
      const delta = event.key === "ArrowDown" ? 120 : event.key === "ArrowUp" ? -120 : event.key === "PageDown" ? page : -page;
      scroller.current.scrollBy({ top: delta, behavior: reduce ? "auto" : "smooth" });
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomIn();
    } else if (event.key === "-") {
      event.preventDefault();
      zoomOut();
    } else if (event.key === "0") {
      event.preventDefault();
      resetZoom();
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
  const scrollPlace: CSSProperties = widthFit && natural
    ? {
        width: Math.round(widthFit.width * scale),
        maxWidth: scale > 1 ? "none" : "100%",
        aspectRatio: `${natural.width} / ${natural.height}`,
      }
    : { visibility: "hidden" };
  return createPortal(
    <div
      ref={dialog}
      className="ui-card uc-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={count > 1 ? `Picture ${at + 1} of ${count}${picture.alt ? `: ${picture.alt}` : ""}` : picture.alt || "Picture"}
      data-layout={scrollMode ? "scroll" : "fit"}
      data-caption={caption ? "true" : undefined}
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
      <div ref={scrim} className="uc-lightbox-scrim" data-blur={blurred ? "on" : undefined} onClick={close} />
      <div className="uc-lightbox-bar">
        <span className="uc-lightbox-count uc-tnum" aria-hidden={count < 2 ? "true" : undefined}>
          {count > 1 ? `${at + 1} / ${count}` : ""}
        </span>
        <span className="uc-lightbox-tools">
          {/* Held, not disabled, at the fitted size: a disabled button drops the focus it holds, and the trap with it. */}
          <button type="button" className="uc-btn" data-size="icon" aria-label="Zoom out" onClick={zoomOut} aria-disabled={scale <= 1 ? "true" : undefined}>
            <ChromeIcon name="minus" />
          </button>
          <button type="button" className="uc-btn" data-size="icon" aria-label="Zoom in" onClick={zoomIn}>
            <ChromeIcon name="plus" />
          </button>
          {tall ? (
            <button
              type="button"
              className="uc-btn"
              data-size="icon"
              aria-label={scrollMode ? "Fit to screen" : "Fill width"}
              title={scrollMode ? "Fit to screen" : "Fill width"}
              onClick={toggleFitMode}
            >
              <ChromeIcon name={scrollMode ? "minimize-2" : "maximize-2"} />
            </button>
          ) : null}
          <button type="button" className="uc-btn" data-size="icon" aria-label="Close" data-lightbox-close onClick={close}>
            <ChromeIcon name="x" />
          </button>
        </span>
      </div>
      {scrollMode ? (
        <div
          ref={scroller}
          className="uc-lightbox-scroll"
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
          onWheel={onScrollWheel}
        >
          <div
            ref={figure}
            className="uc-lightbox-figure"
            style={scrollPlace}
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onDoubleClick={() => zoomScroll(scale > 1 ? 1 : 2)}
          >
            <img className="uc-lightbox-img" src={picture.src} alt={picture.alt} draggable={false} onError={onFailed} />
          </div>
        </div>
      ) : (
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
      )}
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
