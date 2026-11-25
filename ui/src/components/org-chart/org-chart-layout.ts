import type { OrgChartNode } from "./types";

/**
 * How wide the trays of an org chart are drawn: the one layout decision the chart makes from the box it sits in. A
 * tray is the wrapping block a node's many childless nodes gather in (`OrgChartTree`); left to the browser it wraps at
 * a fixed width, and a lead with a hundred workers became a tall, thin strip that fitted only at a fifth of life size
 * (25 Nov 2026). Instead every tray takes the same number of columns, the one at which
 * the whole chart fits its box at the largest zoom: wide rows in a wide page, fewer in a side panel. Pure: sizes come
 * from the constants below, which match the classes the tree draws with.
 */

/** A node's width (`w-28`), and about the height it takes: a name of two lines (three at most) and a line under it. */
export const NODE_W = 112;
export const NODE_H = 128;
/** Between the nodes of a tray (`gap-2`), and the tray's own padding (`p-3`). */
const TRAY_GAP = 8;
const TRAY_PAD = 12;
/** The room either side of a node in a row of branches (`px-2`), and the stub above it (`pt-4`). */
const ROW_SIDE = 8;
const LINK = 16;
/** Between the trees of the top row (`gap-6`). */
const TOP_GAP = 24;

/** More nodes under one than this, none with nodes of their own, gather in a tray. */
export const ROW_LIMIT = 3;
/** The fewest and the most columns a tray takes. */
export const MIN_TRAY_COLUMNS = 3;
export const MAX_TRAY_COLUMNS = 12;
/** Columns when the box is not known yet: about the old fixed width. */
export const DEFAULT_TRAY_COLUMNS = 4;

/** Whether the nodes under this one are drawn as a tray. */
export function isTray(node: OrgChartNode): boolean {
  const below = node.children ?? [];
  return below.length > ROW_LIMIT && below.every((child) => (child.children?.length ?? 0) === 0);
}

type Size = { width: number; height: number };

/** A tray's size with `count` nodes in rows of `columns`. */
export function traySize(count: number, columns: number): Size {
  const across = Math.max(1, Math.min(count, columns));
  const rows = Math.ceil(count / across);
  return { width: across * NODE_W + (across - 1) * TRAY_GAP + TRAY_PAD * 2, height: rows * NODE_H + (rows - 1) * TRAY_GAP + TRAY_PAD * 2 };
}

/** A branch's size: the node, and under it its tray or its row of branches. */
function branchSize(node: OrgChartNode, columns: number): Size {
  const below = node.children ?? [];
  if (below.length === 0) return { width: NODE_W, height: NODE_H };
  if (isTray(node)) {
    const tray = traySize(below.length, columns);
    return { width: Math.max(NODE_W, tray.width), height: NODE_H + LINK + tray.height };
  }
  let width = 0;
  let height = 0;
  for (const child of below) {
    const size = branchSize(child, columns);
    width += size.width + ROW_SIDE * 2;
    height = Math.max(height, size.height);
  }
  return { width: Math.max(NODE_W, width), height: NODE_H + LINK + LINK + height };
}

/** The whole chart's size at `columns`, its top row side by side. */
export function chartSize(nodes: readonly OrgChartNode[], columns: number): Size {
  let width = 0;
  let height = 0;
  nodes.forEach((node, index) => {
    const size = branchSize(node, columns);
    width += size.width + (index > 0 ? TOP_GAP : 0);
    height = Math.max(height, size.height);
  });
  return { width, height };
}

function hasTray(nodes: readonly OrgChartNode[]): boolean {
  return nodes.some((node) => isTray(node) || hasTray(node.children ?? []));
}

/**
 * The columns every tray takes in a box of `frame` size: the count at which the whole chart fits the box at the
 * largest zoom, the fewer columns on a tie. The default for a box not measured yet, or a chart with no tray.
 */
export function trayColumns(nodes: readonly OrgChartNode[], frame: Size | null): number {
  if (!frame || frame.width <= 0 || frame.height <= 0 || !hasTray(nodes)) return DEFAULT_TRAY_COLUMNS;
  let best = DEFAULT_TRAY_COLUMNS;
  let bestZoom = -1;
  for (let columns = MIN_TRAY_COLUMNS; columns <= MAX_TRAY_COLUMNS; columns += 1) {
    const size = chartSize(nodes, columns);
    const zoom = Math.min(frame.width / size.width, frame.height / size.height);
    // A clear gain only: a column more for less than a hair of zoom is not worth the wider rows.
    if (zoom > bestZoom * 1.001) {
      best = columns;
      bestZoom = zoom;
    }
  }
  return best;
}
