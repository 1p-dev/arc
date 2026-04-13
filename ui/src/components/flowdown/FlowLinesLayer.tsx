import { useLayoutEffect, useRef } from "react";
import rough from "roughjs/bin/rough";
import type { LayoutLine } from "./useVisualGraphLayout";
import type { FlowLineKind } from "@flowdown/visualGraph.js";

// ---------------------------------------------------------------------------
// FlowLinesLayer -- pencil-style line + arrow renderer (rough.js)
// ---------------------------------------------------------------------------
//
// Takes the layout's bezier-described lines and renders them as hand-drawn
// SVG paths via rough.js (the same engine Excalidraw uses). Each line kind
// gets its own stroke colour, dash pattern, and roughness so the operator
// can still scan-read sequential vs branch vs goto-back.
//
// Implementation notes:
//   - rough.js returns DOM nodes (not React elements), so we render an
//     empty <svg> and fill it imperatively in useLayoutEffect.
//   - Re-runs whenever the lines array reference changes (i.e. layout
//     recomputed). Cards stay the same -- only the lines + arrows are
//     regenerated.
//   - Edge labels are plain SVG <text> elements (kept React-managed) --
//     rough.js can't draw text, and a wobbly font would be unreadable.
//   - All work is one pass over `lines`, no per-line component, no per-
//     line ref. Cheap enough for hundreds of edges.

interface FlowLinesLayerProps {
  lines: LayoutLine[];
  width: number;
  height: number;
}

interface KindStyle {
  stroke: string;
  strokeWidth: number;
  roughness: number;
  bowing: number;
  dash?: number[];
}

const KIND_STYLES: Record<FlowLineKind, KindStyle> = {
  sequential: {
    stroke: "#374151",            // slate-700, confident pencil
    strokeWidth: 1.6,
    roughness: 1.2,
    bowing: 1.2,
  },
  branch: {
    stroke: "#b45309",            // amber-700
    strokeWidth: 1.5,
    roughness: 1.3,
    bowing: 1.4,
    dash: [6, 4],
  },
  "goto-forward": {
    stroke: "#4f6ef7",            // primary blue
    strokeWidth: 1.5,
    roughness: 1.3,
    bowing: 1.2,
    dash: [7, 4],
  },
  "goto-backward": {
    stroke: "#4f6ef7",
    strokeWidth: 1.4,
    roughness: 1.5,
    bowing: 1.8,
    dash: [7, 4],
  },
  error: {
    stroke: "#b91c1c",            // red-700
    strokeWidth: 1.4,
    roughness: 1.3,
    bowing: 1.2,
    dash: [4, 3],
  },
  timeout: {
    stroke: "#b91c1c",
    strokeWidth: 1.4,
    roughness: 1.3,
    bowing: 1.2,
    dash: [4, 3],
  },
};

const ARROW_LENGTH = 11;
const ARROW_HALF_WIDTH = 5;
// Stop the rough'd bezier just short of the arrow base so the wobble doesn't
// extend past where the arrow's tail wants to sit.
const LINE_TRIM = ARROW_LENGTH - 3;

export function FlowLinesLayer({ lines, width, height }: FlowLinesLayerProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const labelLayerRef = useRef<SVGGElement>(null);

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    // Clear previous rough.js output. We keep label <text> nodes (they
    // live in a separate <g> rendered by React) and only wipe the
    // imperative rough layer.
    const roughLayer = svg.querySelector<SVGGElement>('[data-rough-layer]');
    if (roughLayer) {
      while (roughLayer.firstChild) roughLayer.removeChild(roughLayer.firstChild);
    }

    if (!roughLayer) return;

    const rc = rough.svg(svg, {
      // Seed makes paths stable across re-renders so the same line doesn't
      // shimmer when it re-draws. Per-line seed keeps each line distinct.
      options: { roughness: 1, bowing: 1 },
    });

    for (const ll of lines) {
      const style = KIND_STYLES[ll.line.kind];
      const { p0, p1, p2, p3 } = ll.path;
      const seed = hashSeed(ll.line.id);

      // Ideal end tangent at p3 (arrow direction) -- unit vector. Layout
      // guarantees this is perpendicular to the target card's entry edge.
      const tdx = p3.x - p2.x;
      const tdy = p3.y - p2.y;
      const tLen = Math.hypot(tdx, tdy) || 1;
      const ux = tdx / tLen;
      const uy = tdy / tLen;

      // Arrow base (where the triangle's flat side sits) and tip (p3).
      const bx = p3.x - ux * ARROW_LENGTH;
      const by = p3.y - uy * ARROW_LENGTH;

      // Trim the bezier end back along the tangent so rough wobble doesn't
      // overshoot the arrow base.
      const trim = Math.min(LINE_TRIM, tLen * 0.5);
      const endX = p3.x - ux * trim;
      const endY = p3.y - uy * trim;
      const d = `M${p0.x},${p0.y} C${p1.x},${p1.y} ${p2.x},${p2.y} ${endX},${endY}`;
      roughLayer.appendChild(
        rc.path(d, {
          stroke: style.stroke,
          strokeWidth: style.strokeWidth,
          roughness: style.roughness,
          bowing: style.bowing,
          disableMultiStroke: true,
          seed,
          ...(style.dash ? { strokeLineDash: style.dash } : {}),
        }),
      );

      // Crisp arrow head -- always anchored at the true p3 along (ux, uy).
      const px = -uy;
      const py = ux;
      const a1x = bx + px * ARROW_HALF_WIDTH;
      const a1y = by + py * ARROW_HALF_WIDTH;
      const a2x = bx - px * ARROW_HALF_WIDTH;
      const a2y = by - py * ARROW_HALF_WIDTH;
      const arrow = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
      arrow.setAttribute(
        "points",
        `${a1x},${a1y} ${a2x},${a2y} ${p3.x},${p3.y}`,
      );
      arrow.setAttribute("fill", style.stroke);
      arrow.setAttribute("stroke", style.stroke);
      arrow.setAttribute("stroke-width", "0.5");
      arrow.setAttribute("stroke-linejoin", "round");
      roughLayer.appendChild(arrow);
    }
  }, [lines]);

  return (
    <svg
      ref={svgRef}
      className="fd-svg"
      width={width}
      height={height}
      style={{ overflow: "visible" }}
    >
      {/* Imperative rough.js layer -- filled in useLayoutEffect */}
      <g data-rough-layer="true" />

      {/* Declarative label layer -- React-managed text */}
      <g ref={labelLayerRef}>
        {lines.map((ll) => {
          if (!ll.line.label) return null;
          const { p1, p2 } = ll.path;
          const x = (p1.x + p2.x) / 2;
          const y = (p1.y + p2.y) / 2 - 4;
          return (
            <text
              key={`${ll.line.id}:label`}
              x={x}
              y={y}
              className="fd-ln-lbl"
              textAnchor="middle"
            >
              {ll.line.label}
            </text>
          );
        })}
      </g>
    </svg>
  );
}

// Stable numeric seed from a string id. rough.js uses the seed for its
// pseudo-random wobble; same seed = same wobble.
function hashSeed(id: string): number {
  let h = 5381;
  for (let i = 0; i < id.length; i++) h = (h * 33) ^ id.charCodeAt(i);
  return Math.abs(h) % 2_147_483_647;
}
