import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * How the About card's grid of the provider's pages is laid out: how many
 * columns it has, and which links are too wide for one of them.
 */
export type LinkGridLayout = { columns: number; wide: ReadonlySet<string> };

const UNMEASURED: LinkGridLayout = { columns: 0, wide: new Set() };

/**
 * The layout from what the browser measured: the grid's column tracks and each
 * link's width on one line, by key. A link wider than a column is wide.
 */
export function measureLinkGrid(tracks: readonly number[], widths: ReadonlyMap<string, number>): LinkGridLayout {
  const column = tracks[0];
  if (column === undefined) return UNMEASURED;
  const wide = new Set<string>();
  for (const [key, width] of widths) if (width > column) wide.add(key);
  return { columns: tracks.length, wide };
}

/**
 * The links in the order they sit, and which of them span the grid as a row of
 * their own. Those that fit a column come first, in their own order, so the
 * columns above stay even; an odd one left over at their end spans, rather
 * than sitting alone in the first column; then each wide link spans, so its
 * label stays on one line.
 */
export function arrangeLinks<T extends { key: string }>(
  links: readonly T[],
  layout: LinkGridLayout,
): Array<{ link: T; span: boolean }> {
  const fit = links.filter((link) => !layout.wide.has(link.key));
  const wide = links.filter((link) => layout.wide.has(link.key));
  const leftOver = layout.columns > 1 && fit.length % layout.columns === 1 ? fit[fit.length - 1] : undefined;
  return [...fit.map((link) => ({ link, span: link === leftOver })), ...wide.map((link) => ({ link, span: true }))];
}

function sameLayout(a: LinkGridLayout, b: LinkGridLayout): boolean {
  return a.columns === b.columns && a.wide.size === b.wide.size && [...a.wide].every((key) => b.wide.has(key));
}

/**
 * Measures the grid under `gridRef` before it paints, and again whenever the
 * grid or a link changes size (the panel's width, a phone turned, the web font
 * arriving). Each link carries its key in `data-link-key` and keeps to one line
 * while it fits a column, so its width is its label's. A wide link that wraps
 * at the full width still measures wider than a column, so the answer holds
 * steady. `linksKey` changes when the links do.
 */
export function useLinkGridLayout(gridRef: RefObject<HTMLElement>, linksKey: string): LinkGridLayout {
  const [layout, setLayout] = useState<LinkGridLayout>(UNMEASURED);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const anchors = () => Array.from(grid.querySelectorAll<HTMLElement>("[data-link-key]"));
    const measure = () => {
      const tracks = getComputedStyle(grid).gridTemplateColumns.split(" ").map(parseFloat).filter(Number.isFinite);
      // Layout widths, not the bounding box: the dialog scales as it opens.
      const widths = new Map(anchors().map((anchor) => [anchor.dataset.linkKey ?? "", anchor.offsetWidth] as const));
      const next = measureLinkGrid(tracks, widths);
      setLayout((current) => (sameLayout(current, next) ? current : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    for (const anchor of anchors()) observer.observe(anchor);
    return () => observer.disconnect();
  }, [gridRef, linksKey]);
  return layout;
}
