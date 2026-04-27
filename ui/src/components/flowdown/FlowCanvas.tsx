import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FlowGraph } from "@flowdown/visualGraph.js";
import { useVisualGraphLayout, type CardPosition } from "./useVisualGraphLayout";
import { FlowCard, type FlashKind } from "./FlowCard";
import { FlowLinesLayer } from "./FlowLinesLayer";
import "./flowdown.css";

// ---------------------------------------------------------------------------
// FlowCanvas -- pannable/zoomable canvas for the card-and-line graph.
// ---------------------------------------------------------------------------
//
// Renders:
//   - Dashed step group boxes (behind everything) with the step name label
//   - SVG lines between cards, with arrow heads and optional labels
//   - Uniform FlowCard nodes
//
// Interactions:
//   - Drag to pan (window-level listeners, no pointer capture)
//   - Wheel to zoom at cursor
//   - Click card -> parent's onSelectCard
//   - Click GOTO / RUN FLOW chip -> parent's onRunFlow / onNavigateStep

export interface FlowCanvasHandle {
  panToCard: (cardId: string, targetZoom?: number) => void;
  zoomToFit: () => void;
  resetView: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
}

interface FlowCanvasProps {
  graph: FlowGraph | null;
  selectedCardId: string | null;
  onSelectCard: (cardId: string | null) => void;
  onRunFlow: (flowName: string) => void;
  /** Called when a GOTO chip is clicked -- parent selects + pans to the target. */
  onNavigateStep: (stepName: string) => void;
  onZoomChange?: (zoom: number) => void;
  /** Card ids that have just changed/added/removed for flash animation. */
  recentlyChanged?: {
    added: Set<string>;
    changed: Set<string>;
    removed: Set<string>;
  };
  /**
   * Width (px) of an overlay panel sitting on top of the canvas's right
   * edge. Used by `panToCard` to keep focused cards inside the visible
   * band rather than under the panel. Defaults to 360 to match the
   * preview pane's floating detail panel. Pass 0 when the canvas lives
   * in its own grid column with no overlay (e.g. the run-detail page).
   */
  rightOverlayWidth?: number;
}

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;
const CLICK_THRESHOLD_PX = 5;
const FOCUS_ZOOM = 1.0;

