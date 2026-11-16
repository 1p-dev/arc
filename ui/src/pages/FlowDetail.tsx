// A flow's own page: /manage/flows/flow/<workspaceId>/<flowName>[/<tab>].
//
//   Overview    what needs the operator, four summary tiles, triggers, the
//               accepted build and its acceptance tests, the latest runs
//   Runs        every run of this flow, in the Dashboard's rows
//   Definition  the steps, lint, requirements and the file
//   Projects    which projects the flow belongs to
//
// The sticky row carries the way back, the tabs, Run, Edit and a menu. The
// model is pages/flows/flow-model.ts; the design note is engram's
// 2026-10-13-flows-pages-redesign.

import { useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { FlowRun } from "@flowdown/types.js";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import {
  AlertTriangle,
  Check,
  CircleAlert,
  FolderOpen,
  Loader2,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  SearchX,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import { toast } from "sonner";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { EmptyState } from "@/components/EmptyState";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { RunTable, RunTableEmpty } from "@/components/dashboard/RunTable";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useFlowdownLintAndCaps, type LintResultEntry } from "@/components/flowdown/useFlowdownLintAndCaps";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useProject } from "@/contexts/ProjectContext";
import { GatewayContext } from "@/gateway/store";
import { setTriggerState, testFireTrigger, useFlows, type FlowSummary, type FlowTriggerSummary } from "@/hooks/useFlows";
import { cn } from "@/lib/utils";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import FlowRunsTable from "@/pages/flows/FlowRunsTable";
import { FlowRunRows } from "@/pages/flows/FlowRunRows";
import { runTitleForFlowPage } from "@/pages/flows/flow-run-view";
import { useRowClock } from "@/pages/flows/useRowClock";
import { readEntryPointFields } from "@/pages/flows/entry-point-input";
import {
  acceptedBuildsByFlow,
  deriveFlowHealth,
  describeTrigger,
  flowKey,
  runsByFlow,
  toWorkspaceRelative,
  waitingAsksByRun,
  type AttentionReason,
  type FlowBuildSummary,
  type FlowHealth,
  type FlowPendingAsk,
} from "@/pages/flows/flow-model";
import {
  FLOW_PAGE_TABS,
  flowFolderHref,
  flowPageHref,
  flowRunHref,
  triggerProviderLink,
  type FlowPageTab,
} from "@/pages/flows/flow-links";
import { useFlowActivity } from "@/pages/flows/useFlowActivity";
import { useFlowEditorOpener, useFlowRunStarter } from "@/pages/flows/useFlowRunStarter";
import { useFlowDelete } from "@/pages/flows/useFlowDelete";
import { FlowSurface, RecentRunsBar, TriggerRows } from "@/pages/flows/flow-ui";
import { STATUS_TEXT, TONE_FILL, flowStatus, fullTime, relativeTime } from "@/pages/flows/flow-format";

const TAB_LABEL: Record<FlowPageTab, string> = {
  overview: "Overview",
  runs: "Runs",
  definition: "Definition",
  projects: "Projects",
};

const FLOW_PAGE_ASSIST_DEF = defineAssist({
  id: "manage-flow",
  title: "Flow",
  coverage: {
    level: "info",
    notes:
      "One flow's page: it can run the flow, turn its triggers on or off, test-fire a trigger and cancel a run; " +
      "changing the flow itself happens in its editing chat.",
  },
  summary:
    "One flow's own page. Overview says what needs the operator (the last run failed, a run is waiting for a reply, " +
    "it is not accepted yet, it can't be read, a trigger has an error), then the last run, the recent runs as a bar " +
    "with one segment per run, the next scheduled run and the build; then its triggers with on/off switches and test " +
    "fire, the accepted build with its acceptance tests and the inputs a run asks for, and the latest runs. Runs " +
    "lists every run of the flow; Definition has its steps, lint and requirements; Projects says which projects it " +
    "belongs to.",
  context:
    "Run starts the flow from its accepted build (a flow with inputs asks for them first; a flow that runs in its " +
    "chat opens there). Edit opens the flow's editing chat, where it is changed, compiled and accepted. Show in " +
    "Files opens the folder holding its FLOW.md, which is also how a flow is deleted. For anything else, the " +
    "`flow-router` skill routes to the flow tools.",
  panel: {
    title: "Flow",
    placeholder: "Ask about this flow…",
  },
});

