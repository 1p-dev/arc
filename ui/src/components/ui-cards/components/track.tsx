/**
 * The segmented track Segmented and Tabs share (DECISIONS 28a; MOTION-AND-SURFACES,
 * "Segmented control with a contained sliding thumb"; dev-skills ui-components and
 * ui-motion, "Selection pill between items").
 *
 * A muted pill sized to its items and never wider than its container (`uc-track`),
 * holding one row (`uc-track-row`, the Radix group or tablist) of items whose
 * labels only change colour, and one thumb that belongs to the row: the row
 * measures the chosen item and the thumb slides to its position and width with a
 * bounce-0 spring on a layer below the labels, so it never passes over or behind
 * a neighbour. When the items do not fit, the row scrolls sideways and the pill
 * fades the side that has more, the chosen item is scrolled into view, and an
 * item whose label is cut short carries the whole label as its tooltip.
 *
 * The rules are in styles/surfaces.css, written once for both components.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import { SPRING_QUICK, useReduce } from "./motion";

/** The width of the fade at a clipped edge; a chosen item is scrolled clear of it. */
const FADE = 24;

export type ThumbBox = { x: number; width: number };

export type Track = {
  /** The pill: carries `data-fade-left` and `data-fade-right` while the row is clipped on that side. */
  frame: (element: HTMLDivElement | null) => void;
  /** The row that scrolls: the thumb's and the items' positioned parent. */
  row: (element: HTMLElement | null) => void;
  /** The ref for the item with this key. */
  item: (key: string) => (element: HTMLElement | null) => void;
  /** The item drawn for this key, to move focus to it. */
  element: (key: string) => HTMLElement | null;
  /** Where the thumb sits under the chosen item, once measured. */
  box: ThumbBox | null;
  /** The thumb, to draw first in the row: a soft raised chip below the labels, sliding with a bounce-0 spring, instant under reduced motion. */
  thumb: ReactNode;
};

/**
 * Measure the chosen item for the thumb and keep the fades true to the scroll
 * position. `keys` are the items in order; `chosen` is the key under the thumb.
 */
export function useTrack(keys: readonly string[], chosen: string): Track {
  const reduce = useReduce();
  const frameEl = useRef<HTMLDivElement | null>(null);
  const rowEl = useRef<HTMLElement | null>(null);
  const items = useRef<Record<string, HTMLElement | null>>({});
  const [box, setBox] = useState<ThumbBox | null>(null);
  const settled = useRef(false);
  const signature = keys.join("\u0000");

  /** Which sides of the row hold items out of view, read physically so a right-to-left card fades the right sides. */
  const fades = useCallback(() => {
    const frame = frameEl.current;
    const row = rowEl.current;
    if (!frame || !row) return;
    const box = row.getBoundingClientRect();
    let left = false;
    let right = false;
    if (row.scrollWidth > row.clientWidth + 1) {
      for (const element of Object.values(items.current)) {
        if (!element) continue;
        const rect = element.getBoundingClientRect();
        if (rect.left < box.left - 1) left = true;
        if (rect.right > box.right + 1) right = true;
      }
    }
    frame.toggleAttribute("data-fade-left", left);
    frame.toggleAttribute("data-fade-right", right);
  }, []);

  /** The thumb under the chosen item, and a tooltip on every item whose label is cut short. */
  const measure = useCallback(() => {
    for (const element of Object.values(items.current)) {
      if (!element) continue;
      const label = element.querySelector<HTMLElement>(".uc-track-label") ?? element;
      if (label.scrollWidth > label.clientWidth + 1) element.setAttribute("title", label.textContent ?? "");
      else element.removeAttribute("title");
    }
    const element = items.current[chosen];
    if (element && rowEl.current) {
      const next = { x: element.offsetLeft, width: element.offsetWidth };
      setBox((last) => (last && last.x === next.x && last.width === next.width ? last : next));
    }
    fades();
  }, [chosen, fades]);

  useLayoutEffect(() => {
    measure();
  }, [measure, signature]);

  // A chosen item under a fade, or out of view, is brought clear of it: at once on the first measure, smoothly after.
  useEffect(() => {
    const row = rowEl.current;
    const element = items.current[chosen];
    if (!row || !element || row.scrollWidth <= row.clientWidth + 1) {
      settled.current = true;
      return;
    }
    // The visible part of the row is what the fades leave clear (the fades were just set by the measure).
    const frame = frameEl.current;
    const box = row.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const start = box.left + (frame?.hasAttribute("data-fade-left") ? FADE : 0);
    const end = box.right - (frame?.hasAttribute("data-fade-right") ? FADE : 0);
    let delta = 0;
    if (rect.left < start) delta = rect.left - start;
    else if (rect.right > end) delta = rect.right - end;
    if (Math.abs(delta) > 1 && typeof row.scrollBy === "function") row.scrollBy({ left: delta, behavior: reduce || !settled.current ? "auto" : "smooth" });
    settled.current = true;
  }, [chosen, signature, reduce]);

  useEffect(() => {
    const row = rowEl.current;
    if (!row) return;
    row.addEventListener("scroll", fades, { passive: true });
    let observer: ResizeObserver | undefined;
    if ("ResizeObserver" in window) {
      observer = new ResizeObserver(() => measure());
      observer.observe(row);
      // An item's width moves with its font and label, which the row's own size need not show.
      for (const element of Object.values(items.current)) if (element) observer.observe(element);
    }
    return () => {
      row.removeEventListener("scroll", fades);
      observer?.disconnect();
    };
  }, [measure, fades, signature]);

  const frame = useCallback((element: HTMLDivElement | null) => {
    frameEl.current = element;
  }, []);
  const row = useCallback((element: HTMLElement | null) => {
    rowEl.current = element;
  }, []);
  const item = useCallback(
    (key: string) => (element: HTMLElement | null) => {
      items.current[key] = element;
    },
    [],
  );
  const element = useCallback((key: string) => items.current[key] ?? null, []);
  const thumb = box ? <motion.span className="uc-track-thumb" aria-hidden="true" initial={false} animate={{ x: box.x, width: box.width }} transition={reduce ? { duration: 0 } : SPRING_QUICK} /> : null;
  return { frame, row, item, element, box, thumb };
}
