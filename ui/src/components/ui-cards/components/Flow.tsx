/**
 * Flow (T-1204 / D-1204): a directed flow or pipeline diagram of stages joined by labelled solid or dashed arrows,
 * supporting forks, merges, and cycle-closing retry back-edges. Drawn from structured canon data with deterministic
 * layout and plain SVG rounded-elbow connectors—never raw inline SVG from agents.
 *
 * The canon's `readFlow` is the single reader (shared with Telegram's `project-flow.ts`), providing node validation,
 * tone/status derivation, DFS back-edge classification, forward longest-path layers, and deterministic topological
 * order. Desktop `lr` lays layers out left-to-right and auto-flips to top-down (`tb`) when columns would narrow below
 * `MIN_LR_NODE_WIDTH`; narrow containers (`<= 440px`) render top-down with full-width linear steps, 2-up parallel
 * branches, and an indented left-spine rail for 3+ parallel branches.
 *
 * `ResizeObserver` reports container width changes inside `flushSync` when layout changes so a pane resize never
 * paints a late-frame jump (`dev-skills/router-design`). Connectors are decorative (`aria-hidden="true"`); an ordered
 * `.uc-sr` list mirrors topological stage order and transitions for screen readers.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  readFlow,
  type FlowDirection,
  type FlowEdgeReading,
  type FlowNodeReading,
  type FlowNodeStatus,
  type FlowReading,
} from "../host/canon";
import { iconFor } from "./icons";
import { weightStyle, type ComponentProps } from "./types";

export interface FlowProps {
  /** Stages in the diagram, resolved by the host when bound. */
  nodes: unknown;
  /** Directed transitions joining nodes, resolved by the host when bound. */
  edges: unknown;
  /** Desktop orientation: `"lr"` (default) or `"tb"`. Narrow panes always render top-down. */
  direction?: FlowDirection;
  /** Quiet source or scope note below the diagram. */
  caption?: string;
}

const FALLBACK_WIDTH = 640;
const NARROW_WIDTH = 440;
const MIN_LR_NODE_WIDTH = 116;
const MIN_TB_MULTI_COL_WIDTH = 136;
const SINGLE_NODE_MAX_WIDTH = 320;
const ELBOW_RADIUS = 8;
const ARROW_HEAD = 4.5;

const STATUS_SYMBOL: Record<FlowNodeStatus, string> = {
  done: "✓",
  active: "▸",
  todo: "○",
  error: "⚠",
  skipped: "–",
};

interface NodeBox {
  node: FlowNodeReading;
  x: number;
  y: number;
  width: number;
  height: number;
  rank: number;
  slot: number;
}

interface Connector {
  key: string;
  edge: FlowEdgeReading;
  path: string;
  arrow: string;
  labelX: number;
  labelY: number;
  dashed: boolean;
}

interface ReturnSummary {
  key: string;
  edge: FlowEdgeReading;
  fromLabel: string;
  toLabel: string;
}

interface FlowLayout {
  mode: "single" | "lr" | "tb" | "tb-rail";
  width: number;
  height: number;
  boxes: NodeBox[];
  connectors: Connector[];
  returnNotes: ReturnSummary[];
}

/** Estimate wrapped line count for a run of text at a given character width and container width. */
function estimateLines(text: string, availWidth: number, charPx: number): number {
  const usable = Math.max(40, availWidth);
  const perLine = Math.max(6, Math.floor(usable / charPx));
  let lines = 1;
  let current = 0;
  for (const word of text.split(/\s+/)) {
    if (!word) continue;
    const len = word.length;
    if (current === 0) {
      if (len > perLine) {
        lines += Math.ceil(len / perLine) - 1;
        current = len % perLine || perLine;
      } else {
        current = len;
      }
    } else if (current + 1 + len <= perLine) {
      current += 1 + len;
    } else {
      lines += 1;
      if (len > perLine) {
        lines += Math.ceil(len / perLine) - 1;
        current = len % perLine || perLine;
      } else {
        current = len;
      }
    }
  }
  return lines;
}

