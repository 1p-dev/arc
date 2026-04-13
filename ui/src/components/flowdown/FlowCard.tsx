import { memo, useEffect, useRef } from "react";
import rough from "roughjs/bin/rough";
import type { FlowCard as FlowCardData, FlowCardKind } from "@flowdown/visualGraph.js";
import { cn } from "@/lib/utils";
import { highlight } from "./highlight";

// ---------------------------------------------------------------------------
// FlowCard -- uniform rectangle renderer for every block in the flow.
// ---------------------------------------------------------------------------
//
// Design: one shape, one renderer. Every card is a rectangle with text.
// `kind` drives subtle border-colour + label styling, nothing else.
// Keyword chips (GOTO, RUN FLOW, STOP, IF, etc) appear INLINE inside the
// card text, highlighted by ./highlight.ts. No hierarchical rendering;
// no block-type-specific layout. The visual differentiation between
// decisions / actions / handlers comes from what's written in the card
// and the lines connecting them.
//
// Clicking the card is the parent's responsibility (FlowGraphCanvas).
// Inline chip clicks (GOTO target, RUN FLOW name) are delegated via
// data attributes the same way they were in the old renderer.

// Pencil border colour per kind. Drawn by rough.js into an SVG overlay so
// the edge has the same hand-drawn feel as the flow lines.
const KIND_BORDER: Record<FlowCardKind, string> = {
  prose:         "#94a3b8",         // slate-400
  list:          "#94a3b8",
  if:            "#e8a032",
  else:          "#e8a032",
  "branch-item": "rgba(232,160,50,.7)",
  error:         "#d94a4a",
  timeout:       "#d94a4a",
};

const SELECTED_BORDER = "#4f6ef7";
const SVG_NS = "http://www.w3.org/2000/svg";

export type FlashKind = null | "added" | "changed" | "removed";

interface FlowCardProps {
  card: FlowCardData;
  selected: boolean;
  flash: FlashKind;
  /** Lowercased step names in the flow -- lets the highlighter mark
   *  GOTO chips as clickable when the target exists. */
  stepNames: Set<string>;
  /** This card is a GOTO hub target -- draw a coloured stripe + count badge. */
  hubBadge?: { colour: string; count: number; revealed: boolean };
  /** Lowercased step-name -> hub colour. Inline GOTO chips targeting one of
   *  these hubs get the matching coloured background. */
  hubColours?: Map<string, string>;
  /** Toggle-reveal a hub's hidden paths. */
  onHubClick?: (targetId: string) => void;
  style?: React.CSSProperties;
  onInnerClick?: (
    target:
      | { kind: "goto"; stepName: string }
      | { kind: "runflow"; flowName: string },
  ) => void;
}

function FlowCardImpl({
  card,
  selected,
  flash,
  stepNames,
  hubBadge,
  hubColours,
  onHubClick,
  style,
  onInnerClick,
}: FlowCardProps) {
  const html = highlight(card.text, { stepNames, hubColours });
  const isExit = /\*\*RETURN\*\*|\*\*STOP\*\*/i.test(card.text);
  const rootRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  // Rough pencil border. Redrawn whenever the card resizes, is re-selected,
  // or changes kind. Stable seed from card.id keeps the wobble consistent
  // across re-renders so the edge doesn't shimmer.
  useEffect(() => {
    const root = rootRef.current;
    const svg = svgRef.current;
    if (!root || !svg) return;

    const draw = () => {
      const w = root.offsetWidth;
      const h = root.offsetHeight;
      if (w < 4 || h < 4) return;
      svg.setAttribute("width", String(w));
      svg.setAttribute("height", String(h));
      svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
      while (svg.firstChild) svg.removeChild(svg.firstChild);

      const rc = rough.svg(svg);
      const stroke = selected ? SELECTED_BORDER : KIND_BORDER[card.kind];
      const pad = 2;
      const node = rc.rectangle(pad, pad, w - pad * 2, h - pad * 2, {
        stroke,
        strokeWidth: selected ? 2 : 1.4,
        roughness: 1.2,
        bowing: 1,
        fill: undefined,
        seed: hashSeed(card.id),
        disableMultiStroke: true,
      });
      svg.appendChild(node);
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(root);
    return () => ro.disconnect();
  }, [card.id, card.kind, selected]);

  const handleInnerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onInnerClick) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>(
      "[data-goto], [data-runflow]",
    );
    if (!el) return;
    e.stopPropagation();
    const goto = el.getAttribute("data-goto");
    const runflow = el.getAttribute("data-runflow");
    if (goto) onInnerClick({ kind: "goto", stepName: goto });
    else if (runflow) onInnerClick({ kind: "runflow", flowName: runflow });
  };

  return (
    <div
      ref={rootRef}
      className={cn(
        "fc",
        "fc--rough",
        selected && "fc--selected",
        isExit && "fc--exit",
        flash === "added" && "fc--flash-added",
        flash === "changed" && "fc--flash-changed",
        flash === "removed" && "fc--flash-removed",
        `fc--kind-${card.kind}`,
      )}
      style={style}
      data-card-id={card.id}
      data-card-kind={card.kind}
      data-step-name={card.stepName}
    >
      <svg ref={svgRef} className="fc-rough-border" xmlns={SVG_NS} />
      {hubBadge && (
        <span
          className="fc-hub-badge"
          style={{ background: hubBadge.colour, borderColor: hubBadge.colour }}
          data-revealed={hubBadge.revealed ? "true" : "false"}
          title={`${hubBadge.count} incoming GOTOs${hubBadge.revealed ? " (showing -- click card to hide)" : " (hidden -- click card to show)"}`}
        >
          ← {hubBadge.count}
        </span>
      )}
      <div
        className="fc-body"
        onClick={handleInnerClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
}

function hashSeed(id: string): number {
  let h = 5381;
  for (let i = 0; i < id.length; i++) h = (h * 33) ^ id.charCodeAt(i);
  return Math.abs(h) % 2_147_483_647;
}

export const FlowCard = memo(FlowCardImpl);
