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
import type { FlowView } from "@flowdown/parseBlocks.js";
import {
  CARD_WIDTH,
  useFlowLayout,
  type Connector,
  type LayoutResult,
  type Position,
} from "./useFlowLayout";
import { FlowCard, type FlashKind } from "./FlowCard";
import { useFlowChangeAnimation } from "./useFlowChangeAnimation";
import "./flowdown.css";

// ---------------------------------------------------------------------------
// FlowCanvas
// ---------------------------------------------------------------------------
//
// Pannable, zoomable canvas that renders a FlowView as cards + SVG connectors.
// Handles pan, zoom-to-cursor, and click-vs-drag disambiguation.

interface FlowCanvasProps {
  view: FlowView | null;
  selectedStep: string | null;
  onSelectStep: (stepName: string | null) => void;
  onRunFlow: (flowName: string) => void;
  /** Called whenever zoom changes so parent toolbars can display it. */
  onZoomChange?: (zoom: number) => void;
  /** Step names that have just changed - flash them. Passed through from parent. */
  recentlyChanged?: { added: Set<string>; changed: Set<string>; removed: Set<string> };
}

export interface FlowCanvasHandle {
  panToStep: (stepName: string, zoom?: number) => void;
  zoomToFit: () => void;
  resetView: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
}

const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2;
const CLICK_THRESHOLD_PX = 5;
const DOUBLE_CLICK_MS = 350;
const FOCUS_ZOOM = 1.2;

