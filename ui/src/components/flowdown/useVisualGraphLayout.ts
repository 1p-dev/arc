import { useMemo } from "react";
import type { FlowGraph, FlowCard, FlowLine, FlowLineKind } from "@flowdown/visualGraph.js";

// ---------------------------------------------------------------------------
// Visual graph layout
// ---------------------------------------------------------------------------
//
// Pure function: given a FlowGraph and a map of measured card heights,
// produce positions for each card plus line geometry.
//
// Layer assignment: longest forward path from any root. Forward edges are
// everything except `goto-backward` (backward loops shouldn't push a node
// deeper; they're drawn as curved arrows separately).
//
// Column assignment: within a layer, distribute cards symmetrically around
// the spine. Branch children of the same decision end up on the same layer
// as any fallthrough targets, so the graph shows "after this IF, here are
// all the possible next cards" clearly.
//
// No fancy shape logic. All cards are rectangles; layout only cares about
// positions and line paths.

export const CARD_WIDTH = 300;
export const GAP_Y = 60;
export const GAP_X = 60;
export const PAD_L = 80;
export const PAD_T = 80;
const DEFAULT_CARD_HEIGHT = 140;

export interface CardPosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutLine {
  line: FlowLine;
  /** Bezier control points for the SVG path. */
  path: { p0: Point; p1: Point; p2: Point; p3: Point };
  /** Tangent angle at the end, for arrow rotation. */
  endAngle: number;
}

interface Point {
  x: number;
  y: number;
}