/** Compute a node card's conservative height in px so wrapped text never clips or collides. */
function estimateNodeHeight(node: FlowNodeReading, width: number): number {
  const hasLead = Boolean(node.status || node.icon);
  const padX = 24;
  const labelAvail = width - padX - (hasLead ? 22 : 0);
  const labelLines = estimateLines(node.label, labelAvail, 7.4);
  const subAvail = width - padX - (hasLead && width >= 150 ? 22 : 0);
  const subLines = node.sublabel ? estimateLines(node.sublabel, subAvail, 6.4) : 0;
  return Math.max(58, 22 + labelLines * 17 + (subLines > 0 ? 4 + subLines * 15 : 0));
}

/** Group nodes into forward layers and minimise crossings with a deterministic barycentric sweep. */
function buildRanks(flow: FlowReading): FlowNodeReading[][] {
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));
  const declIndex = new Map(flow.nodes.map((node, index) => [node.id, index]));
  const maxLayer = flow.nodes.reduce((max, node) => Math.max(max, flow.layers[node.id] ?? 0), 0);
  const ranks: FlowNodeReading[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of flow.order) {
    const node = byId.get(id);
    if (!node) continue;
    const rank = flow.layers[id] ?? 0;
    ranks[rank].push(node);
  }
  const forwardPreds = new Map<string, string[]>(flow.nodes.map((node) => [node.id, []]));
  for (const edge of flow.edges) {
    if (!edge.backEdge) {
      forwardPreds.get(edge.to)?.push(edge.from);
    }
  }
  const slotOf = new Map<string, number>();
  ranks[0]?.forEach((node, index) => slotOf.set(node.id, index));
  for (let r = 1; r < ranks.length; r += 1) {
    ranks[r].sort((a, b) => {
      const score = (node: FlowNodeReading) => {
        const preds = (forwardPreds.get(node.id) ?? []).filter((id) => slotOf.has(id));
        if (preds.length === 0) return Number.POSITIVE_INFINITY;
        return preds.reduce((sum, id) => sum + (slotOf.get(id) ?? 0), 0) / preds.length;
      };
      const diff = score(a) - score(b);
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return (declIndex.get(a.id) ?? 0) - (declIndex.get(b.id) ?? 0);
    });
    ranks[r].forEach((node, index) => slotOf.set(node.id, index));
  }
  return ranks;
}

/** Open-chevron SVG polyline points for an arrow tip pointing in one of four cardinal directions. */
function chevron(x: number, y: number, dir: "right" | "down" | "up" | "left"): string {
  const a = ARROW_HEAD;
  if (dir === "right") return `${x - a},${y - a} ${x},${y} ${x - a},${y + a}`;
  if (dir === "down") return `${x - a},${y - a} ${x},${y} ${x + a},${y - a}`;
  if (dir === "up") return `${x - a},${y + a} ${x},${y} ${x + a},${y + a}`;
  return `${x + a},${y - a} ${x},${y} ${x + a},${y + a}`;
}

/** Orthogonal path with rounded 90-degree elbows from (x1, y1) via bend X `mx` to (x2, y2). */
function elbowLR(x1: number, y1: number, mx: number, x2: number, y2: number): string {
  if (Math.abs(y1 - y2) < 1) {
    return `M ${x1} ${y1} L ${x2} ${y2}`;
  }
  const dy = y2 > y1 ? 1 : -1;
  const r = Math.min(ELBOW_RADIUS, Math.abs(y2 - y1) / 2, Math.abs(mx - x1), Math.abs(x2 - mx));
  if (r < 1) {
    return `M ${x1} ${y1} L ${mx} ${y1} L ${mx} ${y2} L ${x2} ${y2}`;
  }
  return [
    `M ${x1} ${y1}`,
    `L ${mx - r} ${y1}`,
    `Q ${mx} ${y1} ${mx} ${y1 + dy * r}`,
    `L ${mx} ${y2 - dy * r}`,
    `Q ${mx} ${y2} ${mx + r} ${y2}`,
    `L ${x2} ${y2}`,
  ].join(" ");
}

