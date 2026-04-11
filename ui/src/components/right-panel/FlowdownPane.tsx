import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useJobsApi } from "@/gateway/jobsApi";
import { FlowCanvas, type FlowCanvasHandle } from "@/components/flowdown/FlowCanvas";
import { FlowDetailPanel } from "@/components/flowdown/FlowDetailPanel";
import { FlowBreadcrumbs } from "@/components/flowdown/FlowBreadcrumbs";
import { useFlowdownFile } from "@/components/flowdown/useFlowdownFile";
import { useFlowdownLintAndCaps } from "@/components/flowdown/useFlowdownLintAndCaps";
import { panelCommandBus } from "@/components/flowdown/panelCommandBus";
import { flowdownContextBus } from "@/components/flowdown/flowdownContextBus";
import {
  useRightPanel,
  type FlowdownStackFrame,
  type PreviewMode,
} from "@/components/right-panel/RightPanelContext";
import type { StepView } from "@flowdown/parseBlocks.js";
import type { FlowRequirement, FlowAssumption } from "@flowdown/types.js";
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

  const gateway = useGateway();
  const jobsApi = useJobsApi();
  const canvasRef = useRef<FlowCanvasHandle>(null);
  const [zoom, setZoom] = useState(1);
  const [assumptionsOpen, setAssumptionsOpen] = useState(false);
  const [questionsOpen, setQuestionsOpen] = useState(true);
  const [fileRevision, setFileRevision] = useState(0);

  const { parsedFlow, flowView, rawContent, loading, error, diff, refresh } = useFlowdownFile(
    frame.workspaceId,
    frame.path,
  );

  // Bump lint/caps revision whenever the file revision advances (i.e. the
  // orchestration stream signalled a file change and we re-parsed).
  useEffect(() => {
    if (parsedFlow) setFileRevision((r) => r + 1);
  }, [parsedFlow]);

  // v1.3: fetch lint results + capability report in parallel with the file
  const { lint, capabilities, error: lintError } = useFlowdownLintAndCaps(
    frame.workspaceId,
    frame.path,
    fileRevision,
  );

  // Pre-compute warning maps keyed by step name for the canvas + cards
  const lintByStep = useMemo(() => {
    const map = new Map<string, { rule: string; message: string; fix?: string | null }[]>();
    if (!lint) return map;
    const push = (entry: { step?: string | null; rule: string; message: string; fix?: string | null; status: string }) => {
      if (entry.status !== "error" && entry.status !== "warning") return;
      if (!entry.step) return;
      const existing = map.get(entry.step) ?? [];
      existing.push({ rule: entry.rule, message: entry.message, fix: entry.fix });
      map.set(entry.step, existing);
    };
    for (const r of lint.pass1.results) push(r);
    for (const r of lint.pass2.results) push(r);
    return map;
  }, [lint]);

  const q1Questions = useMemo(() => {
    if (!lint) return [];
    const out: { step: string; message: string }[] = [];
    for (const r of lint.pass2.results) {
      if (r.rule === "Q1" && r.status === "warning" && r.step) {
        out.push({ step: r.step, message: r.message });
      }
    }
    return out;
  }, [lint]);

  // Look up availability for a declared requirement id
  const requireAvailability = useMemo(() => {
    const map = new Map<string, boolean>();
    if (!capabilities) return map;
    for (const entry of capabilities.declared) map.set(entry.id, entry.available);
    return map;
  }, [capabilities]);

  // Warnings keyed by requirement id (C1: unused requirement)
  const unusedRequires = useMemo(() => {
    const set = new Set<string>();
    if (!lint) return set;
    for (const r of lint.pass1.results) {
      if (r.rule === "C1" && (r.status === "warning" || r.status === "error")) {
        // Extract requirement id from message (best effort - message format:
        // "declared requirement ... never used" or similar)
        // Simpler: mark any requirement whose name appears in the message
        const msg = r.message.toLowerCase();
        if (!flowView) continue;
        for (const req of flowView.requires) {
          if (msg.includes(req.name.toLowerCase()) || msg.includes(req.id.toLowerCase())) {
            set.add(req.id);
          }
        }
      }
    }
    return set;
  }, [lint, flowView]);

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

  // ---- Publish visualiser state to the shared context bus ----
  //
  // This is what lets the LLM see what the operator is looking at. The
  // ChatArtifactWorkspace.transformUserMessage hook reads this on every
  // user turn and includes the lint + capability summary in
  // extraSystemPrompt so there's no visible/invisible mismatch.
  useEffect(() => {
    if (!flowView) return;

    // Build issuesByStep from the existing lintByStep map. Convert the
    // per-step lint entries into the bus shape.
    const issuesByStep: Record<string, Array<{ rule: string; message: string }>> = {};
    lintByStep.forEach((entries, stepName) => {
      issuesByStep[stepName] = entries.map((e) => ({ rule: e.rule, message: e.message }));
    });

    // Flow-level lint issues (not tied to a specific step)
    const flowLevel: Array<{ rule: string; message: string }> = [];
    if (lint) {
      for (const r of lint.pass1.results) {
        if ((r.status === "error" || r.status === "warning") && !r.step) {
          flowLevel.push({ rule: r.rule, message: r.message });
        }
      }
      for (const r of lint.pass2.results) {
        if ((r.status === "error" || r.status === "warning") && !r.step) {
          flowLevel.push({ rule: r.rule, message: r.message });
        }
      }
    }

    flowdownContextBus.publish({
      flowName: flowView.name || frame.flowName,
      flowPath: frame.path,
      workspaceId: frame.workspaceId,
      parentFlows: stack.slice(0, -1).map((f) => f.flowName),
      selectedStep: frame.selectedStep,
      capabilities: capabilities
        ? {
            ready: capabilities.ready,
            missing: capabilities.missing,
            declared: capabilities.declared.map((d) => ({
              id: d.id,
              available: d.available,
              description: d.description,
            })),
            implicit: capabilities.implicit.map((d) => ({
              id: d.id,
              available: d.available,
              description: d.description,
            })),
          }
        : null,
      lint: lint
        ? {
            result: lint.result,
            errors: lint.errors,
            warnings: lint.warnings,
            issuesByStep,
            flowLevel,
          }
        : null,
    });
  }, [
    flowView,
    frame.flowName,
    frame.path,
    frame.workspaceId,
    frame.selectedStep,
    stack,
    capabilities,
    lint,
    lintByStep,
  ]);

  // Clear the bus when this pane unmounts
  useEffect(() => {
    return () => {
      flowdownContextBus.clear();
    };
  }, []);

  // ---- Sub-flow navigation ----
  //
  // Uses the engine's flow registry via the flowdown.resolveFlow gateway
  // method. The registry indexes every .flow.md under <workspace>/flows/ by
  // its "# Flow:" header, so RUN FLOW chips can reference flows by name
  // regardless of the sub-directory layout. This is the same registry the
  // execution engine uses at runtime, so the visualiser and the engine
  // always agree on what "flow X" resolves to.
  const handleRunFlow = useCallback(
    async (flowName: string) => {
      try {
        const res = await gateway.request("flowdown.resolveFlow", {
          workspaceId: frame.workspaceId,
          name: flowName,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          toast.error(
            payload?.message ?? `Could not find flow "${flowName}" in the workspace.`,
          );
          return;
        }
        const { path } = res.payload as { path: string };
        pushFlowdownSubflow(
          { workspaceId: frame.workspaceId, path },
          flowName,
        );
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : `Failed to resolve flow "${flowName}"`,
        );
      }
    },
    [gateway, frame.workspaceId, pushFlowdownSubflow],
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

  // ---- Save a step body edit ----
  //
  // Splices the new body into the raw file between the step's lineStart
  // and lineEnd (1-based, inclusive in the parser's shape), uploads via
  // workspace.files.upload, and relies on the usual orchestration-event
  // refresh loop to re-parse and re-render.
  //
  // We intentionally do NOT re-download the file at save time to
  // serialise against operator edits -- if the LLM edited the file
  // mid-edit the splice still writes the operator's intent (the splice
  // is line-anchored to the parsed shape we had). The subsequent refresh
  // will show the merged result and, if there's a conflict, the diff
  // flash will highlight it so the operator sees something changed.
  const handleSaveStepBody = useCallback(
    async (stepName: string, newBody: string) => {
      if (!parsedFlow) throw new Error("Flow not loaded yet");
      if (rawContent == null) throw new Error("File content not loaded yet");
      const step = parsedFlow.steps.find((s) => s.name === stepName);
      if (!step) throw new Error(`Step "${stepName}" not found in parsed flow`);

      // parser line numbers are 1-based. lineStart is the first body line
      // AFTER the ### header, lineEnd is the last body line (inclusive).
      const lines = rawContent.replace(/\r\n/g, "\n").split("\n");
      const bodyLinesBefore = lines.slice(0, step.lineStart - 1);
      const bodyLinesAfter = lines.slice(step.lineEnd);
      const newBodyLines = newBody.split("\n");
      const nextLines = [...bodyLinesBefore, ...newBodyLines, ...bodyLinesAfter];
      const nextContent = nextLines.join("\n");

      // Upload as base64 so binary characters (BOM, unicode) survive
      const contentBase64 = btoa(unescape(encodeURIComponent(nextContent)));
      await jobsApi.uploadNamedWorkspaceFile(
        frame.workspaceId,
        frame.path,
        contentBase64,
        true,
      );
      // The orchestration event stream will fire workspace.files.updated
      // shortly -- useFlowdownFile picks it up, re-parses, and the
      // detail panel re-renders with the new body via React's normal
      // prop-change path.
    },
    [parsedFlow, rawContent, jobsApi, frame.workspaceId, frame.path],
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

            {/* v1.3: READY / NOT READY badge from capability check */}
            {capabilities && (
              <div
                className="fd-ready"
                data-ready={capabilities.ready}
                title={
                  capabilities.ready
                    ? "All declared and implicit capabilities are available."
                    : `${capabilities.missing} capability${capabilities.missing === 1 ? "" : "ies"} missing`
                }
              >
                {capabilities.ready ? "✓ Ready" : `⚠ ${capabilities.missing} missing`}
              </div>
            )}

            {/* v1.3: Requires badges */}
            {flowView.requires.length > 0 && (
              <div className="fd-requires">
                <div className="fd-requires-label">Requires</div>
                <div className="fd-requires-list">
                  {flowView.requires.map((req) => {
                    const available = requireAvailability.get(req.id);
                    const unused = unusedRequires.has(req.id);
                    return (
                      <span
                        key={req.id}
                        className="fd-req"
                        data-kind={req.kind}
                        data-available={available === undefined ? "unknown" : String(available)}
                        data-unused={unused ? "true" : "false"}
                        title={[
                          req.description,
                          available === true ? "Available" : available === false ? "Not available" : "Availability unknown",
                          unused ? "Declared but never used (C1)" : null,
                        ]
                          .filter(Boolean)
                          .join("\n")}
                      >
                        <span className="fd-req-kind">{req.kind}:</span>
                        {req.name}
                        {available === true && <span className="fd-req-state">✓</span>}
                        {available === false && <span className="fd-req-state">✗</span>}
                      </span>
                    );
                  })}
                </div>
              </div>
            )}

            {/* v1.3: Assumptions panel */}
            {flowView.assumptions.length > 0 && (
              <div className="fd-assumptions">
                <div
                  className="fd-assumptions-header"
                  onClick={() => setAssumptionsOpen((o) => !o)}
                >
                  {assumptionsOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
                  Assumptions ({flowView.assumptions.length})
                </div>
                {assumptionsOpen && (
                  <div className="fd-assumptions-list">
                    {flowView.assumptions.map((a: FlowAssumption) => (
                      <div key={a.term} className="fd-assumption">
                        <span className="fd-assumption-term">{a.term}</span>
                        <span className="fd-assumption-meaning">→ {a.meaning}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* v1.3: Questions side panel (Q1 lint warnings) */}
          {q1Questions.length > 0 && questionsOpen && (
            <div className="fd-questions">
              <div className="fd-questions-head">
                Questions
                <span className="fd-questions-count">{q1Questions.length}</span>
                <button
                  type="button"
                  className="fd-questions-toggle"
                  onClick={() => setQuestionsOpen(false)}
                  aria-label="Close questions panel"
                  title="Close"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              <div className="fd-questions-list">
                {q1Questions.map((q, i) => (
                  <div key={`${q.step}-${i}`} className="fd-question">
                    <div
                      className="fd-question-step"
                      onClick={() => {
                        handleSelectStep(q.step);
                        canvasRef.current?.panToStep(q.step);
                      }}
                      title="Go to step"
                    >
                      {q.step}
                    </div>
                    <div className="fd-question-text">{q.message}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {q1Questions.length > 0 && !questionsOpen && (
            <button
              type="button"
              className="fd-questions fd-questions-pill"
              onClick={() => setQuestionsOpen(true)}
              style={{
                width: "auto",
                padding: 0,
                cursor: "pointer",
              }}
              title="Show questions"
            >
              <div className="fd-questions-head" style={{ borderBottom: "none" }}>
                Questions <span className="fd-questions-count">{q1Questions.length}</span>
              </div>
            </button>
          )}

          <FlowCanvas
            ref={canvasRef}
            view={flowView}
            selectedStep={frame.selectedStep}
            onSelectStep={handleSelectStep}
            onRunFlow={handleRunFlow}
            onZoomChange={setZoom}
            recentlyChanged={recentlyChanged}
            warningSteps={lintByStep}
          />

          {selectedStepView && (
            <FlowDetailPanel
              step={selectedStepView}
              stepNames={stepNames}
              onClose={handleDetailClose}
              onGotoClick={handleDetailGoto}
              onRunFlowClick={handleRunFlow}
              onSaveStepBody={handleSaveStepBody}
            />
          )}
        </>
      )}
    </div>
  );
}
