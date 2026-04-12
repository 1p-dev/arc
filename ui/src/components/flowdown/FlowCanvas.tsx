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
import { FlowFxLayer } from "./FlowFxLayer";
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
  /** v1.3: lint warnings by step name -- cards show a warning indicator. */
  warningSteps?: Map<string, { rule: string; message: string; fix?: string | null }[]>;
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
  { view, selectedStep, onSelectStep, onRunFlow, onZoomChange, recentlyChanged, warningSteps },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  // State for things that must trigger re-renders (toolbar zoom readout, etc.)
  // NOTE: pan is intentionally NOT in React state. It lives in liveViewRef and
  // is written directly to the DOM during drag to avoid re-rendering 20+
  // cards every animation frame. Only zoom is state-tracked so the toolbar
  // updates live.
  const [zoom, setZoom] = useState(1);
  const [measurements, setMeasurements] = useState<Map<string, number>>(new Map());

  // Live view state (written by drag/wheel, read by imperative handle).
  // We write DOM directly instead of React state for drag performance.
  const liveViewRef = useRef({ panX: 0, panY: 0, zoom: 1 });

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

  // ---- Pan & zoom: direct DOM writes ----
  //
  // `applyTransform` writes liveViewRef straight to the DOM. Never triggers a
  // React re-render. Called on every pan frame, every wheel tick, and every
  // imperative pan/zoom. This is the key to 60fps panning without WebGL --
  // React state updates are the slow path, direct style mutation is fast.
  const applyTransform = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const { panX, panY, zoom: z } = liveViewRef.current;
    el.style.transform = `translate(${panX}px, ${panY}px) scale(${z})`;
  }, []);

  // ---- will-change toggle ----
  //
  // will-change: transform is added only during active drag / wheel and
  // released on idle so the browser re-rasterises the composited layer at
  // the new scale. Without this toggle the cached GPU bitmap is scaled
  // (blurry text) until the browser eventually decides on its own to
  // re-rasterise -- which is the "blurred for ages then suddenly fixes
  // itself" problem.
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
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
    }
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      const el = canvasRef.current;
      if (el) el.classList.remove("fd-interacting");
    }, 120);
  }, []);

  // Sync zoom state -> liveViewRef + DOM when zoom changes from the imperative
  // API (zoomIn/zoomOut/zoomToFit/panToStep). Drag + wheel write the ref
  // directly and call applyTransform; they only update the zoom state for the
  // toolbar readout via setZoom afterwards.
  useEffect(() => {
    liveViewRef.current.zoom = zoom;
    applyTransform();
  }, [zoom, applyTransform]);

  // Notify parent of zoom changes (toolbar readout)
  useEffect(() => {
    if (onZoomChange) onZoomChange(zoom);
  }, [zoom, onZoomChange]);

  // ---- Drag to pan + click to select ----
  //
  // IMPORTANT: we do NOT use pointer capture. Pointer capture changes `e.target`
  // on subsequent events to the capturing element, breaking click-target
  // detection. Instead, we attach window-level mousemove/mouseup listeners at
  // pointer-down time and remove them on pointer-up. This mirrors what the
  // working HTML prototype does and keeps click targets accurate.
  const dragRef = useRef<{
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
    movedFar: boolean;
    /** Element pressed on pointer-down. Used for click-target detection -- this
     *  is reliable because pointer-down always reports the actual element. */
    downTarget: HTMLElement | null;
  } | null>(null);

  // Click behaviour (v1.6 UX pass):
  //   - Single click on a card: select + centre + zoom to FOCUS_ZOOM
  //   - Single click on empty canvas: deselect
  //   - Fit-all is available via the Fit button in the toolbar
  //
  // No double-click detection -- dropping it means single click fires
  // immediately (no setTimeout delay), so the primary interaction feels
  // snappy. The tradeoff is that double-click background no longer fits;
  // operators use the toolbar Fit button instead.

  // Resolve a target element to the step name it belongs to (or null for bg)
  const stepNameFromTarget = (target: HTMLElement | null): string | null => {
    if (!target) return null;
    const card = target.closest<HTMLDivElement>(".fc");
    return card?.getAttribute("data-step-name") ?? null;
  };

  const handleClickOrDoubleClick = useCallback(
    (target: HTMLElement | null) => {
      // Chips handle their own clicks via FlowCard's onClick (stopPropagation);
      // if the mousedown was on a chip, bail out and let the click through.
      if (target && target.closest("[data-goto], [data-runflow]")) return;

      const stepName = stepNameFromTarget(target);

      if (stepName) {
        onSelectStep(stepName);
        panToStep(stepName, FOCUS_ZOOM);
      } else {
        // Click empty canvas: deselect only, no zoom change
        onSelectStep(null);
      }
    },
    // panToStep is stable via useCallback
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onSelectStep],
  );

  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    // Let the toolbar, detail panel, and flow info block handle their own clicks
    const targetEl = e.target as HTMLElement;
    if (targetEl.closest(".fd-toolbar, .fd-detail, .fd-flow-info")) {
      return;
    }
    // Only left mouse button
    if (e.button !== 0) return;

    dragRef.current = {
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: liveViewRef.current.panX,
      startPanY: liveViewRef.current.panY,
      movedFar: false,
      downTarget: targetEl,
    };

    // Window-level listeners so we track the pointer even if it leaves the wrap
    const handleMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = ev.clientX - d.startClientX;
      const dy = ev.clientY - d.startClientY;
      if (!d.movedFar && (Math.abs(dx) > CLICK_THRESHOLD_PX || Math.abs(dy) > CLICK_THRESHOLD_PX)) {
        d.movedFar = true;
        // Promote to GPU layer now that we know this is a real drag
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

      // Release the GPU layer so the browser re-rasterises at the final
      // scale (only relevant if we actually dragged).
      if (d.movedFar) {
        endInteractionSoon();
        // It was a drag - nothing else to do, DOM is already synced.
        return;
      }

      // It was a click. Use the pointer-down target - this is always the real
      // element the user pressed on, regardless of browser pointer-capture
      // quirks.
      handleClickOrDoubleClick(d.downTarget);
    };

    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  // ---- Wheel zoom to cursor ----
  //
  // Writes to liveViewRef + DOM directly for responsiveness. Only commits zoom
  // to React state at the end of a wheel burst (debounced via rAF) so the
  // toolbar readout updates without thrashing.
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
    // Keep the point under the cursor fixed in screen space
    const newPanX = mx - (mx - liveViewRef.current.panX) * (newZoom / oldZoom);
    const newPanY = my - (my - liveViewRef.current.panY) * (newZoom / oldZoom);
    liveViewRef.current = { panX: newPanX, panY: newPanY, zoom: newZoom };

    // Composite-accelerate during the burst, release on idle so the
    // browser re-rasterises crisp text at the final scale.
    beginInteraction();
    endInteractionSoon();

    applyTransform();

    // Commit zoom to React state on the next animation frame so the toolbar
    // updates but we don't re-render once per wheel tick.
    if (wheelCommitTimerRef.current !== null) {
      cancelAnimationFrame(wheelCommitTimerRef.current);
    }
    wheelCommitTimerRef.current = requestAnimationFrame(() => {
      wheelCommitTimerRef.current = null;
      setZoom(liveViewRef.current.zoom);
    });
  };

  // ---- Imperative API ----
  // All imperative view changes go through the same path: write liveViewRef +
  // call applyTransform + setZoom state (for the toolbar). We animate the
  // transition via CSS by briefly adding the .fd-smooth class on the canvas.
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

  const panToStep = useCallback(
    (stepName: string, targetZoom?: number) => {
      if (!layout || !wrapRef.current) return;
      const pos = layout.positions.get(stepName);
      if (!pos) return;
      const wrap = wrapRef.current;

      // Fixed constants for the visible viewport rectangle. These match
      // the layout: the detail panel is a 360px right-docked overlay that
      // FlowdownPane mounts on selection; the breadcrumbs toolbar floats
      // at the top of the pane with ~48px vertical footprint.
      //
      // Using constants instead of querying the DOM keeps this function
      // synchronous (no rAF), avoids stale-layout races, and makes the
      // maths obvious. Since single-click always selects a step, the
      // detail panel is always about to be visible, so this is safe.
      const DETAIL_PANEL_WIDTH = 360;
      const TOOLBAR_TOP_INSET = 48;

      const z = targetZoom ?? Math.max(liveViewRef.current.zoom, 0.9);
      const vw = wrap.clientWidth;
      const vh = wrap.clientHeight;

      // Visible area after subtracting the right-docked detail panel and
      // the top toolbar strip.
      const visibleLeft = 0;
      const visibleRight = Math.max(visibleLeft + 100, vw - DETAIL_PANEL_WIDTH);
      const visibleTop = TOOLBAR_TOP_INSET;
      const visibleBottom = vh;

      const visibleCentreX = (visibleLeft + visibleRight) / 2;
      // Place the card's TOP EDGE in the upper third of the visible
      // viewport. This reads more naturally than dead-centre because
      // the operator sees the card title + body starting near the top
      // with room below for context (connectors, the next step, etc).
      const visibleHeight = visibleBottom - visibleTop;
      const targetY = visibleTop + visibleHeight / 3;

      const cx = pos.x + pos.w / 2;

      // panX: card centre → horizontal centre of visible area
      // panY: card TOP edge → upper-third of visible area
      const targetPanX = visibleCentreX - cx * z;
      const targetPanY = targetY - pos.y * z;

      commitView(targetPanX, targetPanY, z, true);
    },
    [layout, commitView],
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

  const resetView = useCallback(() => {
    commitView(0, 0, 1, true);
  }, [commitView]);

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
      onMouseDown={onMouseDown}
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

        <FlowFxLayer
          layout={layout}
          width={Math.max(4000, layout.bounds.maxX + 400)}
          height={Math.max(4000, layout.bounds.maxY + 400)}
          selectedStep={selectedStep}
        />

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
              warnings={warningSteps?.get(step.name) ?? null}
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
  const c1x = x1;
  const c1y = y1 + dy * 0.4;
  const c2x = x2;
  const c2y = y2 - dy * 0.4;
  const d = `M${x1},${y1 + 2} C${c1x},${c1y} ${c2x},${c2y} ${x2},${y2 - 2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-seq" />
      <Arrow tipX={x2} tipY={y2} ctrlX={c2x} ctrlY={c2y} className="fd-arr-seq" />
    </g>
  );
}

function branch(from: Position, to: Position, id: string) {
  const x1 = from.x + from.w / 2;
  const y1 = from.y + from.h;
  const x2 = to.x + to.w / 2;
  const y2 = to.y;
  const dy = y2 - y1;
  const c1x = x1;
  const c1y = y1 + dy * 0.35;
  const c2x = x2;
  const c2y = y2 - dy * 0.35;
  const d = `M${x1},${y1 + 2} C${c1x},${c1y} ${c2x},${c2y} ${x2},${y2 - 2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-branch" />
      <Arrow tipX={x2} tipY={y2} ctrlX={c2x} ctrlY={c2y} className="fd-arr-branch" />
    </g>
  );
}