/** Orthogonal path with rounded 90-degree elbows from (x1, y1) via bend Y `my` to (x2, y2). */
function elbowTB(x1: number, y1: number, my: number, x2: number, y2: number): string {
  if (Math.abs(x1 - x2) < 1) {
    return `M ${x1} ${y1} L ${x2} ${y2}`;
  }
  const dx = x2 > x1 ? 1 : -1;
  const r = Math.min(ELBOW_RADIUS, Math.abs(x2 - x1) / 2, Math.abs(my - y1), Math.abs(y2 - my));
  if (r < 1) {
    return `M ${x1} ${y1} L ${x1} ${my} L ${x2} ${my} L ${x2} ${y2}`;
  }
  return [
    `M ${x1} ${y1}`,
    `L ${x1} ${my - r}`,
    `Q ${x1} ${my} ${x1 + dx * r} ${my}`,
    `L ${x2 - dx * r} ${my}`,
    `Q ${x2} ${my} ${x2} ${my + r}`,
    `L ${x2} ${y2}`,
  ].join(" ");
}

/** Distribute multiple attachment offsets symmetrically around 0 within ±spread. */
function spreadOffset(index: number, count: number, step: number): number {
  if (count <= 1) return 0;
  return (index - (count - 1) / 2) * step;
}

/** Stagger overlapping pill labels vertically so no two edge badges collide. */
function spreadPills(connectors: Connector[]): void {
  const placed: Array<{ x: number; y: number; halfW: number }> = [];
  for (const conn of connectors) {
    if (!conn.edge.label) continue;
    const halfW = Math.max(24, conn.edge.label.length * 3.4 + 10);
    let y = conn.labelY;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const collides = placed.some((other) => Math.abs(other.x - conn.labelX) < other.halfW + halfW && Math.abs(other.y - y) < 20);
      if (!collides) break;
      y += attempt % 2 === 0 ? 20 : -20 * Math.ceil((attempt + 1) / 2);
    }
    conn.labelY = y;
    placed.push({ x: conn.labelX, y, halfW });
  }
}

