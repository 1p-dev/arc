import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * How the About card's grid of the provider's pages is laid out: how many
 * columns it has, and how many of them each link too wide for one spans, by
 * key (a link that fits one column is not listed).
 */
export type LinkGridLayout = { columns: number; spans: ReadonlyMap<string, number> };

const UNMEASURED: LinkGridLayout = { columns: 0, spans: new Map() };

/**
 * The layout from what the browser measured: the grid's column tracks, the gap
 * between them and each link's width on one line, by key. A link spans as few
 * columns as hold its label on one line, and never more than the grid has.
 */
export function measureLinkGrid(tracks: readonly number[], gap: number, widths: ReadonlyMap<string, number>): LinkGridLayout {
  const column = tracks[0];
  if (column === undefined) return UNMEASURED;
  const columns = tracks.length;
  const spans = new Map<string, number>();
  for (const [key, width] of widths) {
    const span = Math.min(columns, Math.ceil((width + gap) / (column + gap)));
    if (span > 1) spans.set(key, span);
  }
  return { columns, spans };
}

/**
 * The links in the order they sit, each with the columns it spans. Those that
 * fit a column come first, in their own order, so the rows above stay even;
 * then the wider ones, in their own order, each across as many columns as its
 * label needs, filling the last row where there is room.
 */
export function arrangeLinks<T extends { key: string }>(
  links: readonly T[],
  layout: LinkGridLayout,
): Array<{ link: T; span: number }> {
  const span = (link: T) => layout.spans.get(link.key) ?? 1;
  return [...links.filter((link) => span(link) === 1), ...links.filter((link) => span(link) > 1)].map((link) => ({
    link,
    span: span(link),
  }));
}

function sameLayout(a: LinkGridLayout, b: LinkGridLayout): boolean {
  return (
    a.columns === b.columns && a.spans.size === b.spans.size && [...a.spans].every(([key, span]) => b.spans.get(key) === span)
  );
}

/**
 * Measures the grid under `gridRef` before it paints, and again whenever the
 * grid or a link changes size (the panel's width, a phone turned, the web font
 * arriving). Each link carries its key in `data-link-key` and keeps to one line
 * unless it spans the whole row, so its width is its label's. A link across
 * the whole row that wraps there still measures the whole row, so the answer
 * holds steady. `linksKey` changes when the links do.
 */
export function useLinkGridLayout(gridRef: RefObject<HTMLElement>, linksKey: string): LinkGridLayout {
  const [layout, setLayout] = useState<LinkGridLayout>(UNMEASURED);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const anchors = () => Array.from(grid.querySelectorAll<HTMLElement>("[data-link-key]"));
    const measure = () => {
      const style = getComputedStyle(grid);
      const tracks = style.gridTemplateColumns.split(" ").map(parseFloat).filter(Number.isFinite);
      // Layout widths, not the bounding box: the dialog scales as it opens.
      const widths = new Map(anchors().map((anchor) => [anchor.dataset.linkKey ?? "", anchor.offsetWidth] as const));
      const next = measureLinkGrid(tracks, parseFloat(style.columnGap) || 0, widths);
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