export const FlowCanvas = forwardRef<FlowCanvasHandle, FlowCanvasProps>(function FlowCanvas(
  { view, selectedStep, onSelectStep, onRunFlow, onZoomChange, recentlyChanged },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [measurements, setMeasurements] = useState<Map<string, number>>(new Map());

  // Compute layout from current measurements
  const layout = useFlowLayout(view, measurements);
  const changeState = useFlowChangeAnimation(recentlyChanged);

  // Step names set for keyword highlighting (cheap to compute)
  const stepNames = useMemo(() => {
    const s = new Set<string>();
    if (view) for (const step of view.steps) s.add(step.name.toLowerCase());
    return s;
  }, [view]);

  // ---- Measurement pass ----
  // After render, measure card heights and re-layout if anything differs.
  useLayoutEffect(() => {
    if (!view || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const nextMap = new Map<string, number>();
    let changed = false;
    view.steps.forEach((step) => {
      const el = canvas.querySelector<HTMLDivElement>(
        `.fc[data-step-name="${cssEscape(step.name)}"]`,
      );
      if (!el) return;
      const h = el.offsetHeight;
      nextMap.set(step.name, h);
      if (measurements.get(step.name) !== h) changed = true;
    });
    if (changed || nextMap.size !== measurements.size) {
      setMeasurements(nextMap);
    }
  }, [view, measurements, layout]);

  // ---- Pan & zoom ----
  const updateTransform = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    el.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  }, [pan, zoom]);

  useEffect(() => {
    updateTransform();
  }, [updateTransform]);

  // Notify parent of zoom changes
  useEffect(() => {
    if (onZoomChange) onZoomChange(zoom);
  }, [zoom, onZoomChange]);

  // ---- Drag to pan + click to select ----
  const dragRef = useRef<{
    active: boolean;
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
    movedFar: boolean;
  } | null>(null);

  // Click tracking for single-vs-double-click discrimination
  const lastClickRef = useRef<{ time: number; target: string | null }>({ time: 0, target: null });
  // Tracks the step currently zoomed via double-click, so a second
  // double-click on the same card toggles to fit-all.
  const focusedStepRef = useRef<string | null>(null);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest(".fd-toolbar, .fd-detail, .fd-flow-info")) {
      return;
    }
    const wrap = wrapRef.current;
    if (!wrap) return;
    wrap.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: pan.x,
      startPanY: pan.y,
      movedFar: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || !d.active) return;
    const dx = e.clientX - d.startClientX;
    const dy = e.clientY - d.startClientY;
    if (!d.movedFar && (Math.abs(dx) > CLICK_THRESHOLD_PX || Math.abs(dy) > CLICK_THRESHOLD_PX)) {
      d.movedFar = true;
    }
    if (d.movedFar) {
      setPan({ x: d.startPanX + dx, y: d.startPanY + dy });
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    const wrap = wrapRef.current;
    if (wrap && wrap.hasPointerCapture(e.pointerId)) {
      wrap.releasePointerCapture(e.pointerId);
    }
    if (!d || d.movedFar) return;

    const targetEl = e.target as HTMLElement;

    // Inner chips (GOTO / RUN FLOW) handle themselves via FlowCard's onClick
    // handler. Bail out here so the card's step selection doesn't fire first
    // and cause a flicker.
    if (targetEl.closest("[data-goto], [data-runflow]")) {
      return;
    }

    const cardEl = targetEl.closest<HTMLDivElement>(".fc");
    const stepName = cardEl?.getAttribute("data-step-name") ?? null;
    const now = Date.now();

    const isDouble =
      now - lastClickRef.current.time < DOUBLE_CLICK_MS &&
      lastClickRef.current.target === stepName;

    if (isDouble) {
      // Double-click - zoom behaviour, reset click tracker so a third click
      // doesn't count as another double.
      lastClickRef.current = { time: 0, target: null };
      if (stepName) {
        // Always ensure the double-clicked card is selected so the detail
        // panel shows it.
        onSelectStep(stepName);
        if (focusedStepRef.current === stepName) {
          // Already focused on this one - toggle to fit-all
          zoomToFit();
          focusedStepRef.current = null;
        } else {
          panToStep(stepName, FOCUS_ZOOM);
          focusedStepRef.current = stepName;
        }
      } else {
        // Double-click on empty canvas - fit-all
        zoomToFit();
        focusedStepRef.current = null;
      }
      return;
    }

    // Single click (could still become a double - we record it)
    lastClickRef.current = { time: now, target: stepName };
    if (stepName) {
      onSelectStep(stepName);
    } else {
      onSelectStep(null);
    }
  };

  // ---- Wheel zoom to cursor ----
  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const oldZoom = zoom;
    const step = e.deltaY > 0 ? -0.08 : 0.08;
    const newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, oldZoom + step));
    if (newZoom === oldZoom) return;
    // Keep the point under the cursor fixed
    const newPanX = mx - (mx - pan.x) * (newZoom / oldZoom);
    const newPanY = my - (my - pan.y) * (newZoom / oldZoom);
    setZoom(newZoom);
    setPan({ x: newPanX, y: newPanY });
  };

  // ---- Imperative API ----
  const panToStep = useCallback(
    (stepName: string, targetZoom?: number) => {
      if (!layout || !wrapRef.current) return;
      const pos = layout.positions.get(stepName);
      if (!pos) return;
      const wrap = wrapRef.current;
      const z = targetZoom ?? Math.max(zoom, 0.9);
      const vw = wrap.clientWidth;
      const vh = wrap.clientHeight;
      // Centre of card in world coords
      const cx = pos.x + pos.w / 2;
      const cy = pos.y + pos.h / 2;
      // We want: (cx * z) + panX = vw/2 => panX = vw/2 - cx*z
      setZoom(z);
      setPan({ x: vw / 2 - cx * z, y: vh / 2 - cy * z });
    },
    [layout, zoom],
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
    setZoom(z);
    setPan({
      x: (wrap.clientWidth - w * z) / 2 - minX * z,
      y: (wrap.clientHeight - h * z) / 2 - minY * z,
    });
  }, [layout]);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const zoomIn = useCallback(() => {
    setZoom((z) => Math.min(MAX_ZOOM, z + 0.15));
  }, []);

  const zoomOut = useCallback(() => {
    setZoom((z) => Math.max(MIN_ZOOM, z - 0.15));
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      panToStep,
      zoomToFit,
      resetView,
      zoomIn,
      zoomOut,
    }),
    [panToStep, zoomToFit, resetView, zoomIn, zoomOut],
  );

  // ---- Inner chip clicks (GOTO / RUN FLOW) ----
  const handleInnerClick = useCallback(
    (target: { kind: "goto"; stepName: string } | { kind: "runflow"; flowName: string }) => {
      if (target.kind === "goto") {
        onSelectStep(target.stepName);
        panToStep(target.stepName);
      } else {
        onRunFlow(target.flowName);
      }
    },
    [onSelectStep, panToStep, onRunFlow],
  );

  // ---- Render ----
  if (!view || !layout) return null;

  return (
    <div
      ref={wrapRef}
      className="fd-canvas-wrap"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onWheel={onWheel}
    >
      <div ref={canvasRef} className="fd-canvas">
        <svg
          ref={svgRef}
          className="fd-svg"
          width={Math.max(4000, layout.bounds.maxX + 400)}
          height={Math.max(4000, layout.bounds.maxY + 400)}
        >
          {layout.connectors.map((c) => (
            <ConnectorLine key={c.id} connector={c} positions={layout.positions} />
          ))}
        </svg>

        {view.steps.map((step, i) => {
          const pos = layout.positions.get(step.name);
          if (!pos) return null;
          let flash: FlashKind = null;
          if (changeState.added.has(step.name)) flash = "added";
          else if (changeState.changed.has(step.name)) flash = "changed";
          else if (changeState.removed.has(step.name)) flash = "removed";
          return (
            <FlowCard
              key={step.name}
              step={step}
              selected={selectedStep === step.name}
              flash={flash}
              stepNames={stepNames}
              style={{
                left: `${pos.x}px`,
                top: `${pos.y}px`,
                animationDelay: `${Math.min(i, 20) * 0.03}s`,
              }}
              onInnerClick={handleInnerClick}
            />
          );
        })}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Connector line renderer
// ---------------------------------------------------------------------------

interface ConnectorLineProps {
  connector: Connector;
  positions: Map<string, Position>;
}

function ConnectorLine({ connector, positions }: ConnectorLineProps) {
  const from = positions.get(connector.fromStep);
  const to = positions.get(connector.toStep);
  if (!from || !to) return null;

  switch (connector.type) {
    case "sequential":
      return sequential(from, to, connector.id);
    case "branch":
      return branch(from, to, connector.id);
    case "goto-forward":
      return gotoForward(from, to, connector.id);
    case "goto-backward":
      return gotoBackward(from, to, connector.id);
    default:
      return null;
  }
}

function sequential(from: Position, to: Position, id: string) {
  const x1 = from.x + from.w / 2;
  const y1 = from.y + from.h;
  const x2 = to.x + to.w / 2;
  const y2 = to.y;
  if (y2 <= y1) return null;
  const dy = y2 - y1;
  const d = `M${x1},${y1 + 2} C${x1},${y1 + dy * 0.4} ${x2},${y2 - dy * 0.4} ${x2},${y2 - 2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-seq" />
      <Arrow x={x2} y={y2} className="fd-arr-seq" />
    </g>
  );
}

function branch(from: Position, to: Position, id: string) {
  const x1 = from.x + from.w / 2;
  const y1 = from.y + from.h;
  const x2 = to.x + to.w / 2;
  const y2 = to.y;
  const dy = y2 - y1;
  const d = `M${x1},${y1 + 2} C${x1},${y1 + dy * 0.35} ${x2},${y2 - dy * 0.35} ${x2},${y2 - 2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-branch" />
      <Arrow x={x2} y={y2} className="fd-arr-branch" />
    </g>
  );
}

function gotoForward(from: Position, to: Position, id: string) {
  const x1 = from.x + from.w + 8;
  const y1 = from.y + from.h / 2;
  const x2 = to.x + to.w + 8;
  const y2 = to.y + 10;
  const bulge = 50 + Math.abs(y2 - y1) * 0.1;
  const d = `M${x1},${y1} C${x1 + bulge},${y1} ${x2 + bulge},${y2} ${x2},${y2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-goto-fwd" />
      <Arrow x={x2} y={y2} className="fd-arr-goto" />
    </g>
  );
}

function gotoBackward(from: Position, to: Position, id: string) {
  const x1 = from.x + from.w + 8;
  const y1 = from.y + from.h * 0.5;
  const x2 = to.x + to.w + 8;
  const y2 = to.y + to.h * 0.5;
  const bulge = 60 + Math.abs(y2 - y1) * 0.08;
  const d = `M${x1},${y1} C${x1 + bulge},${y1} ${x2 + bulge},${y2} ${x2},${y2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-goto-back" />
      <Arrow x={x2} y={y2} className="fd-arr-goto" />
    </g>
  );
}

function Arrow({ x, y, className }: { x: number; y: number; className: string }) {
  return (
    <polygon
      points={`${x - 4},${y - 7} ${x + 4},${y - 7} ${x},${y}`}
      className={className}
    />
  );
}

// ---------------------------------------------------------------------------
// Utility: CSS selector escape
// ---------------------------------------------------------------------------

function cssEscape(value: string): string {
  if (typeof (window as any).CSS !== "undefined" && typeof (window as any).CSS.escape === "function") {
    return (window as any).CSS.escape(value);
  }
  return value.replace(/(["\\])/g, "\\$1");
}