/** Lay out a desktop left-to-right flow with exact connector coordinates and optional bottom return lanes. */
function layoutLR(flow: FlowReading, ranks: FlowNodeReading[][], width: number): FlowLayout {
  const numCols = ranks.length;
  const gapWidths = Array.from({ length: Math.max(0, numCols - 1) }, (_, g) => {
    const hasLabel = flow.edges.some(
      (edge) => !edge.backEdge && (flow.layers[edge.from] ?? 0) === g && (flow.layers[edge.to] ?? 0) === g + 1 && Boolean(edge.label),
    );
    return hasLabel ? 72 : 44;
  });
  const totalGaps = gapWidths.reduce((sum, g) => sum + g, 0);
  const colW = Math.floor((width - totalGaps) / numCols);
  const rowGap = 16;

  // Estimate column heights; uniform height when every column holds one stage (linear pipeline).
  const singleRowPipeline = ranks.every((rank) => rank.length === 1);
  const colHeights = ranks.map((rank) => {
    const heights = rank.map((node) => estimateNodeHeight(node, colW));
    return heights.reduce((sum, h) => sum + h, 0) + Math.max(0, rank.length - 1) * rowGap;
  });
  const uniformLinearH = singleRowPipeline ? Math.max(...colHeights, 62) : 0;
  const maxColH = singleRowPipeline ? uniformLinearH : Math.max(...colHeights, 64);

  const forwardEdges = flow.edges.filter((edge) => !edge.backEdge);
  const backEdges = flow.edges.filter((edge) => edge.backEdge);
  const skipEdges = forwardEdges.filter((edge) => (flow.layers[edge.to] ?? 0) - (flow.layers[edge.from] ?? 0) > 1);
  const topBypassPad = skipEdges.length > 0 ? 20 + skipEdges.length * 18 : 0;

  const boxes: NodeBox[] = [];
  const boxById = new Map<string, NodeBox>();
  let cursorX = 0;
  ranks.forEach((rank, col) => {
    const heights = rank.map((node) => (singleRowPipeline ? uniformLinearH : estimateNodeHeight(node, colW)));
    const colH = heights.reduce((sum, h) => sum + h, 0) + Math.max(0, rank.length - 1) * rowGap;
    let cursorY = topBypassPad + Math.round((maxColH - colH) / 2);
    rank.forEach((node, slot) => {
      const height = heights[slot];
      const box: NodeBox = { node, x: cursorX, y: cursorY, width: colW, height, rank: col, slot };
      boxes.push(box);
      boxById.set(node.id, box);
      cursorY += height + rowGap;
    });
    cursorX += colW + (gapWidths[col] ?? 0);
  });

  // Group outgoing/incoming adjacent forward edges to spread attachment points cleanly.
  const outMap = new Map<string, FlowEdgeReading[]>();
  const inMap = new Map<string, FlowEdgeReading[]>();
  for (const edge of forwardEdges) {
    outMap.set(edge.from, [...(outMap.get(edge.from) ?? []), edge]);
    inMap.set(edge.to, [...(inMap.get(edge.to) ?? []), edge]);
  }

  const connectors: Connector[] = [];
  let skipIdx = 0;
  forwardEdges.forEach((edge, index) => {
    const src = boxById.get(edge.from);
    const dst = boxById.get(edge.to);
    if (!src || !dst) return;
    const outs = outMap.get(edge.from) ?? [edge];
    const ins = inMap.get(edge.to) ?? [edge];
    const outIdx = outs.indexOf(edge);
    const inIdx = ins.indexOf(edge);

    if (dst.rank - src.rank > 1) {
      // Multi-rank skip edge: route cleanly across the top bypass lane above intermediate nodes.
      const laneY = 12 + skipIdx * 18;
      skipIdx += 1;
      const sx = src.x + src.width / 2;
      const sy = src.y;
      const dx = dst.x + dst.width / 2;
      const dy = dst.y - 1;
      const r = ELBOW_RADIUS;
      const path = `M ${sx} ${sy} L ${sx} ${laneY + r} Q ${sx} ${laneY} ${sx + r} ${laneY} L ${dx - r} ${laneY} Q ${dx} ${laneY} ${dx} ${laneY + r} L ${dx} ${dy}`;
      connectors.push({
        key: `f-${index}`,
        edge,
        path,
        arrow: chevron(dx, dy, "down"),
        labelX: (sx + dx) / 2,
        labelY: laneY,
        dashed: edge.style === "dashed",
      });
      return;
    }

    const x1 = src.x + src.width;
    const x2 = dst.x - 1;
    const y1 = src.y + src.height / 2 + spreadOffset(outIdx, outs.length, 10);
    const y2 = dst.y + dst.height / 2 + spreadOffset(inIdx, ins.length, 10);
    const gap = x2 - x1;
    const mx = x1 + Math.round(gap * (0.36 + (outIdx % 2) * 0.14));
    const path = elbowLR(x1, y1, mx, x2, y2);
    const straight = Math.abs(y1 - y2) < 1;
    const labelX = straight ? (x1 + x2) / 2 : mx + Math.min(14, (x2 - mx) * 0.4);
    const labelY = straight ? y1 - 12 : y2 + (y2 < y1 ? -13 : 13);
    connectors.push({
      key: `f-${index}`,
      edge,
      path,
      arrow: chevron(x2, y2, "right"),
      labelX,
      labelY,
      dashed: edge.style === "dashed",
    });
  });

  // Back-edges routed cleanly below the columns as dashed return arcs.
  const baseBottom = topBypassPad + maxColH;
  backEdges.forEach((edge, index) => {
    const src = boxById.get(edge.from);
    const dst = boxById.get(edge.to);
    if (!src || !dst) return;
    const sx = src.x + src.width / 2;
    const sy = src.y + src.height;
    const dx = dst.x + dst.width / 2;
    const dy = dst.y + dst.height + 2;
    const laneY = baseBottom + 18 + index * 24;
    const dirX = dx < sx ? -1 : 1;
    const r = Math.min(ELBOW_RADIUS, Math.abs(sx - dx) / 2, Math.max(4, laneY - sy));
    const path = [
      `M ${sx} ${sy}`,
      `L ${sx} ${laneY - r}`,
      `Q ${sx} ${laneY} ${sx + dirX * r} ${laneY}`,
      `L ${dx - dirX * r} ${laneY}`,
      `Q ${dx} ${laneY} ${dx} ${laneY - r}`,
      `L ${dx} ${dy}`,
    ].join(" ");
    connectors.push({
      key: `b-${index}`,
      edge,
      path,
      arrow: chevron(dx, dy, "up"),
      labelX: (sx + dx) / 2,
      labelY: laneY,
      dashed: true,
    });
  });

  spreadPills(connectors);
  const totalHeight = baseBottom + (backEdges.length > 0 ? 18 + backEdges.length * 24 + 12 : 6);
  return { mode: "lr", width, height: totalHeight, boxes, connectors, returnNotes: [] };
}

