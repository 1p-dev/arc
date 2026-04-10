import { memo } from "react";
import { ChevronLeft, Maximize2, Minimize2, RefreshCw, X, ZoomIn, ZoomOut } from "lucide-react";
import type { FlowdownStackFrame } from "@/components/right-panel/RightPanelContext";

// ---------------------------------------------------------------------------
// FlowBreadcrumbs
// ---------------------------------------------------------------------------
//
// Top toolbar for the flowdown pane. Shows the sub-flow stack as
// breadcrumbs, plus zoom / fit / refresh / close controls.

interface FlowBreadcrumbsProps {
  stack: FlowdownStackFrame[];
  onPop: () => void;
  onJumpToFrame: (index: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomFit: () => void;
  onRefresh: () => void;
  onToggleWide?: () => void;
  onClose: () => void;
  zoomPercent: number;
  isWide: boolean;
}

function FlowBreadcrumbsImpl({
  stack,
  onPop,
  onJumpToFrame,
  onZoomIn,
  onZoomOut,
  onZoomFit,
  onRefresh,
  onToggleWide,
  onClose,
  zoomPercent,
  isWide,
}: FlowBreadcrumbsProps) {
  const canPop = stack.length > 1;
  return (
    <div className="fd-toolbar">
      {canPop && (
        <button
          type="button"
          className="fd-tb-btn"
          onClick={onPop}
          title="Back to parent flow"
          aria-label="Back to parent flow"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      )}

      <div className="fd-tb-crumbs">
        {stack.map((frame, i) => {
          const isLast = i === stack.length - 1;
          return (
            <span key={`${frame.path}-${i}`} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {i > 0 && <span className="fd-tb-sep">/</span>}
              <span
                className={`fd-tb-crumb ${!isLast ? "fd-tb-crumb-past" : ""}`}
                onClick={!isLast ? () => onJumpToFrame(i) : undefined}
                title={frame.path}
              >
                {frame.flowName}
              </span>
            </span>
          );
        })}
      </div>

      <div style={{ width: 1, height: 18, background: "hsl(var(--border))", margin: "0 4px" }} />

      <button type="button" className="fd-tb-btn" onClick={onZoomOut} title="Zoom out" aria-label="Zoom out">
        <ZoomOut className="h-3.5 w-3.5" />
      </button>
      <span className="fd-tb-zoom">{zoomPercent}%</span>
      <button type="button" className="fd-tb-btn" onClick={onZoomIn} title="Zoom in" aria-label="Zoom in">
        <ZoomIn className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className="fd-tb-btn"
        onClick={onZoomFit}
        title="Fit to view"
        aria-label="Fit to view"
        style={{ fontSize: 9, fontWeight: 700 }}
      >
        Fit
      </button>

      <div style={{ width: 1, height: 18, background: "hsl(var(--border))", margin: "0 4px" }} />

      <button type="button" className="fd-tb-btn" onClick={onRefresh} title="Refresh" aria-label="Refresh">
        <RefreshCw className="h-3.5 w-3.5" />
      </button>
      {onToggleWide && (
        <button
          type="button"
          className="fd-tb-btn"
          onClick={onToggleWide}
          title={isWide ? "Standard view" : "Wide view"}
          aria-label={isWide ? "Standard view" : "Wide view"}
        >
          {isWide ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
        </button>
      )}
      <button type="button" className="fd-tb-btn" onClick={onClose} title="Close" aria-label="Close">
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export const FlowBreadcrumbs = memo(FlowBreadcrumbsImpl);