export default function FlowDetail() {
  useAssistDefinition(FLOW_PAGE_ASSIST_DEF, "page");
  const params = useParams<{ workspaceId: string; flowName: string; tab?: string }>();
  const workspaceId = params.workspaceId ?? "";
  const flowName = params.flowName ?? "";
  const tab = (FLOW_PAGE_TABS as string[]).includes(params.tab ?? "overview") ? ((params.tab ?? "overview") as FlowPageTab) : null;

  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { enabled: projectsEnabled, allProjects } = useProject();
  const { flows, loading: flowsLoading, error: flowsError, refresh: refreshFlows } = useFlows({ workspaceId });
  const flow = flows.find((candidate) => candidate.name === flowName);
  const activity = useFlowActivity({ workspaceId, flowName, runLimit: 50 });
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());

  const key = flow ? flowKey(flow) : `${workspaceId}::${flowName}`;
  const build = useMemo(() => acceptedBuildsByFlow(activity.builds).get(key), [activity.builds, key]);
  const asks = useMemo(() => waitingAsksByRun(activity.asks), [activity.asks]);
  const runs = useMemo(() => runsByFlow(activity.runs).get(key) ?? [], [activity.runs, key]);
  const health = useMemo(
    () => (flow ? deriveFlowHealth({ flow, build, buildKnown: activity.buildsLoaded, runs, asks }) : null),
    [activity.buildsLoaded, asks, build, flow, runs],
  );
  const now = useRowClock((health?.liveRuns.length ?? 0) > 0);

  usePageSubtitle(flowName || "Flow");

  const refreshAll = useCallback(() => {
    void refreshFlows();
    void activity.refresh();
  }, [activity, refreshFlows]);
  const runStarter = useFlowRunStarter({ source: "flow-page-run", onStarted: refreshAll });
  const openEditor = useFlowEditorOpener();
  // Deleted, the page has nothing to show: back to the list it came from.
  const flowDelete = useFlowDelete({ onDeleted: () => navigate("/manage/flows", { replace: true }) });

  const markBusy = useCallback((ids: string[], busy: boolean) => {
    setBusyIds((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (busy) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  const toggleTrigger = useCallback(async (trigger: FlowTriggerSummary) => {
    const target = trigger.state === "active" ? "disabled" : "active";
    markBusy([trigger.subscriptionId], true);
    const res = await setTriggerState(gw, trigger.subscriptionId, target);
    markBusy([trigger.subscriptionId], false);
    if (res.ok) {
      toast.success(target === "active" ? "Trigger on" : "Trigger off");
      void refreshFlows();
    } else {
      toast.error(res.error ?? "Failed to change the trigger", { duration: Infinity });
    }
  }, [gw, markBusy, refreshFlows]);

  const testFire = useCallback(async (trigger: FlowTriggerSummary) => {
    markBusy([trigger.subscriptionId], true);
    const res = await testFireTrigger(gw, trigger.subscriptionId);
    markBusy([trigger.subscriptionId], false);
    if (res.ok) {
      toast.success("Test fire sent");
      refreshAll();
    } else {
      toast.error(res.error ?? "The trigger did not start a run", { duration: Infinity });
    }
  }, [gw, markBusy, refreshAll]);

  const setAllTriggers = useCallback(async (target: "active" | "disabled") => {
    if (!flow) return;
    const ids = flow.triggers
      .filter((t) => (target === "active" ? t.state !== "active" : t.state === "active"))
      .map((t) => t.subscriptionId);
    if (ids.length === 0) return;
    markBusy(ids, true);
    const results = await Promise.all(ids.map((id) => setTriggerState(gw, id, target)));
    markBusy(ids, false);
    const failed = results.find((result) => !result.ok);
    if (failed) toast.error(failed.error ?? "Failed to change the triggers", { duration: Infinity });
    else toast.success(target === "active" ? "Triggers on" : "Triggers off");
    void refreshFlows();
  }, [flow, gw, markBusy, refreshFlows]);

  if (!tab) return <Navigate to={flowPageHref({ workspaceId, name: flowName })} replace />;

  const notFound = !flowsLoading && !flowsError && !flow;
  const starting = flow ? runStarter.isStarting(flow) : false;
  const triggersBusy = flow ? flow.triggers.some((t) => busyIds.has(t.subscriptionId)) : false;
  const menu: RowAction[] = flow ? [
    { key: "files", label: "Show in Files", icon: FolderOpen, onSelect: () => navigate(flowFolderHref(flow.workspaceId, flow.path)) },
    ...(flow.triggers.length > 0
      ? [health && health.triggersOn > 0
        ? { key: "off", label: "Turn all triggers off", icon: Pause, disabled: triggersBusy, onSelect: () => void setAllTriggers("disabled") }
        : { key: "on", label: "Turn all triggers on", icon: Play, disabled: triggersBusy, onSelect: () => void setAllTriggers("active") }]
      : []),
    { key: "refresh", label: "Refresh", icon: RefreshCw, separatorBefore: true, onSelect: refreshAll },
    {
      key: "delete",
      label: flowDelete.isDeleting(flow) ? "Deleting…" : "Delete flow",
      icon: Trash2,
      destructive: true,
      separatorBefore: true,
      // A live run is the operator's to stop first; the runtime refuses it too.
      disabled: flowDelete.isDeleting(flow) || (health?.liveRuns.length ?? 0) > 0,
      hint: (health?.liveRuns.length ?? 0) > 0 ? "Stop its runs first" : undefined,
      // Guarded here too: the shared menu passes clicks on a disabled item.
      onSelect: () => {
        if (!flowDelete.isDeleting(flow) && (health?.liveRuns.length ?? 0) === 0) flowDelete.requestDelete(flow);
      },
    },
  ] : [];

  const visibleTabs = FLOW_PAGE_TABS.filter((value) => value !== "projects" || projectsEnabled);

  const stickyHeader = (
    <ResponsiveTabHeader
      role="navigation"
      aria-label="Flow sections"
      leading={<PageBackButton to="/manage/flows" label="Back to Flows" className="mr-2" />}
      actions={flow ? (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={starting || Boolean(health?.needsBuild)}
            title={health?.needsBuild ? "Not accepted yet: compile it in its editing chat first" : undefined}
            onClick={() => runStarter.run(flow, build)}
          >
            {starting ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : <Play aria-hidden className="h-3.5 w-3.5" />}
            {/* Words from sm up; on a phone the icons leave the tabs their room. */}
            <span className="sr-only sm:not-sr-only">Run</span>
          </Button>
          <Button type="button" size="sm" variant="secondary" className="h-8 gap-1.5 text-xs" onClick={() => openEditor(flow)} aria-label="Edit">
            <Pencil aria-hidden className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Edit</span>
          </Button>
        </div>
      ) : undefined}
      persistentActions={flow ? (
        <RowActionsDropdown
          items={menu}
          ariaLabel="Flow actions"
          sheetTitle={flow.name}
          contentClassName="w-56"
          trigger={(
            <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" aria-label="Flow actions">
              <MoreHorizontal aria-hidden className="h-4 w-4" />
            </Button>
          )}
        />
      ) : undefined}
    >
      {visibleTabs.map((value) => (
        <ResponsiveTab
          key={value}
          active={tab === value}
          count={value === "runs" && activity.runsTotal > 0 ? activity.runsTotal : undefined}
          onClick={() => navigate(flowPageHref({ workspaceId, name: flowName }, value), { replace: true })}
        >
          {TAB_LABEL[value]}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      fullBleedHeader
      stickyHeader={stickyHeader}
      pageHeader={(
        <PageHeader
          icon={Workflow}
          title={flowName || "Flow"}
          titleAction={health ? <StatusTag health={health} /> : undefined}
          description={flow ? (flow.description || "No description in the flow's file.") : flowsLoading ? "Loading…" : undefined}
          underDescription={flow ? <FlowMetaLine flow={flow} now={now} /> : undefined}
        />
      )}
    >
      {flowsError ? (
        <Notice tone="danger" accent className="mb-4">
          <NoticeText>{flowsError}</NoticeText>
        </Notice>
      ) : null}
      {notFound ? (
        <EmptyState
          icon={SearchX}
          title="This flow is not here any more"
          description={`No flow called "${flowName}" was found in this workspace. It may have been renamed, moved or deleted.`}
          action={<Button asChild size="sm" variant="secondary"><Link to="/manage/flows">Back to Flows</Link></Button>}
        />
      ) : !flow || !health ? (
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
          Loading the flow
        </div>
      ) : tab === "overview" ? (
        <FlowOverview
          flow={flow}
          build={build}
          health={health}
          runs={runs}
          asks={asks}
          now={now}
          busyIds={busyIds}
          allProjects={projectsEnabled && allProjects}
          loadingRuns={activity.loading && runs.length === 0}
          onToggleTrigger={(t) => void toggleTrigger(t)}
          onTestFire={(t) => void testFire(t)}
          onEdit={() => openEditor(flow)}
        />
      ) : tab === "runs" ? (
        <FlowRunsTable flow={{ workspaceId: flow.workspaceId, name: flow.name }} />
      ) : tab === "definition" ? (
        <FlowDefinition flow={flow} now={now} onEdit={() => openEditor(flow)} />
      ) : (
        // The tab brings its own heading and its own card (EntityProjectsTab).
        <EntityProjectsTab entityType="flow" entityId={flowKey(flow)} entityLabel={`flow '${flow.name}'`} />
      )}
      {runStarter.dialog}
      {flowDelete.dialog}
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Header pieces
// ---------------------------------------------------------------------------

function StatusTag({ health }: { health: FlowHealth }) {
  const { tone, word } = flowStatus(health);
  return (
    <span className={cn("inline-flex h-6 items-center rounded-full px-2.5 text-xs font-semibold", TONE_FILL[tone], STATUS_TEXT[tone])}>
      {word}
    </span>
  );
}

function FlowMetaLine({ flow, now }: { flow: FlowSummary; now: number }) {
  const shape = flow.shape === "agent" ? "Agent flow" : flow.shape === "llm-stepped" ? "Runs in its chat" : "State machine";
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span>{shape}</span>
      <span aria-hidden>·</span>
      <Link to={`/workspaces/${encodeURIComponent(flow.workspaceId)}`} className="text-foreground underline-offset-2 hover:underline">
        {flow.workspaceName}
      </Link>
      <span aria-hidden>·</span>
      <Link
        to={flowFolderHref(flow.workspaceId, flow.path)}
        className="min-w-0 truncate font-mono underline-offset-2 hover:text-foreground hover:underline"
        title={toWorkspaceRelative(flow.path)}
      >
        {toWorkspaceRelative(flow.path)}
      </Link>
      {flow.modifiedAt ? (
        <>
          <span aria-hidden>·</span>
          <span title={fullTime(flow.modifiedAt)}>Edited {relativeTime(flow.modifiedAt, now)}</span>
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function AttentionNotice({ reason, onEdit }: { reason: AttentionReason; onEdit: () => void }) {
  const action = reason.runId
    ? <Button asChild size="sm" variant="secondary" className="h-8 text-xs"><Link to={flowRunHref(reason.runId)}>Open the run</Link></Button>
    : reason.kind === "not-accepted" || reason.kind === "unreadable"
      ? <Button size="sm" variant="secondary" className="h-8 text-xs" onClick={onEdit}>Edit flow</Button>
      : null;
  const titles: Record<AttentionReason["kind"], string> = {
    unreadable: "The flow's file can't be read",
    waiting: "A run is waiting for a reply",
    failing: "The last run failed",
    "trigger-error": "A trigger reported an error",
    "not-accepted": "Not accepted yet",
    unregistered: reason.label,
  };
  return (
    <Notice tone={reason.tone} accent>
      {reason.tone === "danger" ? <AlertTriangle aria-hidden /> : <CircleAlert aria-hidden />}
      <NoticeTitle>{titles[reason.kind]}</NoticeTitle>
      {reason.detail ? <NoticeText className="break-words">{reason.detail}</NoticeText> : null}
      {action ? <NoticeEnd>{action}</NoticeEnd> : null}
    </Notice>
  );
}

function Tile({ label, children, href }: { label: string; children: ReactNode; href?: string }) {
  const body = (
    <>
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-2 min-w-0">{children}</div>
    </>
  );
  return href ? (
    <Link
      to={href}
      className="block min-w-0 rounded-2xl bg-card p-4 shadow-surface transition-shadow hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {body}
    </Link>
  ) : (
    <div className="min-w-0 rounded-2xl bg-card p-4 shadow-surface">{body}</div>
  );
}

function FlowOverview({
  flow,
  build,
  health,
  runs,
  asks,
  now,
  busyIds,
  allProjects,
  loadingRuns,
  onToggleTrigger,
  onTestFire,
  onEdit,
}: {
  flow: FlowSummary;
  build?: FlowBuildSummary;
  health: FlowHealth;
  runs: FlowRun[];
  asks: Map<string, FlowPendingAsk>;
  now: number;
  busyIds: Set<string>;
  allProjects: boolean;
  loadingRuns: boolean;
  onToggleTrigger: (t: FlowTriggerSummary) => void;
  onTestFire: (t: FlowTriggerSummary) => void;
  onEdit: () => void;
}) {
  const last = health.lastRun;
  const finishedShown = health.recentOutcomes.length;
  const failedShown = health.recentOutcomes.filter((outcome) => outcome === "failed").length;
  const firstTrigger = flow.triggers[0];
  const latestRuns = runs.slice(0, 5);

  return (
    <div className="space-y-6">
      {health.reasons.length > 0 ? (
        <div className="space-y-2">
          {health.reasons.map((reason) => <AttentionNotice key={reason.kind} reason={reason} onEdit={onEdit} />)}
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Tile label="Last run" href={last ? flowRunHref(last.id) : undefined}>
          {health.liveRuns.length > 0 ? (
            <div className="text-sm font-semibold text-foreground">
              Running now
              <div className="mt-1 truncate text-xs font-normal text-muted-foreground">
                {health.liveRuns[0].currentStep ? `Step: ${health.liveRuns[0].currentStep}` : `Started ${relativeTime(Date.parse(health.liveRuns[0].startedAt), now)}`}
              </div>
            </div>
          ) : last ? (
            <div className={cn("text-sm font-semibold", last.status === "failed" ? STATUS_TEXT.danger : last.status === "cancelled" ? STATUS_TEXT.muted : STATUS_TEXT.done)}>
              {last.status === "failed" ? "Failed" : last.status === "cancelled" ? "Stopped" : "Done"}
              <span className="font-normal text-muted-foreground"> · {relativeTime(Date.parse(last.completedAt ?? last.startedAt), now)}</span>
              <div className="mt-1 truncate text-xs font-normal text-muted-foreground" title={last.terminalReason}>
                {last.terminalReason || (last.runCode ? `Run ${last.runCode}` : "")}
              </div>
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">No runs yet</div>
          )}
        </Tile>
        <Tile label={finishedShown ? `Last ${finishedShown} run${finishedShown === 1 ? "" : "s"}` : "Recent runs"}>
          <div className="mb-2 text-sm font-semibold text-foreground">
            {finishedShown === 0
              ? <span className="font-normal text-muted-foreground">Nothing yet</span>
              : failedShown === 0
                ? <span className={STATUS_TEXT.done}>All done</span>
                : <span className={STATUS_TEXT.danger}>{failedShown} failed</span>}
          </div>
          <RecentRunsBar outcomes={health.recentOutcomes} running={false} label="Recent runs" />
        </Tile>
        <Tile label={health.nextFireAt ? "Next run" : "Starts"}>
          <div className="truncate text-sm font-semibold text-foreground" title={fullTime(health.nextFireAt)}>
            {health.nextFireAt
              ? relativeTime(health.nextFireAt, now).replace(/^in /, "In ")
              : firstTrigger
                ? (health.triggersOn === 0 ? "Triggers off" : describeTrigger(firstTrigger).label)
                : "By hand"}
          </div>
          <div className="mt-1 truncate text-xs text-muted-foreground">
            {flow.triggers.length === 0
              ? "No triggers: run it here, or ask an agent"
              : `${health.triggersOn} of ${flow.triggers.length} trigger${flow.triggers.length === 1 ? "" : "s"} on`}
          </div>
        </Tile>
        <Tile label="Build">
          {flow.shape === "llm-stepped" ? (
            <div className="text-sm font-semibold text-foreground">
              Runs in its chat
              <div className="mt-1 text-xs font-normal text-muted-foreground">No build needed</div>
            </div>
          ) : build ? (
            <div className={cn("text-sm font-semibold", STATUS_TEXT.done)}>
              Accepted
              <span className="font-normal text-muted-foreground"> · {relativeTime(Date.parse(build.acceptedAt ?? build.createdAt), now)}</span>
              <div className="mt-1 truncate text-xs font-normal text-muted-foreground">
                {acceptanceWords(build)}
              </div>
            </div>
          ) : (
            <div className={cn("text-sm font-semibold", STATUS_TEXT.warning)}>
              Not accepted yet
              <div className="mt-1 text-xs font-normal text-muted-foreground">It cannot run until it is</div>
            </div>
          )}
        </Tile>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <FlowSurface title={`Triggers${flow.triggers.length ? ` (${flow.triggers.length})` : ""}`}>
          {flow.triggers.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No triggers. It runs when someone presses Run, or when an agent or another flow starts it.
            </p>
          ) : (
            <TriggerRows
              flow={flow}
              busyIds={busyIds}
              onToggle={onToggleTrigger}
              onTestFire={onTestFire}
              providerLink={(trigger) => triggerProviderLink(trigger, flow.workspaceId, allProjects)}
              nowMs={now}
            />
          )}
        </FlowSurface>
        <BuildSurface flow={flow} build={build} now={now} onEdit={onEdit} />
      </div>

      <section aria-labelledby="flow-latest-runs" className="space-y-3">
        <div className="flex items-center gap-2 px-1">
          <h2 id="flow-latest-runs" className="flex-1 text-sm font-semibold text-foreground">Latest runs</h2>
          <Button asChild variant="ghost" size="sm" className="h-8 text-xs text-muted-foreground">
            <Link to={flowPageHref(flow, "runs")}>All runs</Link>
          </Button>
        </div>
        <RunTable label={`Latest runs of ${flow.name}`} columns={{ progress: "Progress", time: "Time", when: "When" }}>
          {loadingRuns ? (
            <RunTableEmpty compact>
              <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
              Loading runs
            </RunTableEmpty>
          ) : latestRuns.length === 0 ? (
            <RunTableEmpty compact>This flow has not run yet.</RunTableEmpty>
          ) : (
            <FlowRunRows runs={latestRuns} asks={asks} titleOf={runTitleForFlowPage} />
          )}
        </RunTable>
      </section>
    </div>
  );
}

function acceptanceWords(build: FlowBuildSummary): string {
  const cases = build.acceptance?.runs?.length ?? 0;
  if (cases === 0) return "No acceptance tests recorded";
  return `${cases} acceptance test${cases === 1 ? "" : "s"} passed`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function KeyValue({ label, children, mono, title }: { label: string; children: ReactNode; mono?: boolean; title?: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 truncate text-foreground", mono && "font-mono")} title={title}>{children}</dd>
    </>
  );
}

function BuildSurface({ flow, build, now, onEdit }: { flow: FlowSummary; build?: FlowBuildSummary; now: number; onEdit: () => void }) {
  if (flow.shape === "llm-stepped") {
    return (
      <FlowSurface title="Build and acceptance">
        <p className="text-sm text-muted-foreground">
          This flow runs inside its chat, one step at a time, so it has no build. Run opens the chat and starts it there.
        </p>
      </FlowSurface>
    );
  }
  if (!build) {
    return (
      <FlowSurface title="Build and acceptance" action={<Button size="sm" variant="secondary" className="h-8 text-xs" onClick={onEdit}>Edit flow</Button>}>
        <p className="text-sm text-muted-foreground">
          No accepted build yet. In the flow's editing chat, ask for it to be compiled: it is built, tested against its
          acceptance cases and accepted, and only then do Run and its triggers start it.
        </p>
      </FlowSurface>
    );
  }
  const report = isRecord(build.compileReport) ? build.compileReport : {};
  const runtimeCalls = Array.isArray(report.runtimeCalls)
    ? report.runtimeCalls.filter((value): value is string => typeof value === "string")
    : [];
  const notes = (["sourceGaps", "assumptions", "secondSweep"] as const)
    .filter((name) => typeof report[name] === "string" && (report[name] as string).trim())
    .map((name) => ({ label: name === "sourceGaps" ? "Source gaps" : name === "assumptions" ? "Assumptions" : "Second sweep", value: report[name] as string }));
  const artifact = build.artifact ? [build.artifact.command, ...(build.artifact.args ?? [])].filter(Boolean).join(" ") : "";
  const fields = readEntryPointFields(build.entryPointInputSchema);
  const acceptedAt = Date.parse(build.acceptedAt ?? build.createdAt);
  const editedSince = flow.modifiedAt > Date.parse(build.createdAt) + 1000;
  const cases = build.acceptance?.runs ?? [];

  return (
    <FlowSurface title="Build and acceptance">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
        <KeyValue label="Accepted" title={fullTime(acceptedAt)}>{relativeTime(acceptedAt, now)}</KeyValue>
        <KeyValue label="Build" mono title={build.id}>{build.id}</KeyValue>
        {build.sourceHash ? <KeyValue label="Source" mono title={build.sourceHash}>{build.sourceHash.slice(0, 12)}</KeyValue> : null}
        {artifact ? <KeyValue label="Artifact" mono title={artifact}>{artifact}</KeyValue> : null}
      </dl>
      {editedSince ? (
        <p className="mt-2 text-xs text-[hsl(var(--tone-warning-fg))]">
          The flow's file was edited after this build. Runs use the accepted build until the flow is compiled again.
        </p>
      ) : null}

      <h3 className="mb-1.5 mt-4 text-xs font-semibold text-foreground">Acceptance tests</h3>
      {cases.length === 0 ? (
        <p className="text-xs text-muted-foreground">No acceptance tests are recorded on this build.</p>
      ) : (
        <ul className="space-y-1">
          {cases.map((run, index) => (
            <li key={run.runId} className="flex min-w-0 items-center gap-2 text-xs">
              {run.result?.ok === false
                ? <X aria-hidden className={cn("h-3.5 w-3.5 shrink-0", STATUS_TEXT.danger)} />
                : <Check aria-hidden className={cn("h-3.5 w-3.5 shrink-0", STATUS_TEXT.done)} />}
              <span className="min-w-0 flex-1 truncate text-foreground">{run.caseName || `Case ${(run.caseIndex ?? index) + 1}`}</span>
              {run.result?.code ? <span className="shrink-0 font-mono text-muted-foreground">{run.result.code}</span> : null}
              <Link to={flowRunHref(run.runId)} className="shrink-0 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                Test run
              </Link>
            </li>
          ))}
        </ul>
      )}

      <h3 className="mb-1.5 mt-4 text-xs font-semibold text-foreground">Inputs a run asks for</h3>
      {fields ? (
        <ul className="flex flex-wrap gap-1.5">
          {fields.map((field) => (
            <li key={field.name} title={field.description} className="inline-flex h-6 items-center gap-1 rounded-full bg-muted px-2.5 text-xs text-foreground">
              <span className="font-medium">{field.name}</span>
              <span className="text-muted-foreground">{field.type}{field.required ? ", required" : ""}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">None: Run starts it straight away.</p>
      )}

      {runtimeCalls.length > 0 || notes.length > 0 ? (
        <>
          <h3 className="mb-1.5 mt-4 text-xs font-semibold text-foreground">From the compile</h3>
          {runtimeCalls.length > 0 ? (
            <div className="mb-1.5 flex flex-wrap gap-1">
              {runtimeCalls.map((call) => (
                <span key={call} className="inline-flex h-5 items-center rounded-md bg-muted px-1.5 font-mono text-[11px] text-foreground">{call}</span>
              ))}
            </div>
          ) : null}
          {notes.length > 0 ? (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
              {notes.map((note) => (
                <KeyValue key={note.label} label={note.label} title={note.value}>{note.value}</KeyValue>
              ))}
            </dl>
          ) : null}
        </>
      ) : null}
    </FlowSurface>
  );
}

// ---------------------------------------------------------------------------
// Definition
// ---------------------------------------------------------------------------

function lintIssues(results: LintResultEntry[]): LintResultEntry[] {
  return results.filter((result) => result.status === "error" || result.status === "warning");
}

function FlowDefinition({ flow, now, onEdit }: { flow: FlowSummary; now: number; onEdit: () => void }) {
  const relPath = toWorkspaceRelative(flow.path);
  const { lint, capabilities, loading, error, refresh } = useFlowdownLintAndCaps(flow.workspaceId, relPath, flow.modifiedAt);
  const issues = lint ? [...lintIssues(lint.pass1.results), ...lintIssues(lint.pass2.results)] : [];
  const requirements = capabilities ? [...capabilities.declared, ...capabilities.implicit] : [];

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <FlowSurface
          title={lint ? `Lint${issues.length ? ` (${issues.length})` : ""}` : "Lint"}
          action={(
            <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" onClick={refresh} aria-label="Check again" title="Check again" disabled={loading}>
              {loading ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw aria-hidden className="h-3.5 w-3.5" />}
            </Button>
          )}
        >
          {error && !lint ? (
            <p className="text-sm text-[hsl(var(--tone-danger-fg))]">{error}</p>
          ) : !lint ? (
            <p className="text-sm text-muted-foreground">Checking the flow…</p>
          ) : issues.length === 0 ? (
            <p className={cn("flex items-center gap-1.5 text-sm", STATUS_TEXT.done)}>
              <Check aria-hidden className="h-4 w-4" /> No problems found
            </p>
          ) : (
            <ul className="space-y-2">
              {issues.map((issue, index) => (
                <li key={`${issue.rule}:${index}`} className="flex items-start gap-2 text-xs">
                  <span className={cn(
                    "mt-px inline-flex h-5 shrink-0 items-center rounded-md px-1.5 font-mono text-[11px] font-semibold",
                    issue.status === "error" ? `${TONE_FILL.danger} ${STATUS_TEXT.danger}` : `${TONE_FILL.warning} ${STATUS_TEXT.warning}`,
                  )}>
                    {issue.rule}
                  </span>
                  <span className="min-w-0 flex-1 break-words text-foreground">
                    {issue.message}
                    {issue.step || issue.line ? (
                      <span className="text-muted-foreground">
                        {" "}({[issue.step ? `step ${issue.step}` : null, issue.line ? `line ${issue.line}` : null].filter(Boolean).join(", ")})
                      </span>
                    ) : null}
                    {issue.fix ? <span className="mt-0.5 block text-muted-foreground">{issue.fix}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </FlowSurface>

        <FlowSurface title={capabilities ? (capabilities.ready ? "Requires: all available" : `Requires: ${capabilities.missing} missing`) : "Requires"}>
          {!capabilities ? (
            <p className="text-sm text-muted-foreground">{error && !lint ? "Not checked." : "Checking what it needs…"}</p>
          ) : requirements.length === 0 ? (
            <p className="text-sm text-muted-foreground">It declares nothing it needs, and uses nothing beyond the basics.</p>
          ) : (
            <ul className="space-y-1">
              {requirements.map((entry) => (
                <li key={`${entry.kind}:${entry.id}`} className="flex min-w-0 items-center gap-2 text-xs" title={[entry.description, entry.note].filter(Boolean).join("\n")}>
                  {entry.available
                    ? <Check aria-hidden className={cn("h-3.5 w-3.5 shrink-0", STATUS_TEXT.done)} />
                    : <X aria-hidden className={cn("h-3.5 w-3.5 shrink-0", STATUS_TEXT.danger)} />}
                  <span className="shrink-0 text-muted-foreground">{entry.kind}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground">{entry.name}</span>
                  {!entry.available ? <span className={cn("shrink-0", STATUS_TEXT.danger)}>Not available</span> : null}
                </li>
              ))}
            </ul>
          )}
        </FlowSurface>
      </div>

      <FlowSurface title={`Steps (${flow.stepCount})`}>
        {flow.steps.length === 0 ? (
          <p className="text-sm text-muted-foreground">No steps were read from the file.</p>
        ) : (
          <ol className="space-y-1">
            {flow.steps.map((step, index) => {
              const refs = [
                ...step.runFlows.map((name) => ({ kind: "flow" as const, name })),
                ...step.runSkills.map((name) => ({ kind: "skill" as const, name })),
                ...step.runJobs.map((name) => ({ kind: "job" as const, name })),
              ];
              return (
                <li key={`${index}:${step.name}`} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                  <span className="w-6 shrink-0 text-right tabular-nums text-muted-foreground">{index + 1}.</span>
                  <span className="min-w-0 flex-1 truncate text-foreground">{step.name}</span>
                  {refs.map((ref) => (
                    <Link
                      key={`${ref.kind}:${ref.name}`}
                      to={ref.kind === "flow" ? flowPageHref({ workspaceId: flow.workspaceId, name: ref.name }) : ref.kind === "job" ? "/jobs" : "/admin/skills"}
                      className="inline-flex h-5 items-center rounded-md bg-muted px-1.5 text-[11px] text-foreground hover:bg-accent"
                      title={`Open ${ref.kind} ${ref.name}`}
                    >
                      {ref.kind}: {ref.name}
                    </Link>
                  ))}
                  {step.hasWait ? <span className="inline-flex h-5 items-center rounded-md bg-muted px-1.5 font-mono text-[11px] text-muted-foreground">WAIT</span> : null}
                  {step.hasAskOperator ? <span className="inline-flex h-5 items-center rounded-md bg-muted px-1.5 font-mono text-[11px] text-muted-foreground">ASK OPERATOR</span> : null}
                </li>
              );
            })}
          </ol>
        )}
      </FlowSurface>

      <FlowSurface
        title="File"
        action={(
          <div className="flex items-center gap-2">
            <Button asChild variant="ghost" size="sm" className="h-8 gap-1.5 text-xs">
              <Link to={flowFolderHref(flow.workspaceId, flow.path)}><FolderOpen aria-hidden className="h-3.5 w-3.5" />Show in Files</Link>
            </Button>
            <Button type="button" variant="secondary" size="sm" className="h-8 gap-1.5 text-xs" onClick={onEdit}>
              <Pencil aria-hidden className="h-3.5 w-3.5" />Edit
            </Button>
          </div>
        )}
      >
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
          <KeyValue label="Path" mono title={relPath}>{relPath}</KeyValue>
          <KeyValue label="Workspace">{flow.workspaceName}</KeyValue>
          <KeyValue label="Edited" title={fullTime(flow.modifiedAt)}>{relativeTime(flow.modifiedAt, now)}</KeyValue>
        </dl>
        <p className="mt-3 text-xs text-muted-foreground">
          Edit opens the flow's chat with the flow drawn beside it, where it is changed, compiled and accepted. To delete
          the flow, delete its folder in Files.
        </p>
      </FlowSurface>
    </div>
  );
}

