// A long body shown as its first three lines, with "Show more" at the end of the
// third line, standing on the body's own fill so the line is cut short to make
// room for it, and "Show less" under the body once it is open (operator,
// 2026-10-13: "reduce teammate chats to 2 lines", then "instead of fading it
// out, put the show more at the end of the 3rd line after the text (cut the
// text out with a truncate leaving enough room)").
//
// Clamped by RENDERED height, never by characters, so it holds for any markdown
// (headings, lists, code blocks, tables, pictures): the cut is `lines` times the
// body's own line height, read off the rendered `.prose` (the Sidekick panel sets a
// smaller one). The children render once and the toggle never re-renders them:
// folded only adds a height limit, a clip and a fade at the cut, so opening shows
// exactly what an unclamped body draws, with no animation.
//
// The link shows only when the body really runs past the cut, by more than half
// a line: a "Show more" that reveals a sliver is noise. It is measured before
// paint and again whenever the body's box changes size (a new width, a picture
// that loaded), through a ResizeObserver on the body. Folded, the link lies over
// the last line's end on an opaque patch of the caller's fill (`fillClassName`,
// the card's own tint), after an ellipsis, so the words under it are cut, not
// faded (ruling 4: nothing translucent over or under text).
//
// Nothing is taken out of the DOM: a screen reader reads the whole body, copy
// actions keep copying their own full text, and keyboard focus moving into the
// clipped part (Tab to a link under the cut) opens the body so focus is never
// on something nobody can see. Open or folded survives the row remounting while
// the thread streams (`useStableToggle`, keyed by the caller).
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode, type RefObject } from "react";
import { useStableToggle } from "@/components/assistant-ui/thread/disclosure";
import { cn } from "@/lib/utils";

/** A press on one of these inside the card is its own, never the card's open or close. */
const OWN_PRESS = "a, button, input, textarea, select, summary, label, [role='button'], [role='link'], [contenteditable='true']";

/** How much past the cut the body must run before it is folded, in lines. */
const SLACK_LINES = 0.5;
/** `leading-relaxed`, the chat body's own, for a line height the browser reports as `normal`. */
const FALLBACK_LEADING = 1.625;

function lineHeightOf(element: Element): number {
  const style = getComputedStyle(element);
  const lineHeight = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;
  const fontSize = Number.parseFloat(style.fontSize);
  return (Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 15) * FALLBACK_LEADING;
}

export function ShowMoreClamp({
  storeKey,
  lines = 3,
  fillClassName = "bg-background",
  surfaceRef,
  children,
}: {
  /** Names this body for its open state, stable across remounts. */
  storeKey: string;
  lines?: number;
  /** The body's own opaque fill, which the folded link stands on so it cuts the last line cleanly. */
  fillClassName?: string;
  /**
   * The card the body sits in: a press anywhere on it opens or folds the body
   * (operator, 2026-10-13: "for 'show more' cards we should allow clicking to
   * expand / contract (anywhere on card)"). Defaults to the body itself.
   */
  surfaceRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const boxId = useId();
  const [expanded, toggle] = useStableToggle(`show-more:${storeKey}`);
  // The cut in pixels when the body runs past it, null when it fits.
  const [cutPx, setCutPx] = useState<number | null>(null);
  // One line of the body, the height of the folded link's patch.
  const [linePx, setLinePx] = useState(24);

  const measure = useCallback(() => {
    const content = contentRef.current;
    if (!content) return;
    const lineHeight = lineHeightOf(content.querySelector(".prose") ?? content);
    const cut = Math.round(lineHeight * lines);
    setLinePx(Math.round(lineHeight));
    // The content's own height is its natural one: the limit sits on the box around it.
    setCutPx(content.offsetHeight > cut + lineHeight * SLACK_LINES ? cut : null);
  }, [lines]);

  useLayoutEffect(() => {
    measure();
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(content);
    return () => observer.disconnect();
  }, [measure]);

  const folded = cutPx !== null && !expanded;

  // A press anywhere on the card opens or folds it, while it can fold: not a
  // press on its own links and buttons, and not the end of a drag that
  // selected words to copy. The "Show more" and "Show less" buttons stay the
  // keyboard's way in.
  const foldable = cutPx !== null;
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    const surface = surfaceRef?.current ?? boxRef.current;
    if (!surface || !foldable) return;
    const onPress = (event: MouseEvent) => {
      if (event.button !== 0 || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest(OWN_PRESS)) return;
      if ((window.getSelection?.()?.toString() ?? "") !== "") return;
      toggleRef.current();
    };
    const cursor = surface.style.cursor;
    surface.style.cursor = "pointer";
    surface.addEventListener("click", onPress);
    return () => {
      surface.removeEventListener("click", onPress);
      surface.style.cursor = cursor;
    };
  }, [surfaceRef, foldable]);

  const openOnHiddenFocus = (event: FocusEvent<HTMLDivElement>) => {
    const box = boxRef.current;
    if (!folded || !box || !(event.target instanceof Element)) return;
    if (event.target.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom) toggle();
  };

  const onToggle = () => {
    const folding = expanded;
    toggle();
    // Folding a long body pulls the page up under the reader; bring the start
    // of the body back into view if it went above the top.
    if (folding) requestAnimationFrame(() => boxRef.current?.scrollIntoView?.({ block: "nearest" }));
  };

  return (
    <>
      <div
        ref={boxRef}
        id={boxId}
        data-show-more={cutPx === null ? "fits" : expanded ? "expanded" : "folded"}
        // `overflow-clip` (never scrolls, not even for focus or a selection
        // drag) over `overflow-hidden` for a browser without it.
        className={cn(folded && "relative overflow-hidden overflow-clip")}
        style={folded ? { maxHeight: cutPx } : undefined}
        onFocus={openOnHiddenFocus}
      >
        <div ref={contentRef}>{children}</div>
        {folded ? (
          // The last line's end: an ellipsis and the link on the body's own
          // opaque fill, so the words under it stop short of it.
          <button
            type="button"
            aria-expanded={false}
            aria-controls={boxId}
            onClick={onToggle}
            data-show-more-toggle="true"
            style={{ height: linePx }}
            className={cn(
              "absolute bottom-0 right-0 flex items-center gap-1 rounded-l-sm pl-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              fillClassName,
            )}
          >
            <span aria-hidden="true" className="text-foreground">&hellip;</span>
            <span className="hover:underline">Show more</span>
          </button>
        ) : null}
      </div>
      {cutPx !== null && expanded ? (
        <button
          type="button"
          aria-expanded
          aria-controls={boxId}
          onClick={onToggle}
          data-show-more-toggle="true"
          className="-mx-1 mt-1 rounded-sm px-1 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Show less
        </button>
      ) : null}
    </>
  );
}