export interface StepGroupBox {
  stepName: string;
  stepIndex: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutResult {
  positions: Map<string, CardPosition>;
  lines: LayoutLine[];
  stepGroups: StepGroupBox[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/**
 * Compute layout. Pure, no DOM.
 */
export function layoutVisualGraph(
  graph: FlowGraph,
  measurements: Map<string, number>,
): LayoutResult {
  const positions = new Map<string, CardPosition>();
  if (graph.cards.length === 0) {
    return {
      positions,
      lines: [],
      stepGroups: [],
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    };
  }

  // ---- Phase A: Build forward-edge adjacency (outgoing + incoming) ----
  const forwardEdgesFrom = new Map<string, string[]>();
  const forwardEdgesTo = new Map<string, string[]>();
  for (const c of graph.cards) {
    forwardEdgesFrom.set(c.id, []);
    forwardEdgesTo.set(c.id, []);
  }
  for (const e of graph.lines) {
    if (e.kind === "goto-backward") continue; // backward loops don't affect layering
    forwardEdgesFrom.get(e.from)?.push(e.to);
    forwardEdgesTo.get(e.to)?.push(e.from);
  }

  // ---- Phase B: Layer assignment (longest forward path from any root) ----
  const layer = new Map<string, number>();
  for (const c of graph.cards) layer.set(c.id, 0);

  // Walk in doc order so forward edges always propagate upward-in-layer.
  // This converges in one pass because GOTO targets have stepIndex > source
  // stepIndex (for forward GOTOs), so their eventual layer is always
  // max(incoming)+1.
  for (const c of graph.cards) {
    const cLayer = layer.get(c.id) ?? 0;
    const targets = forwardEdgesFrom.get(c.id) ?? [];
    for (const t of targets) {
      const existing = layer.get(t) ?? 0;
      if (existing < cLayer + 1) layer.set(t, cLayer + 1);
    }
  }

  // ---- Phase C: Group by layer, preserving doc order within each ----
  const byLayer = new Map<number, FlowCard[]>();
  for (const c of graph.cards) {
    const l = layer.get(c.id) ?? 0;
    if (!byLayer.has(l)) byLayer.set(l, []);
    byLayer.get(l)!.push(c);
  }
  const sortedLayers = Array.from(byLayer.keys()).sort((a, b) => a - b);

  // ---- Phase B.5: Barycentric reordering to reduce edge crossings ----
  //
  // Classic Sugiyama-style heuristic: for each layer (alternating top-down /
  // bottom-up sweeps), reorder nodes by the mean position of their neighbours
  // in the adjacent layer. After a few sweeps this converges to a layout
  // with few crossings. Error/timeout docked cards stay at the end of their
  // layer (they always route to the right regardless of barycenter).
  const posIndex = new Map<string, number>();
  for (const l of sortedLayers) {
    byLayer.get(l)!.forEach((n, i) => posIndex.set(n.id, i));
  }
  const SWEEPS = 6;
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    const downSweep = sweep % 2 === 0;
    const order = downSweep ? sortedLayers : [...sortedLayers].reverse();
    for (const l of order) {
      const nodes = byLayer.get(l)!;
      const main = nodes.filter((n) => n.kind !== "error" && n.kind !== "timeout");
      const docked = nodes.filter((n) => n.kind === "error" || n.kind === "timeout");
      const barycenter = new Map<string, number>();
      for (const node of main) {
        const neighbours = downSweep
          ? forwardEdgesTo.get(node.id) ?? []
          : forwardEdgesFrom.get(node.id) ?? [];
        if (neighbours.length === 0) {
          barycenter.set(node.id, posIndex.get(node.id) ?? 0);
          continue;
        }
        let sum = 0;
        let count = 0;
        for (const nb of neighbours) {
          const p = posIndex.get(nb);
          if (p !== undefined) { sum += p; count++; }
        }
        barycenter.set(node.id, count > 0 ? sum / count : posIndex.get(node.id) ?? 0);
      }
      main.sort((a, b) => {
        const diff = (barycenter.get(a.id) ?? 0) - (barycenter.get(b.id) ?? 0);
        if (diff !== 0) return diff;
        return (posIndex.get(a.id) ?? 0) - (posIndex.get(b.id) ?? 0);
      });
      const merged = [...main, ...docked];
      byLayer.set(l, merged);
      merged.forEach((n, i) => posIndex.set(n.id, i));
    }
  }

  // Column assignment: symmetric around 0 for odd counts, straddling 0 for even.
  // Error/timeout cards are pushed out to +1 column (docked right) so they
  // don't jostle the main flow.
  const columns = new Map<string, number>();
  let minCol = 0;
  for (const l of sortedLayers) {
    const nodes = byLayer.get(l)!;
    // Separate main-flow from side-docked (error/timeout)
    const main = nodes.filter((n) => n.kind !== "error" && n.kind !== "timeout");
    const docked = nodes.filter((n) => n.kind === "error" || n.kind === "timeout");
    const n = main.length;
    main.forEach((node, i) => {
      const col = i - (n - 1) / 2;
      columns.set(node.id, col);
      if (col < minCol) minCol = col;
    });
    // Docked cards go one column right of the rightmost main card
    docked.forEach((node, i) => {
      const col = (n > 0 ? (n - 1) / 2 + 1 : 0) + i * 1.05;
      columns.set(node.id, col);
    });
  }

  const colOffset = -minCol;

  // ---- Phase D: Y positions -- one row per layer, sized by tallest card ----
  let y = PAD_T;
  const layerY = new Map<number, number>();
  for (const l of sortedLayers) {
    const nodes = byLayer.get(l)!;
    const maxH = Math.max(
      ...nodes.map((n) => measurements.get(n.id) ?? DEFAULT_CARD_HEIGHT),
    );
    layerY.set(l, y);
    for (const node of nodes) {
      const h = measurements.get(node.id) ?? DEFAULT_CARD_HEIGHT;
      const col = (columns.get(node.id) ?? 0) + colOffset;
      positions.set(node.id, {
        x: PAD_L + col * (CARD_WIDTH + GAP_X),
        y,
        w: CARD_WIDTH,
        h,
      });
    }
    y += maxH + GAP_Y;
  }

  // ---- Phase E: Line geometry ----
  const layoutLines: LayoutLine[] = [];
  for (const line of graph.lines) {
    const from = positions.get(line.from);
    const to = positions.get(line.to);
    if (!from || !to) continue;
    layoutLines.push(buildLineGeometry(line, from, to));
  }

  // ---- Phase F: Step group bounding boxes ----
  const stepGroups: StepGroupBox[] = [];
  for (const group of graph.stepGroups) {
    if (group.cardIds.length === 0) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of group.cardIds) {
      const p = positions.get(id);
      if (!p) continue;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + p.w);
      maxY = Math.max(maxY, p.y + p.h);
    }
    if (minX === Infinity) continue;
    const GROUP_PAD = 20;
    stepGroups.push({
      stepName: group.stepName,
      stepIndex: group.stepIndex,
      x: minX - GROUP_PAD,
      y: minY - GROUP_PAD - 22, // room for the step label
      w: maxX - minX + GROUP_PAD * 2,
      h: maxY - minY + GROUP_PAD * 2 + 22,
    });
  }

