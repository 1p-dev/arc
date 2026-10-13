// A long body shown as its first few lines, with a small "Show more" under it
// that opens the rest at once, and "Show less" to fold it again. By default the
// cut is three lines: two read whole and the third fades out (operator,
// 2026-10-13: "reduce teammate chats to 2 lines with the 3 fading out").
//
// Clamped by RENDERED height, never by characters, so it holds for any markdown
// (headings, lists, code blocks, tables, pictures): the cut is `lines` times the
// body's own line height, read off the rendered `.prose` (the Rider panel sets a
// smaller one). The children render once and the toggle never re-renders them:
// folded only adds a height limit, a clip and a fade at the cut, so opening shows
// exactly what an unclamped body draws, with no animation.
//
// The link shows only when the body really runs past the cut, by more than half
// a line: a "Show more" that reveals a sliver is noise. It is measured before
// paint and again whenever the body's box changes size (a new width, a picture
// that loaded), through a ResizeObserver on the body.
//
// Nothing is taken out of the DOM: a screen reader reads the whole body, copy
// actions keep copying their own full text, and keyboard focus moving into the
// clipped part (Tab to a link under the cut) opens the body so focus is never
// on something nobody can see. Open or folded survives the row remounting while
// the thread streams (`useStableToggle`, keyed by the caller).
import { useCallback, useId, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { useStableToggle } from "@/components/assistant-ui/thread/disclosure";
import { cn } from "@/lib/utils";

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
  children,
}: {
  /** Names this body for its open state, stable across remounts. */
  storeKey: string;
  lines?: number;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const boxId = useId();
  const [expanded, toggle] = useStableToggle(`show-more:${storeKey}`);
  // The cut in pixels when the body runs past it, null when it fits.
  const [cutPx, setCutPx] = useState<number | null>(null);

  const measure = useCallback(() => {
    const content = contentRef.current;
    if (!content) return;
    const lineHeight = lineHeightOf(content.querySelector(".prose") ?? content);
    const cut = Math.round(lineHeight * lines);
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
        // drag) over `overflow-hidden` for a browser without it. The fade is
        // a mask, so the card's tint shows through on any background.
        className={cn(
          folded &&
            "overflow-hidden overflow-clip [-webkit-mask-image:linear-gradient(to_bottom,black_calc(100%-1.25rem),transparent)] [mask-image:linear-gradient(to_bottom,black_calc(100%-1.25rem),transparent)]",
        )}
        style={folded ? { maxHeight: cutPx } : undefined}
        onFocus={openOnHiddenFocus}
      >
        <div ref={contentRef}>{children}</div>
      </div>
      {cutPx !== null ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={boxId}
          onClick={onToggle}
          data-show-more-toggle="true"
          className="-mx-1 mt-1 rounded-sm px-1 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
    </>
  );
}
