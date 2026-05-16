// Flow run detail (/manage/flows/:runId).
//
// Shows the run's visualiser (reusing FlowCanvas + FlowCard) with a live
// state overlay, plus a right rail with run metadata, a collapsible
// scratchpad / inputs, and the event timeline. Refetches on any
// flow.run.updated / flow.run.cancelled event so live runs animate.

import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ChevronDown, ChevronRight, Pencil, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import PageShell from "@/components/PageShell";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { GatewayContext } from "@/gateway/store";
import { getOrchestrationEventStream } from "@/gateway/orchestrationEvents";
import { useFlowdownFile } from "@/components/flowdown/useFlowdownFile";
import { FlowCanvas, type FlowCanvasHandle } from "@/components/flowdown/FlowCanvas";
import { cancelFlowRun, type FlowRun, type FlowRunStatus } from "@/hooks/useFlowRuns";
import { useSession } from "@/contexts/SessionContext";
import type { FlowEvent, FlowStepState } from "@flowdown/types.js";

const STATUS_CLASS: Record<FlowRunStatus, string> = {
  running:        "bg-sky-500/15 text-sky-600 border-sky-500/30",
  suspended:      "bg-amber-500/15 text-amber-700 border-amber-500/30",
  awaiting_child: "bg-violet-500/15 text-violet-600 border-violet-500/30",
  completed:      "bg-emerald-500/12 text-emerald-700 border-emerald-500/30",
  failed:         "bg-rose-500/12 text-rose-600 border-rose-500/30",
  stopped:        "bg-slate-500/15 text-slate-700 border-slate-500/30",
  cancelled:      "bg-slate-500/12 text-slate-500 border-slate-500/30",
};

const ACTIVE_STATUSES: FlowRunStatus[] = ["running", "suspended", "awaiting_child"];