  // ---- Bounds ----
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of positions.values()) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + p.w);
    maxY = Math.max(maxY, p.y + p.h);
  }
  if (minX === Infinity) {
    minX = 0;
    minY = 0;
    maxX = 0;
    maxY = 0;
  }

  return {
    positions,
    lines: layoutLines,
    stepGroups,
    bounds: { minX, minY, maxX, maxY },
  };
}

// ---------------------------------------------------------------------------
// Line geometry
// ---------------------------------------------------------------------------

function buildLineGeometry(
  line: FlowLine,
  from: CardPosition,
  to: CardPosition,
): LayoutLine {
  const kind: FlowLineKind = line.kind;

  // Default: bottom-centre of source to top-centre of target, gentle S curve.
  if (kind === "goto-backward") {
    // Route along the right side, bulging outward
    const x1 = from.x + from.w + 8;
    const y1 = from.y + from.h * 0.5;
    const x2 = to.x + to.w + 8;
    const y2 = to.y + to.h * 0.5;
    const bulge = 80 + Math.abs(y2 - y1) * 0.1;
    return {
      line,
      path: {
        p0: { x: x1, y: y1 },
        p1: { x: x1 + bulge, y: y1 },
        p2: { x: x2 + bulge, y: y2 },
        p3: { x: x2, y: y2 },
      },
      endAngle: Math.atan2(y2 - y2, x2 - (x2 + bulge)),
    };
  }

  if (kind === "error" || kind === "timeout") {
    // Source emits horizontally from its right edge, target is approached
    // from above (arrow lands at the top centre, not the side). Error/timeout
    // cards dock right and slightly down from their parent, so the line
    // sweeps right-then-down with a clean perpendicular landing.
    const x1 = from.x + from.w;
    const y1 = from.y + from.h / 2;
    const x2 = to.x + to.w / 2;
    const y2 = to.y;
    const dx = Math.max(40, x2 - x1);
    const dy = Math.max(40, y2 - y1);
    return {
      line,
      path: {
        p0: { x: x1, y: y1 },
        p1: { x: x1 + dx * 0.55, y: y1 },
        p2: { x: x2, y: y2 - dy * 0.55 },
        p3: { x: x2, y: y2 - 2 },
      },
      endAngle: Math.PI / 2,
    };
  }

  // sequential, branch, goto-forward: top-to-bottom curve.
  // p1 directly below p0 and p2 directly above p3 keep both tangents pure
  // vertical so the arrow meets the card perpendicularly. Long vertical
  // "runs" at each end make the sideways sweep happen cleanly in the middle.
  const x1 = from.x + from.w / 2;
  const y1 = from.y + from.h;
  const x2 = to.x + to.w / 2;
  const y2 = to.y;
  const dy = Math.max(40, y2 - y1);
  const run = Math.min(Math.max(dy * 0.45, 36), dy * 0.48);
  return {
    line,
    path: {
      p0: { x: x1, y: y1 + 2 },
      p1: { x: x1, y: y1 + run },
      p2: { x: x2, y: y2 - run },
      p3: { x: x2, y: y2 - 2 },
    },
    endAngle: Math.PI / 2,
  };
}

/**
 * React hook wrapper. Re-runs when graph or measurements change.
 */
export function useVisualGraphLayout(
  graph: FlowGraph | null,
  measurements: Map<string, number>,
): LayoutResult | null {
  return useMemo(() => {
    if (!graph) return null;
    return layoutVisualGraph(graph, measurements);
  }, [graph, measurements]);
}
