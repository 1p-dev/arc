// One flow run: /manage/flows/:runId.
//
// The sticky row has the way back to the flow's own page, the run's name and
// state, Edit and Cancel. Below it a summary says what happened (state,
// started, duration, what started it, the step in hand, a question it waits
// on, why it failed), then the visualiser of the flow with the active step
// highlighted beside a rail of cards: the run's facts, its build, its steps,
// result, inputs, scratchpad and events. On a phone the visualiser sits above
// the rail. It refetches when an event for this run lands.

import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ChevronDown, ChevronRight, CircleAlert, Loader2, Pencil, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { GatewayContext } from "@/gateway/store";
import { getOrchestrationEventStream } from "@/gateway/orchestrationEvents";
import { useFlowdownFile } from "@/components/flowdown/useFlowdownFile";
import { FlowCanvas, type FlowCanvasHandle } from "@/components/flowdown/FlowCanvas";
import { MissingFileOr } from "@/components/MissingFileNotice";
import { RunBar, RunBusyDot } from "@/components/dashboard/RunTable";
import { cancelFlowRun, type FlowRun } from "@/hooks/useFlowRuns";
import { formatRuntime } from "@/lib/automations";
import { cn } from "@/lib/utils";
import type { FlowEvent, FlowStepState } from "@flowdown/types.js";
import {
  isLiveRun,
  runStartedBy,
  toWorkspaceRelative,
  waitingAsksByRun,
  type FlowPendingAsk,
} from "@/pages/flows/flow-model";
import { flowPageHref } from "@/pages/flows/flow-links";
import { viewFlowRun } from "@/pages/flows/flow-run-view";
import { useRowClock } from "@/pages/flows/useRowClock";
import { useFlowEditorOpener } from "@/pages/flows/useFlowRunStarter";
import { useWorkspaceRoot } from "@/pages/flows/workspace-root-cache";
import { CancelRunDialog } from "@/pages/flows/flow-ui";
import { STATUS_TEXT, TONE_FILL, fullTime, relativeTime } from "@/pages/flows/flow-format";

type Tone = keyof typeof TONE_FILL;

function runState(run: FlowRun, waiting: boolean): { word: string; tone: Tone } {
  if (waiting) return { word: "Waiting for a reply", tone: "warning" };
  switch (run.status) {
    case "running": return { word: "Running", tone: "running" };
    case "suspended": return { word: "Suspended", tone: "warning" };
    case "awaiting_child": return { word: "Waiting on a sub-flow", tone: "running" };
    case "completed": return { word: "Done", tone: "done" };
    case "stopped": return { word: "Stopped by the flow", tone: "done" };
    case "failed": return { word: "Failed", tone: "danger" };
    case "cancelled": return { word: "Cancelled", tone: "muted" };
  }
}

/** Step dots by state. Still, never pulsing: a page waiting on a person stays at rest. */
const STEP_DOT: Record<string, string> = {
  pending: "bg-muted-foreground/40",
  running: "bg-[hsl(var(--status-running))]",
  completed: "bg-[hsl(var(--status-done))]",
  failed: "bg-[hsl(var(--tone-danger))]",
  skipped: "bg-muted-foreground/60",
  waiting: "bg-[hsl(var(--status-warn))]",
};

