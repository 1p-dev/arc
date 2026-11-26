/**
 * What the specs of a `PanViewport` surface (the agent map, the org chart) share: where a box's middle is, and a
 * point on the board between the nodes, where a grab starts, since a press on a node is the node's own.
 */
import type { Locator } from "@playwright/test";

type Box = { x: number; y: number; width: number; height: number } | null;

/** The middle of an element's box on screen. */
export function middle(box: Box): { x: number; y: number } {
  if (!box) throw new Error("the element has no box on screen");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** The first point inside the viewport, row by row, that is over no button or link. */
export async function boardPoint(viewport: Locator): Promise<{ x: number; y: number }> {
  const point = await viewport.evaluate((el) => {
    const frame = el.getBoundingClientRect();
    for (let y = frame.top + 12; y < frame.bottom - 12; y += 8) {
      for (let x = frame.left + 12; x < frame.right - 12; x += 8) {
        const hit = document.elementFromPoint(x, y);
        if (hit && el.contains(hit) && !hit.closest("button, a")) return { x, y };
      }
    }
    return null;
  });
  if (!point) throw new Error("no board between the nodes");
  return point;
}

/** How far the viewport can scroll each way, and where it is. */
export function scrollOf(viewport: Locator): Promise<{ rangeX: number; rangeY: number; left: number; top: number }> {
  return viewport.evaluate((el) => ({
    rangeX: el.scrollWidth - el.clientWidth,
    rangeY: el.scrollHeight - el.clientHeight,
    left: el.scrollLeft,
    top: el.scrollTop,
  }));
}

/**
 * The zoomed picture's edges inside its box, in px from the box's own top left (the scaled layer, `PanViewport`). Since
 * 25 Nov 2026 a zoomed picture has half the box of drag room round it (`usePanZoom`), so the scroll offsets and range
 * measure the room too: "the chart starts at its top" is `top` 0, and "the whole chart is in the box" is its edges
 * inside, never `scrollTop` 0 or a zero scroll range.
 */
export function pictureBox(viewport: Locator): Promise<{ left: number; top: number; right: number; bottom: number; width: number; height: number }> {
  return viewport.evaluate((el) => {
    const layer = el.querySelector(":scope > div > div");
    const frame = el.getBoundingClientRect();
    const box = layer?.getBoundingClientRect() ?? frame;
    return {
      left: box.left - frame.left - el.clientLeft,
      top: box.top - frame.top - el.clientTop,
      right: box.right - frame.left - el.clientLeft,
      bottom: box.bottom - frame.top - el.clientTop,
      width: el.clientWidth,
      height: el.clientHeight,
    };
  });
}
