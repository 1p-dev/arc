import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { FlowCanvas, type FlowCanvasHandle } from "@/components/flowdown/FlowCanvas";
import { FlowDetailPanel } from "@/components/flowdown/FlowDetailPanel";
import { FlowBreadcrumbs } from "@/components/flowdown/FlowBreadcrumbs";
import { useFlowdownFile } from "@/components/flowdown/useFlowdownFile";
import { panelCommandBus } from "@/components/flowdown/panelCommandBus";
import {
  useRightPanel,
  type FlowdownStackFrame,
  type PreviewMode,
} from "@/components/right-panel/RightPanelContext";
import type { StepView } from "@flowdown/parseBlocks.js";
import "@/components/flowdown/flowdown.css";

// ---------------------------------------------------------------------------
// FlowdownPane
// ---------------------------------------------------------------------------
//
// Right-panel tool for rendering .flow.md files as interactive flowcharts.
// Reads the current top-of-stack frame from RightPanelContext, fetches and
// parses the file, and hands the parsed view to FlowCanvas.

interface FlowdownPaneProps {
  frame: FlowdownStackFrame;
  mode: PreviewMode;
  onToggleMode: () => void;
  onClose: () => void;
}

export default function FlowdownPane({ frame, mode, onToggleMode, onClose }: FlowdownPaneProps) {
  const {
    flowdownTarget,
    popFlowdownSubflow,
    pushFlowdownSubflow,
    setFlowdownSelectedStep,
    setFlowdownFlowName,
  } = useRightPanel();

  const canvasRef = useRef<FlowCanvasHandle>(null);
  const [zoom, setZoom] = useState(1);

  const { parsedFlow, flowView, loading, error, diff, refresh } = useFlowdownFile(
    frame.workspaceId,
    frame.path,
  );

  // Once we have a parsed flow, update the frame's flowName if it differs
  useEffect(() => {
    if (!parsedFlow?.name) return;
    if (parsedFlow.name === frame.flowName) return;
    setFlowdownFlowName(parsedFlow.name);
  }, [parsedFlow?.name, frame.flowName, setFlowdownFlowName]);

  const stack = flowdownTarget?.stack ?? [frame];

  // ---- Selection handling ----
  const handleSelectStep = useCallback(
    (stepName: string | null) => {
      setFlowdownSelectedStep(stepName);
    },
    [setFlowdownSelectedStep],
  );

  const selectedStepView: StepView | null = useMemo(() => {
    if (!flowView || !frame.selectedStep) return null;
    return flowView.steps.find((s) => s.name === frame.selectedStep) ?? null;
  }, [flowView, frame.selectedStep]);

  // ---- Sub-flow navigation ----
  const handleRunFlow = useCallback(
    (flowName: string) => {
      // Resolve flowName → path. Convention: sibling file in the same directory
      // with ".flow.md" extension. Later, a flow management layer will provide
      // a real resolver.
      const dir = frame.path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
      const nextPath = dir ? `${dir}/${flowName}.flow.md` : `${flowName}.flow.md`;
      pushFlowdownSubflow(
        { workspaceId: frame.workspaceId, path: nextPath },
        flowName,
      );
    },
    [frame.workspaceId, frame.path, pushFlowdownSubflow],
  );

  const handleJumpToFrame = useCallback(
    (index: number) => {
      // Pop frames until we reach `index`
      const currentLen = stack.length;
      const pops = currentLen - 1 - index;
      for (let i = 0; i < pops; i++) popFlowdownSubflow();
    },
    [stack.length, popFlowdownSubflow],
  );

  // ---- Keyboard: Escape pops sub-flow or closes detail panel ----
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (frame.selectedStep) {
        handleSelectStep(null);
      } else if (stack.length > 1) {
        popFlowdownSubflow();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [frame.selectedStep, stack.length, handleSelectStep, popFlowdownSubflow]);

  // ---- LLM-originated command bus ----
  useEffect(() => {
    const unsub = panelCommandBus.subscribe((cmd) => {
      if (cmd.kind !== "flowdown") return;
      const canvas = canvasRef.current;
      switch (cmd.type) {
        case "focus_step":
          handleSelectStep(cmd.stepName);
          // Small delay so the detail panel mounts before we pan, otherwise
          // the viewport maths uses a stale size.
          requestAnimationFrame(() => canvas?.panToStep(cmd.stepName));
          break;
        case "zoom_fit":
          canvas?.zoomToFit();
          break;
        case "zoom_in":
          canvas?.zoomIn();
          break;
        case "zoom_out":
          canvas?.zoomOut();
          break;
        case "reset_view":
          canvas?.resetView();
          break;
        case "clear_selection":
          handleSelectStep(null);
          break;
      }
    });
    return unsub;
  }, [handleSelectStep]);

  // ---- Detail panel close / goto ----
  const handleDetailClose = useCallback(() => handleSelectStep(null), [handleSelectStep]);
  const handleDetailGoto = useCallback(
    (targetStepName: string) => {
      handleSelectStep(targetStepName);
      canvasRef.current?.panToStep(targetStepName);
    },
    [handleSelectStep],
  );

  // ---- Step names set for keyword highlighting in the detail panel ----
  const stepNames = useMemo(() => {
    const s = new Set<string>();
    if (flowView) for (const step of flowView.steps) s.add(step.name.toLowerCase());
    return s;
  }, [flowView]);

  // ---- Diff passthrough for animation ----
  const recentlyChanged = useMemo(() => {
    if (!diff) return undefined;
    return { added: diff.added, changed: diff.changed, removed: diff.removed };
  }, [diff]);

  // ---- Render ----
  return (
    <div className="relative h-full min-h-0 w-full" data-flowdown-pane>
      <FlowBreadcrumbs
        stack={stack}
        onPop={popFlowdownSubflow}
        onJumpToFrame={handleJumpToFrame}
        onZoomIn={() => canvasRef.current?.zoomIn()}
        onZoomOut={() => canvasRef.current?.zoomOut()}
        onZoomFit={() => canvasRef.current?.zoomToFit()}
        onRefresh={refresh}
        onToggleWide={onToggleMode}
        onClose={onClose}
        zoomPercent={Math.round(zoom * 100)}
        isWide={mode === "wide"}
      />

      {loading && !flowView && (
        <div className="fd-overlay">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      )}

      {error && !flowView && (
        <div className="fd-overlay">
          <div className="fd-error">
            <strong>Failed to load flow.</strong>
            <br />
            {error}
          </div>
        </div>
      )}

      {flowView && (
        <>
          <div className="fd-flow-info">
            <h2>{flowView.name}</h2>
            {flowView.description && <p>{flowView.description}</p>}
            {flowView.trigger && (
              <div className="fd-flow-info-trigger">
                <b>Trigger:</b> {flowView.trigger}
              </div>
            )}
          </div>

          <FlowCanvas
            ref={canvasRef}
            view={flowView}
            selectedStep={frame.selectedStep}
            onSelectStep={handleSelectStep}
            onRunFlow={handleRunFlow}
            onZoomChange={setZoom}
            recentlyChanged={recentlyChanged}
          />

          {selectedStepView && (
            <FlowDetailPanel
              step={selectedStepView}
              stepNames={stepNames}
              onClose={handleDetailClose}
              onGotoClick={handleDetailGoto}
              onRunFlowClick={handleRunFlow}
            />
          )}
        </>
      )}
    </div>
  );
}