const EVENT_KIND_COLOUR: Record<string, string> = {
  step_dispatched: "text-[hsl(var(--tone-info-fg))]",
  step_completed: "text-[hsl(var(--tone-success-fg))]",
  step_failed: "text-[hsl(var(--tone-danger-fg))]",
  step_retried: "text-[hsl(var(--tone-warning-fg))]",
  run_started: "text-[hsl(var(--tone-info-fg))]",
  run_completed: "text-[hsl(var(--tone-success-fg))]",
  run_failed: "text-[hsl(var(--tone-danger-fg))]",
  run_cancelled: "text-muted-foreground",
  run_stopped: "text-muted-foreground",
  wait_started: "text-[hsl(var(--tone-warning-fg))]",
  wait_woken: "text-[hsl(var(--tone-success-fg))]",
  wait_timed_out: "text-[hsl(var(--tone-danger-fg))]",
  operator_prompted: "text-foreground",
  operator_answered: "text-foreground",
  goto_followed: "text-muted-foreground",
  branch_taken: "text-[hsl(var(--tone-warning-fg))]",
  runtime_log: "text-muted-foreground",
  runtime_status_updated: "text-[hsl(var(--tone-info-fg))]",
  runtime_progress_updated: "text-[hsl(var(--tone-info-fg))]",
  result_saved: "text-[hsl(var(--tone-success-fg))]",
  agent_call_started: "text-foreground",
  agent_call_completed: "text-[hsl(var(--tone-success-fg))]",
  agent_call_failed: "text-[hsl(var(--tone-danger-fg))]",
  artifact_started: "text-[hsl(var(--tone-info-fg))]",
  artifact_completed: "text-[hsl(var(--tone-success-fg))]",
  artifact_failed: "text-[hsl(var(--tone-danger-fg))]",
  healing_requested: "text-[hsl(var(--tone-warning-fg))]",
  healing_request_failed: "text-[hsl(var(--tone-danger-fg))]",
  healing_completed: "text-[hsl(var(--tone-success-fg))]",
  healing_failed: "text-[hsl(var(--tone-danger-fg))]",
  healing_timed_out: "text-[hsl(var(--tone-warning-fg))]",
};