/** Lay out a top-down flow (explicit `tb`, auto-flipped wide flow, or narrow `<= 440px` chat pane). */
function layoutTB(flow: FlowReading, ranks: FlowNodeReading[][], width: number, isNarrow: boolean): FlowLayout {
  const colGap = 10;
  const railIndent = 20;
  const railRowGap = 10;
  const forwardEdges = flow.edges.filter((edge) => !edge.backEdge);
  const backEdges = flow.edges.filter((edge) => edge.backEdge);
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));

  let usedRail = false;
  const boxes: NodeBox[] = [];
  const boxById = new Map<string, NodeBox>();
  let cursorY = 0;

  ranks.forEach((rank, r) => {
    const count = rank.length;
    const canSideBySide = count === 1 || (count === 2 && width >= 250) || (count >= 3 && (width - (count - 1) * colGap) / count >= MIN_TB_MULTI_COL_WIDTH);

    if (canSideBySide) {
      const nodeW = count === 1 ? width : Math.floor((width - (count - 1) * colGap) / count);
      const rowH = Math.max(...rank.map((node) => estimateNodeHeight(node, nodeW)));
      rank.forEach((node, slot) => {
        const x = slot * (nodeW + colGap);
        const box: NodeBox = { node, x, y: cursorY, width: nodeW, height: rowH, rank: r, slot };
        boxes.push(box);
        boxById.set(node.id, box);
      });
      cursorY += rowH;
    } else {
      // 3+ parallel branches on narrow pane: compact indented rail off a left vertical spine.
      usedRail = true;
      const nodeW = Math.max(120, width - railIndent);
      rank.forEach((node, slot) => {
        const height = estimateNodeHeight(node, nodeW);
        const box: NodeBox = { node, x: railIndent, y: cursorY, width: nodeW, height, rank: r, slot };
        boxes.push(box);
        boxById.set(node.id, box);
        cursorY += height + (slot < count - 1 ? railRowGap : 0);
      });
    }

    if (r < ranks.length - 1) {
      const crossing = forwardEdges.filter((edge) => (flow.layers[edge.from] ?? 0) === r && (flow.layers[edge.to] ?? 0) === r + 1);
      const hasLabel = crossing.some((edge) => Boolean(edge.label));
      const complex = crossing.length > 2 || (ranks[r].length > 1 && ranks[r + 1].length > 1);
      cursorY += hasLabel ? (complex ? 56 : 46) : complex ? 36 : 30;
    }
  });

  const outMap = new Map<string, FlowEdgeReading[]>();
  const inMap = new Map<string, FlowEdgeReading[]>();
  for (const edge of forwardEdges) {
    outMap.set(edge.from, [...(outMap.get(edge.from) ?? []), edge]);
    inMap.set(edge.to, [...(inMap.get(edge.to) ?? []), edge]);
  }

  const connectors: Connector[] = [];
  forwardEdges.forEach((edge, index) => {
    const src = boxById.get(edge.from);
    const dst = boxById.get(edge.to);
    if (!src || !dst) return;
    const outs = outMap.get(edge.from) ?? [edge];
    const ins = inMap.get(edge.to) ?? [edge];
    const outIdx = outs.indexOf(edge);
    const inIdx = ins.indexOf(edge);

    // Rail branch target (indented node): tick from left spine cleanly into node's left edge.
    if (dst.x === railIndent && dst.rank > src.rank) {
      const spineX = 8;
      const sx = src.x === railIndent ? spineX : Math.min(src.x + 24, src.x + src.width / 2);
      const sy = src.x === railIndent ? src.y + src.height / 2 : src.y + src.height;
      const ty = dst.y + dst.height / 2;
      const tx = dst.x - 1;
      const r = 6;
      const path =
        sx === spineX
          ? `M ${spineX} ${sy} L ${spineX} ${ty - r} Q ${spineX} ${ty} ${spineX + r} ${ty} L ${tx} ${ty}`
          : `M ${sx} ${sy} L ${sx} ${sy + 8} Q ${sx} ${sy + 14} ${sx - r} ${sy + 14} L ${spineX + r} ${sy + 14} Q ${spineX} ${sy + 14} ${spineX} ${sy + 20} L ${spineX} ${ty - r} Q ${spineX} ${ty} ${spineX + r} ${ty} L ${tx} ${ty}`;
      connectors.push({
        key: `t-${index}`,
        edge,
        path,
        arrow: chevron(tx, ty, "right"),
        labelX: dst.x + Math.min(54, dst.width * 0.28),
        labelY: dst.y - 2,
        dashed: edge.style === "dashed",
      });
      return;
    }

    const x1 = src.x + src.width / 2 + spreadOffset(outIdx, outs.length, 16);
    const y1 = src.y + src.height;
    const x2 = dst.x + dst.width / 2 + spreadOffset(inIdx, ins.length, 16);
    const y2 = dst.y - 1;
    const gap = Math.max(18, y2 - y1);
    const my = y1 + Math.round(gap * (0.42 + (outIdx % 2) * 0.14));
    const path = elbowTB(x1, y1, my, x2, y2);
    const straight = Math.abs(x1 - x2) < 1;
    const labelX = straight ? x1 : (x1 + x2) / 2;
    const labelY = straight ? y1 + gap * 0.44 : my;
    connectors.push({
      key: `t-${index}`,
      edge,
      path,
      arrow: chevron(x2, y2, "down"),
      labelX: Math.max(36, Math.min(width - 36, labelX)),
      labelY,
      dashed: edge.style === "dashed",
    });
  });

  // Back-edges in top-down mode render as quiet summary strips beneath the diagram (matches approved narrow mockup
  // and keeps dense vertical flows clean without cramped side rails).
  const returnNotes: ReturnSummary[] = backEdges.map((edge, index) => ({
    key: `r-${index}`,
    edge,
    fromLabel: byId.get(edge.from)?.label ?? edge.from,
    toLabel: byId.get(edge.to)?.label ?? edge.to,
  }));

  spreadPills(connectors);
  return {
    mode: usedRail ? "tb-rail" : "tb",
    width,
    height: cursorY + (isNarrow ? 2 : 4),
    boxes,
    connectors,
    returnNotes,
  };
}