export const FlowCanvas = forwardRef<FlowCanvasHandle, FlowCanvasProps>(function FlowCanvas(
  { graph, selectedCardId, onSelectCard, onRunFlow, onNavigateStep, onZoomChange, recentlyChanged, rightOverlayWidth = 360 },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);

  const [zoom, setZoom] = useState(1);
  const [measurements, setMeasurements] = useState<Map<string, number>>(new Map());
  const [revealedHubs, setRevealedHubs] = useState<Set<string>>(() => new Set());

  const liveViewRef = useRef({ panX: 0, panY: 0, zoom: 1 });

  const layout = useVisualGraphLayout(graph, measurements);

  const stepNames = useMemo(() => {
    const s = new Set<string>();
    if (graph) for (const g of graph.stepGroups) s.add(g.stepName.toLowerCase());
    return s;
  }, [graph]);

  const stepEntryIds = useMemo(() => {
    const s = new Set<string>();
    if (graph) for (const g of graph.stepGroups) if (g.entryId) s.add(g.entryId);
    return s;
  }, [graph]);

  const flowEntryId = useMemo(() => {
    if (!graph) return null;
    for (const g of graph.stepGroups) if (g.entryId) return g.entryId;
    return null;
  }, [graph]);

  // ---- Hub detection ----
  //
  // A "hub" is a card with many incoming GOTOs. Drawing them all as lines
  // turns the canvas into spaghetti. Instead we hide those goto lines by
  // default and show a coloured numbered badge on each source card pointing
  // to the hub, plus the same colour on the hub card. Clicking either
  // reveals the hidden paths.
  const HUB_THRESHOLD = 4;
  const HUB_COLOURS = useMemo(
    () => [
      "#0ea5a0", // teal
      "#c026d3", // fuchsia
      "#059669", // emerald
      "#f59e0b", // amber (warm)
      "#7c3aed", // violet
      "#db2777", // pink
      "#0284c7", // sky
      "#65a30d", // lime
    ],
    [],
  );
  const hubs = useMemo(() => {
    const result = new Map<string, { index: number; colour: string; stepName: string; count: number }>();
    if (!graph) return result;
    const incoming = new Map<string, string[]>();
    for (const line of graph.lines) {
      if (line.kind !== "goto-forward" && line.kind !== "goto-backward") continue;
      if (!incoming.has(line.to)) incoming.set(line.to, []);
      incoming.get(line.to)!.push(line.from);
    }
    const cardById = new Map(graph.cards.map((c) => [c.id, c]));
    const ordered = [...incoming.entries()]
      .filter(([, srcs]) => srcs.length >= HUB_THRESHOLD)
      .sort((a, b) => b[1].length - a[1].length);
    ordered.forEach(([targetId, sourceIds], i) => {
      const target = cardById.get(targetId);
      result.set(targetId, {
        index: i + 1,
        colour: HUB_COLOURS[i % HUB_COLOURS.length],
        stepName: target?.stepName ?? `Hub ${i + 1}`,
        count: sourceIds.length,
      });
    });
    return result;
  }, [graph, HUB_COLOURS]);

  // Lowercased step-name -> hub colour. Passed to highlight() so inline
  // GOTO chips pointing at a hub get the matching coloured background.
  const hubColours = useMemo(() => {
    const m = new Map<string, string>();
    for (const hub of hubs.values()) {
      m.set(hub.stepName.toLowerCase(), hub.colour);
    }
    return m;
  }, [hubs]);

  // Lines to actually draw: strip hub-targeted goto lines unless the hub
  // has been revealed (clicked).
  const visibleLines = useMemo(() => {
    if (!layout) return [];
    if (hubs.size === 0) return layout.lines;
    return layout.lines.filter((ll) => {
      const k = ll.line.kind;
      if (k !== "goto-forward" && k !== "goto-backward") return true;
      if (!hubs.has(ll.line.to)) return true;
      return revealedHubs.has(ll.line.to);
    });
  }, [layout, hubs, revealedHubs]);

  const toggleHub = useCallback((targetId: string) => {
    setRevealedHubs((prev) => {
      const next = new Set(prev);
      if (next.has(targetId)) next.delete(targetId);
      else next.add(targetId);
      return next;
    });
  }, []);

  // ---- Measurement pass ----
  useLayoutEffect(() => {
    if (!graph || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const next = new Map<string, number>();
    let changed = false;
    for (const card of graph.cards) {
      const el = canvas.querySelector<HTMLDivElement>(
        `[data-card-id="${cssEscape(card.id)}"]`,
      );
      if (!el) continue;
      const h = el.offsetHeight;
      next.set(card.id, h);
      if (measurements.get(card.id) !== h) changed = true;
    }
    if (changed || next.size !== measurements.size) {
      setMeasurements(next);
    }
  }, [graph, measurements, layout]);

  // ---- Transform writer (direct DOM for 60fps pan) ----
  //
  // Also drives the parallax dot-field background: the wrap exposes two CSS
  // custom properties that the ::before pseudo-element uses as its
  // background-position. We translate the dots at 1/5 the foreground speed
  // so the grid drifts slowly beneath the graph, giving a perspective feel.
  const PARALLAX_FACTOR = 0.2;
  const applyTransform = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const { panX, panY, zoom: z } = liveViewRef.current;
    el.style.transform = `translate(${panX}px, ${panY}px) scale(${z})`;
    const wrap = wrapRef.current;
    if (wrap) {
      wrap.style.setProperty("--fd-bg-x", `${panX * PARALLAX_FACTOR}px`);
      wrap.style.setProperty("--fd-bg-y", `${panY * PARALLAX_FACTOR}px`);
    }
  }, []);

  useEffect(() => {
    liveViewRef.current.zoom = zoom;
    applyTransform();
  }, [zoom, applyTransform]);

  useEffect(() => {
    if (onZoomChange) onZoomChange(zoom);
  }, [zoom, onZoomChange]);

  // ---- will-change toggle for crisp text at rest ----
  const idleTimerRef = useRef<number | null>(null);
  const beginInteraction = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    el.classList.add("fd-interacting");
  }, []);
  const endInteractionSoon = useCallback(() => {
    if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current);
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      const el = canvasRef.current;
      if (el) el.classList.remove("fd-interacting");
    }, 120);
  }, []);

  // ---- Drag to pan + single-click to select ----
  const dragRef = useRef<{
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
    movedFar: boolean;
    downTarget: HTMLElement | null;
  } | null>(null);

  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const targetEl = e.target as HTMLElement;
    if (targetEl.closest(".fd-toolbar, .fd-detail, .fd-flow-info, .fd-questions")) return;
    if (e.button !== 0) return;

    dragRef.current = {
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: liveViewRef.current.panX,
      startPanY: liveViewRef.current.panY,
      movedFar: false,
      downTarget: targetEl,
    };

    const handleMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = ev.clientX - d.startClientX;
      const dy = ev.clientY - d.startClientY;
      if (!d.movedFar && (Math.abs(dx) > CLICK_THRESHOLD_PX || Math.abs(dy) > CLICK_THRESHOLD_PX)) {
        d.movedFar = true;
        beginInteraction();
      }
      if (d.movedFar) {
        liveViewRef.current.panX = d.startPanX + dx;
        liveViewRef.current.panY = d.startPanY + dy;
        applyTransform();
      }
    };
    const handleUp = (_ev: MouseEvent) => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      const d = dragRef.current;
      dragRef.current = null;
      if (!d) return;
      if (d.movedFar) {
        endInteractionSoon();
        return;
      }
      // Click: chip clicks are handled by FlowCard; find the card root
      if (d.downTarget?.closest("[data-goto], [data-runflow]")) return;
      const cardEl = d.downTarget?.closest<HTMLElement>(".fc");
      const cardId = cardEl?.getAttribute("data-card-id") ?? null;
      if (cardId) {
        onSelectCard(cardId);
        panToCard(cardId, FOCUS_ZOOM);
        // If this card is a GOTO hub, reveal/hide its incoming lines so the
        // operator can see where everything comes from.
        if (hubs.has(cardId)) toggleHub(cardId);
      } else {
        onSelectCard(null);
      }
    };

    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  // ---- Wheel zoom ----
  const wheelCommitTimerRef = useRef<number | null>(null);
  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const oldZoom = liveViewRef.current.zoom;
    const step = e.deltaY > 0 ? -0.08 : 0.08;
    const newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, oldZoom + step));
    if (newZoom === oldZoom) return;
    const newPanX = mx - (mx - liveViewRef.current.panX) * (newZoom / oldZoom);
    const newPanY = my - (my - liveViewRef.current.panY) * (newZoom / oldZoom);
    liveViewRef.current = { panX: newPanX, panY: newPanY, zoom: newZoom };
    beginInteraction();
    endInteractionSoon();
    applyTransform();

    if (wheelCommitTimerRef.current !== null) cancelAnimationFrame(wheelCommitTimerRef.current);
    wheelCommitTimerRef.current = requestAnimationFrame(() => {
      wheelCommitTimerRef.current = null;
      setZoom(liveViewRef.current.zoom);
    });
  };

  // ---- Imperative API ----
  const commitView = useCallback(
    (panX: number, panY: number, z: number, smooth = true) => {
      liveViewRef.current = { panX, panY, zoom: z };
      const el = canvasRef.current;
      if (el) {
        if (smooth) {
          el.classList.add("fd-smooth");
          el.style.transform = `translate(${panX}px, ${panY}px) scale(${z})`;
          window.setTimeout(() => el.classList.remove("fd-smooth"), 320);
        } else {
          el.style.transform = `translate(${panX}px, ${panY}px) scale(${z})`;
        }
      }
      setZoom(z);
    },
    [],
  );

  const panToCard = useCallback(
    (cardId: string, targetZoom?: number) => {
      if (!layout || !wrapRef.current) return;
      const pos = layout.positions.get(cardId);
      if (!pos) return;
      const wrap = wrapRef.current;
      const TOOLBAR_TOP_INSET = 48;
      const EDGE_PAD = 40;
      const z = targetZoom ?? Math.max(liveViewRef.current.zoom, 0.9);
      const vw = wrap.clientWidth;
      const vh = wrap.clientHeight;
      // The canvas may have an overlay panel on its right (preview pane).
      // When the canvas lives in its own grid column (run-detail page),
      // pass rightOverlayWidth=0 so the visible band fills the wrap.
      const visibleWidth = Math.max(100, vw - (rightOverlayWidth ?? 0));
      const visibleCentreX = visibleWidth / 2;
      const visibleTop = TOOLBAR_TOP_INSET;
      const visibleBottom = vh;
      const targetY = visibleTop + Math.max(0, visibleBottom - visibleTop) / 3;

      // Vertical context bounds -- when the whole graph fits inside the
      // viewport we centre the graph instead of pushing its edges off
      // screen to place the node at targetY. Mirrors the horizontal
      // clamp below.
      const graphTop = layout.bounds.minY * z;
      const graphBottom = layout.bounds.maxY * z;
      const graphHeight = graphBottom - graphTop;

      // Horizontal anchor: prefer keeping connected cards (parents, children,
      // branch targets) in view -- they carry the flow context. Row siblings
      // are a secondary nice-to-have: only used if the card has no connections.
      // Anchor pans to the centre of the chosen context; clamp at the end so
      // the focused card is always fully visible.
      let ctxMinX = pos.x;
      let ctxMaxX = pos.x + pos.w;
      const includeCard = (p: CardPosition) => {
        if (p.x < ctxMinX) ctxMinX = p.x;
        if (p.x + p.w > ctxMaxX) ctxMaxX = p.x + p.w;
      };
      let hasConnections = false;
      if (graph) {
        for (const line of graph.lines) {
          const otherId =
            line.from === cardId ? line.to :
            line.to === cardId ? line.from :
            null;
          if (!otherId) continue;
          const other = layout.positions.get(otherId);
          if (other) {
            includeCard(other);
            hasConnections = true;
          }
        }
      }
      if (!hasConnections) {
        for (const p of layout.positions.values()) {
          if (Math.abs(p.y - pos.y) < 2) includeCard(p);
        }
      }
      const ctxCx = (ctxMinX + ctxMaxX) / 2;
      let panX = visibleCentreX - ctxCx * z;

      // Clamp so the focused card sits fully inside the visible band.
      const cardLeft = pos.x * z + panX;
      const cardRight = (pos.x + pos.w) * z + panX;
      if (cardLeft < EDGE_PAD) {
        panX = EDGE_PAD - pos.x * z;
      } else if (cardRight > visibleWidth - EDGE_PAD) {
        panX = visibleWidth - EDGE_PAD - (pos.x + pos.w) * z;
      }

      // Vertical pan. Prefer centring the graph when it fits in the
      // viewport. The toolbar-top inset only matters when the graph is
      // too tall to fit -- at that point we need room for the floating
      // info icon. When the graph fits, centre in the full wrap height
      // (same as zoomToFit) so the graph doesn't sit visually low.
      let panY: number;
      if (graphHeight + EDGE_PAD * 2 <= vh) {
        panY = (vh - graphHeight) / 2 - graphTop;
      } else {
        panY = targetY - pos.y * z;
        const topScreen = graphTop + panY;
        const bottomScreen = graphBottom + panY;
        if (topScreen > visibleTop + EDGE_PAD) {
          panY = visibleTop + EDGE_PAD - graphTop;
        } else if (bottomScreen < visibleBottom - EDGE_PAD) {
          panY = visibleBottom - EDGE_PAD - graphBottom;
        }
      }

      commitView(panX, panY, z, true);
    },
    [layout, commitView, rightOverlayWidth, graph],
  );

  const zoomToFit = useCallback(() => {
    if (!layout || !wrapRef.current) return;
    const wrap = wrapRef.current;
    const { minX, minY, maxX, maxY } = layout.bounds;
    const w = maxX - minX;
    const h = maxY - minY;
    if (w <= 0 || h <= 0) return;
    const padding = 80;
    const zx = (wrap.clientWidth - padding * 2) / w;
    const zy = (wrap.clientHeight - padding * 2) / h;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(zx, zy)));
    commitView(
      (wrap.clientWidth - w * z) / 2 - minX * z,
      (wrap.clientHeight - h * z) / 2 - minY * z,
      z,
      true,
    );
  }, [layout, commitView]);

  const resetView = useCallback(() => commitView(0, 0, 1, true), [commitView]);
  const zoomIn = useCallback(() => {
    const z = Math.min(MAX_ZOOM, liveViewRef.current.zoom + 0.15);
    commitView(liveViewRef.current.panX, liveViewRef.current.panY, z, true);
  }, [commitView]);
  const zoomOut = useCallback(() => {
    const z = Math.max(MIN_ZOOM, liveViewRef.current.zoom - 0.15);
    commitView(liveViewRef.current.panX, liveViewRef.current.panY, z, true);
  }, [commitView]);

  useImperativeHandle(
    ref,
    () => ({ panToCard, zoomToFit, resetView, zoomIn, zoomOut }),
    [panToCard, zoomToFit, resetView, zoomIn, zoomOut],
  );

  // Inner chip clicks from cards
  const handleInnerClick = useCallback(
    (target: { kind: "goto"; stepName: string } | { kind: "runflow"; flowName: string }) => {
      if (target.kind === "goto") {
        onNavigateStep(target.stepName);
      } else {
        onRunFlow(target.flowName);
      }
    },
    [onNavigateStep, onRunFlow],
  );

  // ---- Render ----
  if (!graph || !layout) return null;

  return (
    <div
      ref={wrapRef}
      className="fd-canvas-wrap"
      onMouseDown={onMouseDown}
      onWheel={onWheel}
    >
      <div ref={canvasRef} className="fd-canvas">
        {/* Pencil-style lines + arrows (rough.js) */}
        <FlowLinesLayer
          lines={visibleLines}
          width={Math.max(4000, layout.bounds.maxX + 400)}
          height={Math.max(4000, layout.bounds.maxY + 400)}
        />

        {/* Cards */}
        {graph.cards.map((card, i) => {
          const pos = layout.positions.get(card.id);
          if (!pos) return null;
          let flash: FlashKind = null;
          if (recentlyChanged?.added.has(card.id)) flash = "added";
          else if (recentlyChanged?.changed.has(card.id)) flash = "changed";
          else if (recentlyChanged?.removed.has(card.id)) flash = "removed";
          const asHub = hubs.get(card.id);
          return (
            <FlowCard
              key={card.id}
              card={card}
              selected={selectedCardId === card.id}
              flash={flash}
              stepNames={stepNames}
              hubBadge={
                asHub
                  ? {
                      colour: asHub.colour,
                      count: asHub.count,
                      revealed: revealedHubs.has(card.id),
                    }
                  : undefined
              }
              hubColours={hubColours}
              onHubClick={toggleHub}
              isStepEntry={stepEntryIds.has(card.id)}
              isFlowEntry={card.id === flowEntryId}
              style={{
                left: `${pos.x}px`,
                top: `${pos.y}px`,
                animationDelay: `${Math.min(i, 20) * 0.02}s`,
              }}
              onInnerClick={handleInnerClick}
            />
          );
        })}
      </div>
    </div>
  );
});

function cssEscape(v: string): string {
  if (typeof (window as any).CSS !== "undefined" && typeof (window as any).CSS.escape === "function") {
    return (window as any).CSS.escape(v);
  }
  return v.replace(/(["\\])/g, "\\$1");
}