function gotoForward(from: Position, to: Position, id: string) {
  // Forward GOTOs render as a sequential-style curve (bottom-centre to
  // top-centre) so they integrate cleanly with the layered layout. The
  // visual distinction from a sequential comes from the dashed blue
  // stroke style, not the geometry. Only backward GOTOs need the
  // right-side loop treatment.
  const x1 = from.x + from.w / 2;
  const y1 = from.y + from.h;
  const x2 = to.x + to.w / 2;
  const y2 = to.y;
  if (y2 <= y1) return null;
  const dy = y2 - y1;
  const c1x = x1;
  const c1y = y1 + dy * 0.4;
  const c2x = x2;
  const c2y = y2 - dy * 0.4;
  const d = `M${x1},${y1 + 2} C${c1x},${c1y} ${c2x},${c2y} ${x2},${y2 - 2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-goto-fwd" />
      <Arrow tipX={x2} tipY={y2} ctrlX={c2x} ctrlY={c2y} className="fd-arr-goto" />
    </g>
  );
}

function gotoBackward(from: Position, to: Position, id: string) {
  const x1 = from.x + from.w + 8;
  const y1 = from.y + from.h * 0.5;
  const x2 = to.x + to.w + 8;
  const y2 = to.y + to.h * 0.5;
  const bulge = 60 + Math.abs(y2 - y1) * 0.08;
  const c1x = x1 + bulge;
  const c1y = y1;
  const c2x = x2 + bulge;
  const c2y = y2;
  const d = `M${x1},${y1} C${c1x},${c1y} ${c2x},${c2y} ${x2},${y2}`;
  return (
    <g key={id}>
      <path d={d} className="fd-ln-goto-back" />
      <Arrow tipX={x2} tipY={y2} ctrlX={c2x} ctrlY={c2y} className="fd-arr-goto" />
    </g>
  );
}

/**
 * Arrow head that rotates to match the incoming tangent of a cubic bezier.
 *
 * For a cubic bezier B(t), the tangent at t=1 is proportional to (P3 - P2).
 * We take the vector from the last control point (ctrlX, ctrlY) to the tip
 * (tipX, tipY), normalise it, then build a triangle pointing in that
 * direction with its apex at the tip.
 */
function Arrow({
  tipX,
  tipY,
  ctrlX,
  ctrlY,
  className,
}: {
  tipX: number;
  tipY: number;
  ctrlX: number;
  ctrlY: number;
  className: string;
}) {
  const dx = tipX - ctrlX;
  const dy = tipY - ctrlY;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  // Perpendicular to the direction unit vector
  const px = -uy;
  const py = ux;
  const length = 9; // from base to tip
  const half = 4; // base half-width
  // Base centre is behind the tip in the direction of travel
  const bx = tipX - ux * length;
  const by = tipY - uy * length;
  // Two base corners
  const a1x = bx + px * half;
  const a1y = by + py * half;
  const a2x = bx - px * half;
  const a2y = by - py * half;
  return (
    <polygon
      points={`${a1x},${a1y} ${a2x},${a2y} ${tipX},${tipY}`}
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