export default function FlowRunDetail() {
  const { runId } = useParams<{ runId: string }>();
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const openEditor = useFlowEditorOpener();

  const [run, setRun] = useState<FlowRun | null>(null);
  const [events, setEvents] = useState<FlowEvent[]>([]);
  const [asks, setAsks] = useState<FlowPendingAsk[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectedStepName, setSelectedStepName] = useState<string | null>(null);
  const canvasRef = useRef<FlowCanvasHandle | null>(null);

  const fetchId = useRef(0);
  const load = useMemo(
    () => async () => {
      if (!runId || gw.status !== "connected") return;
      const id = ++fetchId.current;
      setLoading(true);
      setError(null);
      try {
        const [runRes, evRes, askRes] = await Promise.all([
          gw.request("flow.runs.get", { runId }),
          gw.request("flow.runs.events", { runId, limit: 500 }),
          gw.request("flow.runtime.asks.list", { ownerRunId: runId, limit: 20 }).catch(() => null),
        ]);
        if (fetchId.current !== id) return;
        if (runRes.ok && runRes.payload) {
          setRun((runRes.payload as { run?: FlowRun }).run ?? null);
        } else {
          setError("Run not found");
        }
        if (evRes.ok && evRes.payload) {
          setEvents((evRes.payload as { events?: FlowEvent[] }).events ?? []);
        }
        setAsks(askRes?.ok ? ((askRes.payload as { asks?: FlowPendingAsk[] } | undefined)?.asks ?? []) : []);
      } catch (e) {
        if (fetchId.current === id) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (fetchId.current === id) setLoading(false);
      }
    },
    [gw, runId],
  );

  useEffect(() => { void load(); }, [load]);

  // Refetch only when an event for THIS run lands.
  useEffect(() => {
    if (!runId || gw.status !== "connected") return;
    return getOrchestrationEventStream(gw).subscribe((ev) => {
      if ((ev.type === "flow.run.updated" || ev.type === "flow.run.cancelled") && ev.runId === runId) {
        void load();
      }
    });
  }, [gw, runId, load]);

  const wsRoot = useWorkspaceRoot(gw, run?.workspaceId);
  const flowRelPath = run?.flowPath && wsRoot.ready
    ? toWorkspaceRelative(run.flowPath, wsRoot.localPath)
    : "";
  const flowFile = useFlowdownFile(flowRelPath ? (run?.workspaceId ?? "") : "", flowRelPath);

  usePageSubtitle(run?.flowName ?? "Flow run");

  const waitingAsks = useMemo(() => waitingAsksByRun(asks), [asks]);
  const live = run ? isLiveRun(run) : false;
  const now = useRowClock(live);
  const ask = run ? waitingAsks.get(run.id) : undefined;
  const waiting = Boolean(run && live && (ask || run.waitState?.kind === "operator"));
  const view = run ? viewFlowRun(run, waitingAsks, now) : null;

  const onCancel = async () => {
    if (!run) return;
    setBusy(true);
    const res = await cancelFlowRun(gw, run.id, "Cancelled from the run's page");
    setBusy(false);
    if (res.ok) {
      toast.success("Run cancelled");
      setCancelOpen(false);
      void load();
    } else {
      toast.error(res.error ?? "Failed to cancel run", { duration: Infinity });
    }
  };

  // The card for the step in hand flashes on the visualiser.
  const recentlyChanged = useMemo(() => {
    const changed = new Set<string>();
    const empty = { added: new Set<string>(), changed, removed: new Set<string>() };
    const active = run?.currentStep?.toLowerCase();
    if (!active || !flowFile.flowGraph) return empty;
    for (const card of flowFile.flowGraph.cards) {
      if (card.stepName.toLowerCase() === active) changed.add(card.id);
    }
    return empty;
  }, [run, flowFile.flowGraph]);

  // Fit the chart once per run; zooming and panning after that are the operator's.
  const fittedRunIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!flowFile.flowGraph || !canvasRef.current || !runId) return;
    if (fittedRunIdRef.current === runId) return;
    fittedRunIdRef.current = runId;
    requestAnimationFrame(() => canvasRef.current?.zoomToFit());
  }, [flowFile.flowGraph, runId]);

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

  const flowRef = run ? { workspaceId: run.workspaceId, name: run.flowName } : null;
  const state = run ? runState(run, waiting) : null;
  const busyRun = view?.bar.shape === "sweep";
  const startedMs = run ? Date.parse(run.startedAt) : 0;
  const endedMs = run?.completedAt ? Date.parse(run.completedAt) : null;

  return (
    <PageShell
      padding="px-[var(--page-gutter)] py-6"
      stickyHeader={
        <div className="flex min-h-[calc(var(--subtab-height)+1px)] flex-wrap items-center gap-x-3 gap-y-2 py-1.5">
          <PageBackButton
            to={flowRef ? flowPageHref(flowRef) : "/manage/flows/runs"}
            label={flowRef ? `Back to ${flowRef.name}` : "Back to runs"}
          />
          <div className="mr-auto flex min-w-0 items-center gap-2">
            {flowRef ? (
              <Link to={flowPageHref(flowRef)} className="truncate text-sm font-semibold text-foreground underline-offset-2 hover:underline">
                {run?.flowName}
              </Link>
            ) : (
              <span className="truncate text-sm font-semibold text-foreground">{loading ? "Loading run" : runId}</span>
            )}
            {run?.runCode ? <span className="shrink-0 font-mono text-xs text-muted-foreground">{run.runCode}</span> : null}
            {state ? (
              <span className={cn("inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-xs font-semibold", TONE_FILL[state.tone], STATUS_TEXT[state.tone])}>
                {state.word}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {run ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-8 gap-1.5 text-xs"
                onClick={() => openEditor({ name: run.flowName, workspaceId: run.workspaceId, path: run.flowPath })}
              >
                <Pencil aria-hidden className="h-3.5 w-3.5" />
                Edit flow
              </Button>
            ) : null}
            {run && live ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-8 gap-1.5 text-xs text-destructive hover:text-destructive"
                onClick={() => setCancelOpen(true)}
              >
                <X aria-hidden className="h-3.5 w-3.5" />
                Cancel run
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-muted-foreground"
              onClick={() => void load()}
              disabled={loading}
              aria-label="Refresh"
              title="Refresh"
            >
              {loading ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : <RefreshCw aria-hidden className="h-4 w-4" />}
            </Button>
          </div>
        </div>
      }
    >
      {error ? (
        <Notice tone="danger" accent className="mb-4">
          <NoticeText>{error}</NoticeText>
          <NoticeEnd>
            <Button size="sm" variant="secondary" className="h-8 text-xs" onClick={() => navigate("/manage/flows/runs")}>All runs</Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      {run && view && state ? (
        <div className="space-y-4">
          {/* The summary: what happened, at a glance. */}
          <section aria-label="Run summary" className="rounded-2xl bg-card p-4 shadow-surface sm:p-5">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3 xl:grid-cols-5">
              <Fact label="State"><span className={cn("font-semibold", STATUS_TEXT[state.tone])}>{state.word}</span></Fact>
              <Fact label="Started" title={fullTime(run.startedAt)}>{relativeTime(startedMs, now)}</Fact>
              <Fact label={live ? "Running for" : "Took"}>{formatRuntime(Math.max(0, (endedMs ?? now) - startedMs))}</Fact>
              <Fact label="Started by" title={`${run.triggeredBy.kind}: ${run.triggeredBy.ref}`}>{runStartedBy(run)}</Fact>
              <Fact label={live ? "Step" : "Last step"}>{run.currentStep ?? "–"}</Fact>
            </dl>
            <div className={cn("mt-4", toneVar(view.tone))}>
              <div className={cn(!busyRun && "mb-1.5", "flex items-baseline justify-between gap-3 text-xs")}>
                {/* A failure's reason has its own notice below; said once. */}
                <span className="min-w-0 truncate text-muted-foreground">{run.status === "failed" && run.terminalReason ? "" : view.detail ?? ""}</span>
                <span className={cn(busyRun && "inline-flex items-center gap-1.5", "shrink-0 whitespace-nowrap font-semibold tabular-nums", STATUS_TEXT[state.tone])}>
                  {busyRun ? <RunBusyDot /> : null}
                  {view.status}
                </span>
              </div>
              {busyRun ? null : <RunBar bar={view.bar} label={`${run.flowName} progress`} valueText={view.status} />}
            </div>
          </section>

          {waiting ? (
            <Notice tone="warning" accent>
              <CircleAlert aria-hidden />
              <NoticeTitle>Waiting for a reply</NoticeTitle>
              <NoticeText className="break-words">
                {ask?.goal?.trim() || run.waitState?.prompt?.question || run.waitState?.reason
                  || "The flow asked someone a question and continues when they answer."}
                {" "}It carries on when the answer comes back.
              </NoticeText>
            </Notice>
          ) : null}
          {run.status === "failed" && run.terminalReason ? (
            <Notice tone="danger" accent>
              <NoticeTitle>Why it failed</NoticeTitle>
              <NoticeText className="break-words">{run.terminalReason}</NoticeText>
            </Notice>
          ) : null}

          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
            {/* The flow, with the step in hand flashing. */}
            <div className="relative h-[55vh] overflow-hidden rounded-2xl bg-card shadow-surface lg:sticky lg:top-[calc(var(--subtab-height)+1.5rem)] lg:h-[calc(100dvh-var(--subtab-height)-3rem)]">
              {(flowFile.loading || !wsRoot.ready) && !flowFile.flowGraph ? (
                <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">Loading flow…</div>
              ) : null}
              {wsRoot.ready && flowFile.error ? (
                <div className="absolute inset-0 flex items-center justify-center overflow-auto">
                  {/* A deleted FLOW.md is the usual reason a run cannot draw itself. */}
                  <MissingFileOr error={flowFile.error} noun="flow">
                    <p className="px-6 text-center text-sm text-[hsl(var(--tone-danger-fg))]">{flowFile.error}</p>
                  </MissingFileOr>
                </div>
              ) : null}
              {flowFile.flowGraph ? (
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
                  // The rail is a sibling column, not an overlay.
                  rightOverlayWidth={0}
                />
              ) : null}
            </div>

            <div className="space-y-4">
              <RailCard title="Run">
                <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                  <Fact row label="Started" title={fullTime(run.startedAt)}>{fullTime(run.startedAt) ?? "–"}</Fact>
                  {run.completedAt ? <Fact row label="Ended">{fullTime(run.completedAt) ?? "–"}</Fact> : null}
                  <Fact row label="Triggered by"><span className="break-all">{run.triggeredBy.kind}: {run.triggeredBy.ref}</span></Fact>
                  <Fact row label="Mode">{run.mode === "dry-run" ? "Dry run" : "Live"}</Fact>
                  {run.terminalReason ? <Fact row label="Reason"><span className="break-words">{run.terminalReason}</span></Fact> : null}
                  <Fact row label="Events">{run.eventCount}</Fact>
                  {run.errorCount > 0 ? <Fact row label="Errors">{run.errorCount}</Fact> : null}
                  {run.retryCount > 0 ? <Fact row label="Retries">{run.retryCount}</Fact> : null}
                  <Fact row label="Workspace"><span className="font-mono">{run.workspaceId}</span></Fact>
                  <Fact row label="Agent">{run.agentId}</Fact>
                </dl>
              </RailCard>

              <RailCard title="Build">
                <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                  <Fact row label="Build"><span className="break-all font-mono">{run.buildId ?? "not recorded"}</span></Fact>
                  <Fact row label="Source"><span className="font-mono">{run.sourceHash ? run.sourceHash.slice(0, 16) : "not recorded"}</span></Fact>
                  <Fact row label="Artifact"><span className="break-all font-mono">{formatArtifact(run.artifactSnapshot)}</span></Fact>
                </dl>
              </RailCard>

              {Object.keys(run.steps).length > 0 ? (
                <RailCard title="Steps">
                  <div className="space-y-0.5">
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
                </RailCard>
              ) : null}

              {run.output !== undefined ? (
                <RailCard title="Result">
                  <Collapsible label="Latest saved result" body={<Json value={run.output} />} />
                </RailCard>
              ) : null}

              <RailCard title="Inputs">
                <Collapsible
                  label={`${Object.keys(run.inputs).length} value${Object.keys(run.inputs).length === 1 ? "" : "s"}`}
                  body={Object.keys(run.inputs).length === 0
                    ? <div className="text-xs text-muted-foreground">No inputs.</div>
                    : <Json value={run.inputs} />}
                />
              </RailCard>

              {run.currentStep && run.steps[run.currentStep]?.scratchpad !== undefined ? (
                <RailCard title="Scratchpad">
                  <Collapsible label={`Current step (${run.currentStep})`} body={<Json value={run.steps[run.currentStep].scratchpad} />} />
                </RailCard>
              ) : null}

              <RailCard title={`Events (${events.length})`}>
                <div className="space-y-0.5">
                  {events.length === 0 ? <div className="text-xs text-muted-foreground">No events yet.</div> : null}
                  {events.map((ev) => {
                    const clickable = !!ev.step && stepToCardId.has(ev.step.toLowerCase());
                    const isSelected = !!ev.step && selectedStepName?.toLowerCase() === ev.step.toLowerCase();
                    const summary = summariseEventPayload(ev);
                    return (
                      <button
                        key={ev.id}
                        type="button"
                        disabled={!clickable}
                        onClick={() => focusStep(ev.step)}
                        className={cn(
                          "flex w-full items-baseline gap-2 rounded-md px-1.5 py-0.5 text-left text-xs",
                          clickable ? "cursor-pointer hover:bg-muted" : "cursor-default",
                          isSelected && "bg-muted",
                        )}
                        title={clickable ? `Show step "${ev.step}"` : undefined}
                      >
                        <span className="w-[56px] shrink-0 tabular-nums text-muted-foreground">
                          {new Date(ev.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className={cn("font-medium", EVENT_KIND_COLOUR[ev.kind] ?? "text-foreground")}>
                            {ev.kind.replace(/_/g, " ")}
                          </span>
                          {ev.step ? (
                            <span className={cn("ml-2", clickable ? "text-foreground underline decoration-dotted underline-offset-2" : "text-muted-foreground")}>
                              {ev.step}
                            </span>
                          ) : null}
                          {summary ? <span className="ml-2 text-muted-foreground">{summary}</span> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </RailCard>
            </div>
          </div>
        </div>
      ) : !error ? (
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
          Loading the run
        </div>
      ) : null}

      <CancelRunDialog
        run={cancelOpen && run ? run : null}
        busy={busy}
        onConfirm={() => void onCancel()}
        onClose={() => setCancelOpen(false)}
      />
    </PageShell>
  );
}

// ---------- small pieces ----------

function toneVar(tone: string): string {
  switch (tone) {
    case "waiting": return "[--run-bar-tone:var(--status-warn)]";
    case "done": return "[--run-bar-tone:var(--status-done)]";
    case "failed": return "[--run-bar-tone:var(--tone-danger)]";
    case "running": return "[--run-bar-tone:var(--status-running)]";
    default: return "[--run-bar-tone:var(--muted-foreground)]";
  }
}

function Fact({ label, children, title, row }: { label: string; children: ReactNode; title?: string; row?: boolean }) {
  if (row) {
    return (
      <>
        <dt className="pt-px text-muted-foreground">{label}</dt>
        <dd className="min-w-0 text-foreground" title={title}>{children}</dd>
      </>
    );
  }
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 truncate text-foreground" title={title}>{children}</dd>
    </div>
  );
}

function RailCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl bg-card p-4 shadow-surface">
      <h2 className="mb-2 text-xs font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}

function Json({ value }: { value: unknown }) {
  return <pre className="whitespace-pre-wrap break-words font-mono text-xs">{JSON.stringify(value, null, 2)}</pre>;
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
  // What healing did (#479): its stated decision and the head of its conclusion,
  // the error it died with, or that we stopped waiting and the outcome is unknown.
  if (event.kind === "healing_completed") {
    const decision = typeof p.decision === "string" ? p.decision : "no decision stated";
    const summary = typeof p.summary === "string" ? p.summary : "";
    return [decision, summary].filter(Boolean).join(" · ");
  }
  if (event.kind === "healing_failed") {
    return typeof p.error === "string" ? p.error : "healing run failed";
  }
  if (event.kind === "healing_timed_out") {
    const minutes = typeof p.timeoutMs === "number" ? Math.round(p.timeoutMs / 60_000) : null;
    return minutes == null ? "no outcome before the wait expired" : `no outcome within ${minutes} min; outcome unknown`;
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
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs",
        isCurrent && "font-semibold",
        hasCard ? "cursor-pointer hover:bg-muted" : "cursor-default",
        isSelected && "bg-muted",
      )}
      title={hasCard ? `Show step "${name}"` : undefined}
    >
      <span className={cn("inline-block h-2 w-2 shrink-0 rounded-full [corner-shape:round]", STEP_DOT[step.status] ?? STEP_DOT.pending)} />
      <span className="flex-1 truncate">{name}</span>
      <span className="text-muted-foreground">{step.status}</span>
      {step.attempts > 1 ? <span className="text-[hsl(var(--tone-warning-fg))]">×{step.attempts}</span> : null}
    </button>
  );
}

function Collapsible({ label, body }: { label: string; body: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {open ? <ChevronDown aria-hidden className="h-3 w-3" /> : <ChevronRight aria-hidden className="h-3 w-3" />}
        {label}
      </button>
      <ExpandingBody open={open}>
        <div className="mt-2 max-h-[320px] overflow-auto rounded-lg bg-muted p-2">{body}</div>
      </ExpandingBody>
    </div>
  );
}