function formatFlowLocation(flowPath: string, flowName: string): string {
  const m = flowPath.match(/\/workspaces\/([^/]+)\/flows\/([^/]+)\/FLOW\.md$/i);
  if (m) {
    const [, workspace, dir] = m;
    return dir.toLowerCase() === flowName.toLowerCase() ? workspace : `${workspace} / ${dir}`;
  }
  return flowPath
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^~\/\.openclaw\/workspaces\//, "./")
    .replace(/\/flows\//, "/")
    .replace(/\/FLOW\.md$/i, "");
}

/**
 * `run.flowPath` is absolute on-disk (`.../workspaces/<ws>/flows/<dir>/FLOW.md`).
 * `useFlowdownFile` takes a workspace-relative path and prepends the
 * workspace root itself. Strip everything up to and including the workspace
 * segment so what's passed in is just `flows/<dir>/FLOW.md`.
 */
function toWorkspaceRelative(flowPath: string): string {
  const m = flowPath.match(/\/workspaces\/[^/]+\/(.+)$/i);
  return m ? m[1] : flowPath;
}

function formatTime(msOrIso: number | string): string {
  const d = typeof msOrIso === "number" ? new Date(msOrIso) : new Date(msOrIso);
  return d.toLocaleString();
}

function formatDuration(startIso: string, endIso: string | null): string {
  const start = new Date(startIso).getTime();
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  const ms = Math.max(0, end - start);
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem === 0 ? `${m}m` : `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM === 0 ? `${h}h` : `${h}h ${remM}m`;
}

const STEP_STATUS_DOT: Record<string, string> = {
  pending:   "bg-slate-300",
  running:   "bg-sky-500 animate-pulse",
  completed: "bg-emerald-500",
  failed:    "bg-rose-500",
  skipped:   "bg-slate-400",
  waiting:   "bg-amber-500 animate-pulse",
};

// Per-log-level colour for runtime_log events. The kind-level colour
// (EVENT_KIND_COLOUR.runtime_log = muted-foreground) is too quiet for
// warns / errors; this overrides per-level when summarising.
const LEVEL_COLOUR: Record<"debug" | "info" | "warn" | "error", string> = {
  debug: "text-muted-foreground",
  info:  "text-sky-700",
  warn:  "text-amber-700",
  error: "text-rose-600",
};

const EVENT_KIND_COLOUR: Record<string, string> = {
  step_dispatched:   "text-sky-600",
  step_completed:    "text-emerald-600",
  step_failed:       "text-rose-600",
  step_retried:      "text-amber-700",
  run_started:       "text-sky-600",
  run_completed:     "text-emerald-600",
  run_failed:        "text-rose-600",
  run_cancelled:     "text-slate-500",
  run_stopped:       "text-slate-600",
  wait_started:      "text-amber-700",
  wait_woken:        "text-emerald-600",
  wait_timed_out:    "text-rose-600",
  operator_prompted: "text-violet-600",
  operator_answered: "text-violet-600",
  goto_followed:     "text-indigo-600",
  branch_taken:      "text-amber-700",
  runtime_log:        "text-muted-foreground",
  runtime_status_updated: "text-sky-600",
  runtime_progress_updated: "text-sky-600",
  result_saved:       "text-emerald-600",
  agent_call_started: "text-violet-600",
  agent_call_completed: "text-emerald-600",
  agent_call_failed:  "text-rose-600",
  artifact_started:   "text-sky-600",
  artifact_completed: "text-emerald-600",
  artifact_failed:    "text-rose-600",
  healing_requested:  "text-amber-700",
  healing_request_failed: "text-rose-600",
};

export default function FlowRunDetail() {
  const { runId } = useParams<{ runId: string }>();
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { resetChat } = useSession();

  const [run, setRun] = useState<FlowRun | null>(null);
  const [events, setEvents] = useState<FlowEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [inputsOpen, setInputsOpen] = useState(false);
  const [scratchOpen, setScratchOpen] = useState(false);
  const [resultOpen, setResultOpen] = useState(false);
  const [selectedStepName, setSelectedStepName] = useState<string | null>(null);
  // Event-list filter + paging. Per-level toggles for runtime_log events
  // (lifecycle events like artifact_started / *_failed always show);
  // page size knob to keep dense runs scrollable.
  const [logLevels, setLogLevels] = useState<Set<"debug" | "info" | "warn" | "error">>(
    () => new Set(["debug", "info", "warn", "error"]),
  );
  const [pageSize, setPageSize] = useState<number>(100);
  const [eventCursor, setEventCursor] = useState<number>(0);
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);
  const canvasRef = useRef<FlowCanvasHandle | null>(null);

  const fetchId = useRef(0);
  const load = useMemo(
    () => async () => {
      if (!runId || gw.status !== "connected") return;
      const id = ++fetchId.current;
      setLoading(true);
      setError(null);
      try {
        const [runRes, evRes] = await Promise.all([
          gw.request("flow.runs.get", { runId }),
          gw.request("flow.runs.events", { runId, limit: 500 }),
        ]);
        if (fetchId.current !== id) return;
        if (runRes.ok && runRes.payload) {
          const p = runRes.payload as { run?: FlowRun };
          setRun(p.run ?? null);
        } else {
          setError("Run not found");
        }
        if (evRes.ok && evRes.payload) {
          const p = evRes.payload as { events?: FlowEvent[] };
          setEvents(p.events ?? []);
        }
      } catch (e) {
        if (fetchId.current === id) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (fetchId.current === id) setLoading(false);
      }
    },
    [gw, runId],
  );

  useEffect(() => { void load(); }, [load]);

  // Live refresh: only refetch when an event for THIS run lands.
  useEffect(() => {
    if (!runId || gw.status !== "connected") return;
    const stream = getOrchestrationEventStream(gw);
    const unsub = stream.subscribe((ev) => {
      if ((ev.type === "flow.run.updated" || ev.type === "flow.run.cancelled")
          && ev.runId === runId) {
        void load();
      }
    });
    return unsub;
  }, [gw, runId, load]);

  // Load the source flow file so we can render the visualiser with state.
  const flowFile = useFlowdownFile(
    run?.workspaceId ?? "",
    run?.flowPath ? toWorkspaceRelative(run.flowPath) : "",
  );

  usePageSubtitle(run?.flowName ?? "Flow run");

  const onCancel = async () => {
    if (!run) return;
    setBusy(true);
    const res = await cancelFlowRun(gw, run.id, "Cancelled from detail page");
    setBusy(false);
    if (res.ok) {
      toast.success("Run cancelled");
      setCancelOpen(false);
      void load();
    } else {
      toast.error(res.error ?? "Failed to cancel run");
    }
  };

  const openFlowEditor = () => {
    if (!run) return;
    const sessionKey = `agent:main:aa:${crypto.randomUUID()}`;
    resetChat();
    const relPath = toWorkspaceRelative(run.flowPath);
    const params = new URLSearchParams({
      flowEdit: relPath,
      wsId: run.workspaceId,
      flowName: run.flowName,
    });
    navigate(`/chat/${sessionKey.replaceAll(":", "/")}?${params}`);
  };

  // Build a set of card ids corresponding to the active / recently-active
  // step so FlowCanvas can flash them. Cards whose stepName matches the
  // current step get flashed.
  const recentlyChanged = useMemo(() => {
    const changed = new Set<string>();
    const added = new Set<string>();
    const removed = new Set<string>();
    if (!run || !flowFile.flowGraph) return { added, changed, removed };
    const active = run.currentStep?.toLowerCase();
    if (!active) return { added, changed, removed };
    for (const card of flowFile.flowGraph.cards) {
      if (card.stepName.toLowerCase() === active) changed.add(card.id);
    }
    return { added, changed, removed };
  }, [run, flowFile.flowGraph]);

  // Apply the level filter to runtime_log events; lifecycle events
  // (artifact_*, run_*, step_*, healing_*, etc.) always pass through —
  // they're control plane, not log content, so filtering them out
  // would hide why a run failed.
  const filteredEvents = useMemo(() => {
    return events.filter((ev) => {
      if (ev.kind !== "runtime_log") return true;
      const level = isRecord(ev.payload) && typeof ev.payload.level === "string"
        ? ev.payload.level as "debug" | "info" | "warn" | "error"
        : "info";
      return logLevels.has(level);
    });
  }, [events, logLevels]);

  // Per-level counts (for the filter pills) computed over the full set
  // so the counts don't shrink when the filter narrows.
  const levelCounts = useMemo(() => {
    const counts = { debug: 0, info: 0, warn: 0, error: 0, other: 0 };
    for (const ev of events) {
      if (ev.kind !== "runtime_log") { counts.other++; continue; }
      const level = isRecord(ev.payload) && typeof ev.payload.level === "string"
        ? ev.payload.level
        : "info";
      if (level in counts) counts[level as keyof typeof counts]++;
    }
    return counts;
  }, [events]);

  // Reset the cursor when filters or page size change so we don't end
  // up scrolled past the end of the now-shorter list.
  useEffect(() => { setEventCursor(0); }, [logLevels, pageSize]);

  const pagedEvents = useMemo(
    () => pageSize >= filteredEvents.length
      ? filteredEvents
      : filteredEvents.slice(eventCursor, eventCursor + pageSize),
    [filteredEvents, eventCursor, pageSize],
  );

  // Auto-fit the chart to the canvas the first time the graph loads.
  // The visualiser's natural layout places cards assuming the floating
  // overlay panel from the preview pane; here the right rail is a
  // sibling grid column, so the cards' world-coords end up under the
  // rail (or off to the side) without an explicit fit. Done once per
  // run so subsequent zooming/panning is the operator's call.
  const fittedRunIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!flowFile.flowGraph || !canvasRef.current || !runId) return;
    if (fittedRunIdRef.current === runId) return;
    fittedRunIdRef.current = runId;
    requestAnimationFrame(() => canvasRef.current?.zoomToFit());
  }, [flowFile.flowGraph, runId]);

  // Map stepName -> first matching card id, for event -> card navigation.
  const stepToCardId = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of flowFile.flowGraph?.cards ?? []) {
      const key = c.stepName.toLowerCase();
      if (!m.has(key)) m.set(key, c.id);
    }
    return m;
  }, [flowFile.flowGraph]);

  const selectedCardId = selectedStepName ? (stepToCardId.get(selectedStepName.toLowerCase()) ?? null) : null;

  const focusStep = (stepName: string | null | undefined) => {
    if (!stepName) return;
    const cardId = stepToCardId.get(stepName.toLowerCase());
    if (!cardId) return;
    setSelectedStepName(stepName);
    canvasRef.current?.panToCard(cardId);
  };

  if (!runId) {
    return (
      <PageShell><div className="py-16 text-center text-muted-foreground">Missing run id.</div></PageShell>
    );
  }

  return (
    <PageShell
      padding="p-0"
      stickyHeader={
        <div className="py-3 pr-4 pl-2 flex items-center gap-2 flex-wrap">
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => navigate("/manage/flows/runs")}
            aria-label="Back to runs"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="mr-auto">
            <div className="text-base font-semibold leading-tight">{run?.flowName ?? runId}</div>
            <div className="text-xs text-muted-foreground truncate max-w-[60vw]">
              {run ? formatFlowLocation(run.flowPath, run.flowName) : "\u00A0"}
            </div>
          </div>
          {run && (
            <Badge variant="outline" className={`${STATUS_CLASS[run.status]} text-xs px-2 py-0.5`}>
              {run.status.replace(/_/g, " ")}
            </Badge>
          )}
          {run && (
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              onClick={openFlowEditor}
            >
              <Pencil className="h-3.5 w-3.5 mr-1" />
              Edit
            </Button>
          )}
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Refresh"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
          {run && ACTIVE_STATUSES.includes(run.status) && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-rose-600 border-rose-500/40"
              onClick={() => setCancelOpen(true)}
            >
              <X className="h-4 w-4 mr-1" />
              Cancel
            </Button>
          )}
        </div>
      }
    >
      {error && (
        <div className="m-4 rounded-md border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {run && (
        <div className="grid grid-cols-[1fr_360px] gap-0 items-start">
          {/* Left: visualiser -- sticky so it stays pinned while the right
              rail scrolls with the outer page. */}
          <div className="relative border-r overflow-hidden bg-muted/10 sticky top-[72px] h-[calc(100vh-72px)]">
            {flowFile.loading && !flowFile.flowGraph && (
              <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
                Loading flow…
              </div>
            )}
            {flowFile.error && (
              <div className="absolute inset-0 flex items-center justify-center text-sm text-rose-700">
                {flowFile.error}
              </div>
            )}
            {flowFile.flowGraph && (
              <FlowCanvas
                ref={canvasRef}
                graph={flowFile.flowGraph}
                selectedCardId={selectedCardId}
                onSelectCard={(cardId) => {
                  if (!cardId) { setSelectedStepName(null); return; }
                  const card = flowFile.flowGraph?.cards.find((c) => c.id === cardId);
                  setSelectedStepName(card?.stepName ?? null);
                }}
                onRunFlow={() => {}}
                onNavigateStep={() => {}}
                recentlyChanged={recentlyChanged}
                /* Run-detail page lays the canvas in its own grid
                   column; the right rail is a sibling, not an overlay,
                   so panToCard should treat the wrap's full width as
                   visible. */
                rightOverlayWidth={0}
              />
            )}
          </div>

          {/* Right rail: metadata + events (flows with outer page scroll). */}
          <div>
            <Section title="Run">
              <Row label="Started" value={formatTime(run.startedAt)} />
              <Row label="Duration" value={formatDuration(run.startedAt, run.completedAt)} />
              {run.completedAt && <Row label="Ended" value={formatTime(run.completedAt)} />}
              <Row label="Current step" value={run.currentStep ?? "—"} />
              <Row label="Workspace" value={run.workspaceId} mono />
              <Row label="Triggered by" value={`${run.triggeredBy.kind}: ${run.triggeredBy.ref}`} />
              <Row label="Mode" value={run.mode} />
              {run.terminalReason && <Row label="Reason" value={run.terminalReason} />}
              <Row label="Events" value={String(run.eventCount)} />
              {run.errorCount > 0 && <Row label="Errors" value={String(run.errorCount)} />}
              {run.retryCount > 0 && <Row label="Retries" value={String(run.retryCount)} />}
            </Section>

            <Section title="Build">
              <Row label="Build" value={run.buildId ?? "not recorded"} mono={!!run.buildId} />
              <Row label="Source" value={run.sourceHash ? run.sourceHash.slice(0, 16) : "not recorded"} mono={!!run.sourceHash} />
              <Row label="Artifact" value={formatArtifact(run.artifactSnapshot)} mono />
              <Row label="Agent" value={run.agentId} />
            </Section>

            {Object.keys(run.steps).length > 0 && (
              <Section title="Steps">
                <div className="space-y-1.5">
                  {Object.entries(run.steps).map(([name, step]) => (
                    <StepRow
                      key={name}
                      name={name}
                      step={step}
                      isCurrent={run.currentStep === name}
                      hasCard={stepToCardId.has(name.toLowerCase())}
                      isSelected={selectedStepName?.toLowerCase() === name.toLowerCase()}
                      onClick={() => focusStep(name)}
                    />
                  ))}
                </div>
              </Section>
            )}

            {run.output !== undefined && (
              <Section title="Result">
                <Collapsible
                  open={resultOpen}
                  onToggle={() => setResultOpen((v) => !v)}
                  label="latest saved result"
                  body={
                    <pre className="text-xs font-mono whitespace-pre-wrap break-words">
                      {JSON.stringify(run.output, null, 2)}
                    </pre>
                  }
                />
              </Section>
            )}

            <Section title="Inputs">
              <Collapsible
                open={inputsOpen}
                onToggle={() => setInputsOpen((v) => !v)}
                label={`${Object.keys(run.inputs).length} key${Object.keys(run.inputs).length === 1 ? "" : "s"}`}
                body={
                  Object.keys(run.inputs).length === 0
                    ? <div className="text-xs text-muted-foreground">No inputs.</div>
                    : <pre className="text-xs font-mono whitespace-pre-wrap break-words">{JSON.stringify(run.inputs, null, 2)}</pre>
                }
              />
            </Section>

            {run.currentStep && run.steps[run.currentStep]?.scratchpad !== undefined && (
              <Section title="Scratchpad">
                <Collapsible
                  open={scratchOpen}
                  onToggle={() => setScratchOpen((v) => !v)}
                  label={`current step (${run.currentStep})`}
                  body={
                    <pre className="text-xs font-mono whitespace-pre-wrap break-words">
                      {JSON.stringify(run.steps[run.currentStep].scratchpad, null, 2)}
                    </pre>
                  }
                />
              </Section>
            )}

            <Section title={`Events (${filteredEvents.length}${filteredEvents.length !== events.length ? ` of ${events.length}` : ""})`}>
              {/* Level filter pills + paging controls */}
              <div className="flex flex-wrap items-center gap-1 mb-2">
                {(["debug", "info", "warn", "error"] as const).map((level) => {
                  const on = logLevels.has(level);
                  const count = levelCounts[level];
                  return (
                    <button
                      key={level}
                      type="button"
                      onClick={() => setLogLevels((prev) => {
                        const next = new Set(prev);
                        if (next.has(level)) next.delete(level); else next.add(level);
                        return next;
                      })}
                      className={`text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border ${
                        on
                          ? `${LEVEL_COLOUR[level]} border-current/30 bg-current/5`
                          : "text-muted-foreground border-muted-foreground/20"
                      }`}
                      title={`${on ? "Hide" : "Show"} ${level} log events (${count})`}
                    >
                      {level} {count > 0 && <span className="opacity-60">({count})</span>}
                    </button>
                  );
                })}
                <span className="text-[10px] text-muted-foreground/60">|</span>
                <button
                  type="button"
                  onClick={() => setLogLevels(new Set(["debug", "info", "warn", "error"]))}
                  className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border border-muted-foreground/20 text-muted-foreground hover:bg-muted/60"
                  title="Show all log levels"
                >
                  all
                </button>
                <span className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground">
                  <span>page size</span>
                  <select
                    value={pageSize}
                    onChange={(e) => setPageSize(Number(e.target.value))}
                    className="text-[10px] bg-transparent border border-muted-foreground/20 rounded px-1 py-0.5"
                  >
                    <option value={50}>50</option>
                    <option value={100}>100</option>
                    <option value={250}>250</option>
                    <option value={9999}>all</option>
                  </select>
                </span>
              </div>

              {/* Cursor controls when paging is active */}
              {pageSize < filteredEvents.length && (
                <div className="flex items-center justify-between text-[10px] text-muted-foreground mb-2">
                  <button
                    type="button"
                    disabled={eventCursor === 0}
                    onClick={() => setEventCursor((c) => Math.max(0, c - pageSize))}
                    className="px-2 py-0.5 rounded border border-muted-foreground/20 hover:bg-muted/60 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    ← older page
                  </button>
                  <span className="tabular-nums">
                    {eventCursor + 1}–{Math.min(eventCursor + pageSize, filteredEvents.length)} of {filteredEvents.length}
                  </span>
                  <button
                    type="button"
                    disabled={eventCursor + pageSize >= filteredEvents.length}
                    onClick={() => setEventCursor((c) => Math.min(filteredEvents.length - pageSize, c + pageSize))}
                    className="px-2 py-0.5 rounded border border-muted-foreground/20 hover:bg-muted/60 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    newer page →
                  </button>
                </div>
              )}

              <div className="space-y-0.5">
                {filteredEvents.length === 0 && (
                  <div className="text-xs text-muted-foreground">
                    {events.length === 0 ? "No events yet." : "No events match the current filter."}
                  </div>
                )}
                {pagedEvents.map((ev) => {
                  const clickable = !!ev.step && stepToCardId.has(ev.step.toLowerCase());
                  const isSelected = !!ev.step && selectedStepName?.toLowerCase() === ev.step.toLowerCase();
                  const isExpanded = expandedEventId === ev.id;
                  const summary = summariseEventPayload(ev);
                  // For runtime_log events, prefer the per-level colour over
                  // the generic muted-foreground used for the kind.
                  const logLevel = ev.kind === "runtime_log" && isRecord(ev.payload) && typeof ev.payload.level === "string"
                    ? ev.payload.level as keyof typeof LEVEL_COLOUR
                    : null;
                  const kindColour = logLevel
                    ? LEVEL_COLOUR[logLevel] ?? EVENT_KIND_COLOUR[ev.kind]
                    : EVENT_KIND_COLOUR[ev.kind] ?? "text-foreground";
                  const hasPayload = isRecord(ev.payload) && Object.keys(ev.payload).length > 0;
                  return (
                    <div key={ev.id}>
                      <button
                        type="button"
                        onClick={() => {
                          if (clickable) focusStep(ev.step);
                          if (hasPayload) setExpandedEventId(isExpanded ? null : ev.id);
                        }}
                        className={`w-full text-left text-xs flex items-baseline gap-2 px-1 py-0.5 rounded ${
                          (clickable || hasPayload) ? "hover:bg-muted/60 cursor-pointer" : "cursor-default"
                        } ${isSelected ? "bg-muted/70" : ""}`}
                        title={
                          [
                            clickable ? `Focus step "${ev.step}"` : null,
                            hasPayload ? `${isExpanded ? "Collapse" : "Expand"} payload` : null,
                          ].filter(Boolean).join(" · ") || undefined
                        }
                      >
                        <span className="text-muted-foreground tabular-nums w-[56px] shrink-0">
                          {new Date(ev.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                        </span>
                        {hasPayload && (
                          <span className="text-muted-foreground/60 w-2 shrink-0">
                            {isExpanded ? "▾" : "▸"}
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className={`font-medium ${kindColour}`}>
                            {logLevel ? logLevel.toUpperCase() : ev.kind.replace(/_/g, " ")}
                          </span>
                          {ev.step && (
                            <span className={`ml-2 ${clickable ? "text-foreground underline decoration-dotted underline-offset-2" : "text-muted-foreground"}`}>
                              {ev.step}
                            </span>
                          )}
                          {summary && (
                            <span className="ml-2 text-muted-foreground">
                              {summary}
                            </span>
                          )}
                        </span>
                      </button>
                      {isExpanded && hasPayload && (
                        <pre className="text-[10px] font-mono whitespace-pre-wrap break-words bg-muted/40 rounded px-2 py-1 mt-0.5 ml-[64px]">
                          {JSON.stringify(ev.payload, null, 2)}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            </Section>
          </div>
        </div>
      )}

      <AlertDialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel this flow run?</AlertDialogTitle>
            <AlertDialogDescription>
              Cancellation cascades to any child runs.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep running</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void onCancel()}
              disabled={busy}
              className="bg-rose-600 hover:bg-rose-700"
            >
              Cancel run
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}

// ---------- small helpers ----------

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-b px-4 py-3">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground mb-2">
        {title}
      </div>
      {children}
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex gap-3 text-sm py-0.5">
      <div className="w-24 shrink-0 text-muted-foreground text-xs pt-0.5">{label}</div>
      <div className={`flex-1 ${mono ? "font-mono text-xs break-all" : ""}`}>{value}</div>
    </div>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatArtifact(value: unknown): string {
  if (!isRecord(value)) return "not recorded";
  const command = typeof value.command === "string" ? value.command : "";
  const args = Array.isArray(value.args) ? value.args.filter((item): item is string => typeof item === "string") : [];
  const cwd = typeof value.cwd === "string" ? value.cwd : "";
  const entry = [command, ...args].filter(Boolean).join(" ") || "not recorded";
  return cwd ? `${entry} · ${cwd.replace(/^\/home\/[^/]+/, "~")}` : entry;
}

function summariseEventPayload(event: FlowEvent): string {
  if (!isRecord(event.payload)) return "";
  const p = event.payload;
  if (event.kind === "runtime_log") {
    const level = typeof p.level === "string" ? p.level : "info";
    const message = typeof p.message === "string" ? p.message : "";
    return message ? `${level}: ${message}` : level;
  }
  if (event.kind === "runtime_status_updated") {
    return typeof p.statusText === "string" ? p.statusText : "";
  }
  if (event.kind === "runtime_progress_updated") {
    const completed = typeof p.completed === "number" ? p.completed : null;
    const total = typeof p.total === "number" ? p.total : null;
    const label = typeof p.label === "string" ? p.label : "";
    if (completed == null) return "";
    return total == null ? `${completed} ${label}`.trim() : `${completed}/${total} ${label}`.trim();
  }
  if (event.kind === "agent_call_started" || event.kind === "agent_call_completed" || event.kind === "agent_call_failed") {
    const agentId = typeof p.agentId === "string" ? p.agentId : "agent";
    const status = typeof p.status === "string" ? p.status : "";
    const error = typeof p.error === "string" ? p.error : "";
    return [agentId, status, error].filter(Boolean).join(" · ");
  }
  if (event.kind === "result_saved") {
    return "final result saved";
  }
  if (event.kind === "healing_requested" || event.kind === "healing_request_failed") {
    const reason = typeof p.reason === "string" ? p.reason : "";
    const error = typeof p.error === "string" ? p.error : "";
    return [reason, error].filter(Boolean).join(" · ");
  }
  if (event.kind.startsWith("artifact_")) {
    const code = typeof p.code === "number" ? `exit ${p.code}` : "";
    const command = typeof p.command === "string" ? p.command : "";
    return [command, code].filter(Boolean).join(" · ");
  }
  return "";
}

function StepRow({
  name,
  step,
  isCurrent,
  hasCard,
  isSelected,
  onClick,
}: {
  name: string;
  step: FlowStepState;
  isCurrent: boolean;
  hasCard: boolean;
  isSelected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={!hasCard}
      onClick={onClick}
      className={`w-full text-left flex items-center gap-2 text-xs px-1 py-0.5 rounded ${
        isCurrent ? "font-semibold" : ""
      } ${hasCard ? "hover:bg-muted/60 cursor-pointer" : "cursor-default"} ${
        isSelected ? "bg-muted/70" : ""
      }`}
      title={hasCard ? `Focus step "${name}"` : undefined}
    >
      <span className={`inline-block w-2 h-2 rounded-full ${STEP_STATUS_DOT[step.status] ?? "bg-slate-300"}`} />
      <span className="truncate flex-1">{name}</span>
      <span className="text-muted-foreground">{step.status}</span>
      {step.attempts > 1 && (
        <span className="text-amber-700">×{step.attempts}</span>
      )}
    </button>
  );
}

function Collapsible({
  open,
  onToggle,
  label,
  body,
}: {
  open: boolean;
  onToggle: () => void;
  label: string;
  body: React.ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        {label}
      </button>
      {open && <div className="mt-2 rounded bg-muted/40 p-2 max-h-[320px] overflow-auto">{body}</div>}
    </div>
  );
}