function computeLayout(flow: FlowReading, measuredWidth: number): FlowLayout {
  const width = Math.max(220, measuredWidth || FALLBACK_WIDTH);
  const ranks = buildRanks(flow);

  if (flow.nodes.length === 1) {
    const node = flow.nodes[0];
    const nodeW = Math.min(width, SINGLE_NODE_MAX_WIDTH);
    const height = estimateNodeHeight(node, nodeW);
    return {
      mode: "single",
      width,
      height,
      boxes: [{ node, x: 0, y: 0, width: nodeW, height, rank: 0, slot: 0 }],
      connectors: [],
      returnNotes: [],
    };
  }

  const isNarrow = width <= NARROW_WIDTH;
  if (flow.direction === "lr" && !isNarrow && ranks.length >= 2) {
    const labelledGaps = Array.from({ length: ranks.length - 1 }, (_, g) =>
      flow.edges.some((edge) => !edge.backEdge && (flow.layers[edge.from] ?? 0) === g && (flow.layers[edge.to] ?? 0) === g + 1 && Boolean(edge.label))
        ? 72
        : 44,
    );
    const totalGaps = labelledGaps.reduce((sum, g) => sum + g, 0);
    const colW = (width - totalGaps) / ranks.length;
    if (colW >= MIN_LR_NODE_WIDTH) {
      return layoutLR(flow, ranks, width);
    }
  }

  return layoutTB(flow, ranks, width, isNarrow);
}

/** Crisp inline status indicator matching our approved Flow mockups (no Unicode baseline drift). */
function StatusGlyph({ status }: { status: FlowNodeStatus }) {
  if (status === "done") {
    return (
      <span className="uc-flow-status uc-round" data-status="done" aria-hidden="true">
        <svg viewBox="0 0 12 12" fill="none">
          <path d="M2.5 6.2 5 8.7 9.5 3.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }
  if (status === "active") {
    return (
      <span className="uc-flow-status uc-round" data-status="active" aria-hidden="true">
        <svg viewBox="0 0 12 12" fill="currentColor">
          <polygon points="4,2.5 9.5,6 4,9.5" />
        </svg>
      </span>
    );
  }
  if (status === "error") {
    return (
      <span className="uc-flow-status uc-round" data-status="error" aria-hidden="true">
        <svg viewBox="0 0 12 12" fill="none">
          <path d="M6 3v3.5M6 9h.01" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  if (status === "skipped") {
    return (
      <span className="uc-flow-status uc-round" data-status="skipped" aria-hidden="true">
        <svg viewBox="0 0 12 12" fill="none">
          <path d="M3.2 6h5.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  return <span className="uc-flow-status uc-round" data-status="todo" aria-hidden="true" />;
}

/** Topological screen-reader summary matching `project-flow.ts` with language-neutral symbols. */
function buildSrItems(flow: FlowReading): Array<{ key: string; text: string }> {
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));
  const outByNode = new Map<string, FlowEdgeReading[]>();
  for (const edge of flow.edges) {
    outByNode.set(edge.from, [...(outByNode.get(edge.from) ?? []), edge]);
  }
  return flow.order.flatMap((id) => {
    const node = byId.get(id);
    if (!node) return [];
    const lead = [node.status ? STATUS_SYMBOL[node.status] : "", node.label].filter(Boolean).join(" ");
    const head = node.sublabel ? `${lead} · ${node.sublabel}` : lead;
    const outs = (outByNode.get(id) ?? []).map((edge) => {
      const arrow = edge.backEdge ? "↩" : "→";
      const target = byId.get(edge.to)?.label ?? edge.to;
      return edge.label ? `${arrow} ${edge.label}: ${target}` : `${arrow} ${target}`;
    });
    return [{ key: id, text: outs.length > 0 ? `${head} (${outs.join("; ")})` : head }];
  });
}

export default function Flow({ nodes, edges, direction, caption, accessibility, weight }: ComponentProps<FlowProps>) {
  const flow = readFlow({ nodes, edges, direction });
  const boxRef = useRef<HTMLElement>(null);
  const widthRef = useRef(0);
  const [width, setWidth] = useState(0);
  const hasNodes = flow.nodes.length > 0;

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const initial = el.clientWidth;
    widthRef.current = initial;
    setWidth(initial);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const next = el.clientWidth;
      if (next === widthRef.current) return;
      widthRef.current = next;
      flushSync(() => setWidth(next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasNodes]);

  if (!hasNodes) return null;

  const layout = computeLayout(flow, width);
  const captionText = typeof caption === "string" ? caption.trim() : "";
  const srItems = buildSrItems(flow);

  return (
    <figure
      ref={boxRef}
      className="uc-flow"
      data-view="Flow"
      data-layout={layout.mode}
      aria-label={accessibility?.label}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <div className="uc-flow-canvas uc-flow-enter" style={{ height: layout.height }}>
        {layout.connectors.length > 0 ? (
          <svg
            className="uc-flow-svg"
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            width={layout.width}
            height={layout.height}
            aria-hidden="true"
            focusable="false"
          >
            {layout.connectors.map((conn) => (
              <g key={conn.key} className="uc-flow-edge" data-tone={conn.edge.tone} data-back={conn.edge.backEdge ? "" : undefined}>
                <path className="uc-flow-path" d={conn.path} strokeDasharray={conn.dashed ? "4 4" : undefined} />
                <polyline className="uc-flow-arrow" points={conn.arrow} />
              </g>
            ))}
          </svg>
        ) : null}

        {layout.boxes.map(({ node, x, y, width: nodeW, height: nodeH }) => {
          const NodeIcon = node.icon ? iconFor(node.icon) : null;
          return (
            <div
              key={node.id}
              className="uc-flow-node"
              data-node-id={node.id}
              data-tone={node.resolvedTone}
              data-status={node.status}
              style={{ left: x, top: y, width: nodeW, height: nodeH }}
            >
              <div className="uc-flow-node-head">
                {node.status ? <StatusGlyph status={node.status} /> : null}
                {!node.status && NodeIcon ? <NodeIcon className="uc-icon uc-flow-node-icon" aria-hidden="true" strokeWidth={2} /> : null}
                <span className="uc-flow-label">{node.label}</span>
              </div>
              {node.sublabel ? <span className="uc-flow-sub">{node.sublabel}</span> : null}
            </div>
          );
        })}

        {layout.connectors.map((conn) =>
          conn.edge.label ? (
            <span
              key={`p-${conn.key}`}
              className="uc-flow-pill"
              data-tone={conn.edge.tone}
              style={{ left: conn.labelX, top: conn.labelY }}
              aria-hidden="true"
            >
              {conn.edge.backEdge ? `↩ ${conn.edge.label}` : conn.edge.label}
            </span>
          ) : null,
        )}
      </div>

      {layout.returnNotes.length > 0 ? (
        <div className="uc-flow-returns" aria-hidden="true">
          {layout.returnNotes.map((item) => (
            <div key={item.key} className="uc-flow-return-note" data-tone={item.edge.tone}>
              <span>↩</span>
              <span>
                {item.edge.label ? <strong>{item.edge.label}</strong> : null}
                {item.edge.label ? " · " : ""}
                {item.fromLabel} → {item.toLabel}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <ol className="uc-sr">
        {srItems.map((item) => (
          <li key={item.key}>{item.text}</li>
        ))}
      </ol>

      {captionText ? <figcaption className="uc-flow-caption">{captionText}</figcaption> : null}
    </figure>
  );
}
