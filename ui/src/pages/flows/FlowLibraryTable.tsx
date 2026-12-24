// The flow list (Library, the default tab of /manage/flows).
//
// One row per flow, grouped by what the operator should do with it: Needs
// attention (failing, waiting for a reply, not accepted, unreadable, trigger
// errors), Running now, Ready, and Off. Each row says what starts the flow
// and how its recent runs went, and opens the flow's own page. Two dropdowns
// filter it (Status and Trigger, in the URL), as the Dashboard's list does
// (private-repo/1p/plans/ui-shell/ B70). The model is flow-model.ts.

import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  FolderOpen,
  History,
  Loader2,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  ShieldAlert,
  SquareArrowOutUpRight,
  Trash2,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { RunTableEmpty, RunTableGroup } from "@/components/dashboard/RunTable";
import { RUN_TABLE_HEADER_FILL, RUN_TABLE_ROW_HOVER } from "@/components/dashboard/run-table-grid";
import { GatewayContext } from "@/gateway/store";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useProject } from "@/contexts/ProjectContext";
import { isEntityInProject, useProjectLinksState } from "@/hooks/useProjectLinks";
import { reconcileProjectEntities } from "@/monitors/projects";
import {
  useFlows,
  setTriggerState,
  killAllTriggers,
  type FlowSummary,
} from "@/hooks/useFlows";
import { cn } from "@/lib/utils";
import { RunBusyDot } from "@/components/dashboard/RunTable";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  FLOW_GROUP_LABEL,
  FLOW_GROUP_ORDER,
  TRIGGER_KIND_LABEL,
  acceptedBuildsByFlow,
  attentionSummary,
  compareFlowsInGroup,
  deriveFlowHealth,
  describeTrigger,
  flowKey,
  matchesFlowQuery,
  matchesTriggerFilter,
  runsByFlow,
  waitingAsksByRun,
  type FlowBuildSummary,
  type FlowHealth,
  type FlowStatusFilter,
  type FlowTriggerFilter,
} from "./flow-model";
import { flowFolderHref, flowPageHref } from "./flow-links";
import { useFlowActivity } from "./useFlowActivity";
import { useFlowEditorOpener, useFlowRunStarter } from "./useFlowRunStarter";
import { useFlowDelete } from "./useFlowDelete";
import { FlowStatusGlyph, FlowTableSurface, RecentRunsBar, TriggerStateTag } from "./flow-ui";
import { STATUS_TEXT, flowStatus, relativeTime } from "./flow-format";
import { useRowClock } from "./useRowClock";

const STATUS_OPTIONS: Array<{ value: FlowStatusFilter; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: "attention", label: FLOW_GROUP_LABEL.attention },
  { value: "running", label: FLOW_GROUP_LABEL.running },
  { value: "ready", label: FLOW_GROUP_LABEL.ready },
  { value: "unaccepted", label: FLOW_GROUP_LABEL.unaccepted },
  { value: "off", label: FLOW_GROUP_LABEL.off },
];

const TRIGGER_OPTIONS: Array<{ value: FlowTriggerFilter; label: string }> = [
  { value: "all", label: "All triggers" },
  { value: "schedule", label: TRIGGER_KIND_LABEL.schedule },
  { value: "event", label: TRIGGER_KIND_LABEL.event },
  { value: "webhook", label: TRIGGER_KIND_LABEL.webhook },
  { value: "poller", label: TRIGGER_KIND_LABEL.poller },
  { value: "manual", label: TRIGGER_KIND_LABEL.manual },
];

function oneOf<T extends string>(options: Array<{ value: T }>, raw: string | null): T {
  return options.find((option) => option.value === raw)?.value ?? options[0].value;
}

/** Name, Starts, Last runs; folds to name over the rest on a phone. */
const GRID =
  "grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 md:grid-cols-[2rem_minmax(10rem,1.3fr)_minmax(10rem,1fr)_minmax(12rem,1.2fr)_6.5rem] md:gap-x-4";

export interface FlowLibraryTableProps {
  onCountChange?: (count: number) => void;
}

export default function FlowLibraryTable(props: FlowLibraryTableProps) {
  const { ready } = useProject();
  if (!ready) {
    return (
      <div role="status" className="py-16 text-center text-sm text-muted-foreground">
        Loading project scope...
      </div>
    );
  }
  return <FlowList {...props} />;
}

interface Row {
  flow: FlowSummary;
  build?: FlowBuildSummary;
  health: FlowHealth;
}

function FlowList({ onCountChange }: FlowLibraryTableProps) {
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { flows, loading, error, refresh } = useFlows();
  const { enabled: projectsEnabled, allProjects: contextAllProjects, scopeProjectId } = useProject();
  const allProjects = projectsEnabled && contextAllProjects;
  const { membership: projectLinks, ready: projectLinksReady } = useProjectLinksState("flow");
  const { query } = useHeaderSearch();
  const activity = useFlowActivity({ projectId: scopeProjectId });
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [killConfirm, setKillConfirm] = useState(false);

  const status = oneOf(STATUS_OPTIONS, params.get("status"));
  const trigger = oneOf(TRIGGER_OPTIONS, params.get("trigger"));
  const setFilter = (key: "status" | "trigger", value: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value === "all") next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  };

  // A selected project shows its own flows only, and nothing at all until its
  // membership is known: acting on the wrong project's flows is worse than a
  // moment's wait.
  const selectedProjectScope = scopeProjectId !== undefined;
  const projectScopeAuthoritative = !selectedProjectScope || (projectLinksReady && projectLinks !== null);
  const projectFlows = useMemo(() => {
    if (scopeProjectId === undefined) return flows;
    if (!projectLinksReady || projectLinks === null) return [];
    return flows.filter((flow) => isEntityInProject(projectLinks, flowKey(flow), scopeProjectId));
  }, [flows, projectLinks, projectLinksReady, scopeProjectId]);

  useEffect(() => {
    if (!projectsEnabled || gw.status !== "connected" || flows.length === 0) return;
    void reconcileProjectEntities(gw, "flow", flows.map(flowKey)).catch(() => undefined);
  }, [flows, gw, projectsEnabled]);

  useEffect(() => {
    onCountChange?.(projectFlows.length);
  }, [onCountChange, projectFlows.length]);

  const rows = useMemo<Row[]>(() => {
    const builds = acceptedBuildsByFlow(activity.builds);
    const runs = runsByFlow(activity.runs);
    const asks = waitingAsksByRun(activity.asks);
    return projectFlows.map((flow) => {
      const key = flowKey(flow);
      const build = builds.get(key);
      // Absent from a builds read that was cut short or has not answered is
      // not "not accepted": the flow simply is not known to have one.
      const buildKnown = Boolean(build) || (activity.buildsLoaded && activity.buildsComplete);
      return { flow, build, health: deriveFlowHealth({ flow, build, buildKnown, runs: runs.get(key) ?? [], asks }) };
    });
  }, [activity.asks, activity.builds, activity.buildsComplete, activity.buildsLoaded, activity.runs, projectFlows]);

  const searched = useMemo(() => rows.filter((row) => matchesFlowQuery(row.flow, query ?? "")), [query, rows]);
  const countStatus = (value: FlowStatusFilter) =>
    searched.filter((row) => matchesTriggerFilter(row.flow, trigger) && (value === "all" || row.health.group === value)).length;
  const countTrigger = (value: FlowTriggerFilter) =>
    searched.filter((row) => matchesTriggerFilter(row.flow, value) && (status === "all" || row.health.group === status)).length;
  const shown = searched.filter((row) =>
    matchesTriggerFilter(row.flow, trigger) && (status === "all" || row.health.group === status));
  const groups = FLOW_GROUP_ORDER
    .map((group) => ({ group, rows: shown.filter((row) => row.health.group === group).sort(compareFlowsInGroup) }))
    .filter((entry) => entry.rows.length > 0);

  const now = useRowClock(shown.some((row) => row.health.liveRuns.length > 0));
  const runStarter = useFlowRunStarter({
    source: "flow-library-run",
    onStarted: () => { void refresh(); void activity.refresh(); },
  });
  const openEditor = useFlowEditorOpener();
  const flowDelete = useFlowDelete({ onDeleted: () => { void refresh(); void activity.refresh(); } });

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

  /** Turns every trigger of one flow off, or every one on. */
  const setFlowTriggers = useCallback(async (flow: FlowSummary, target: "active" | "disabled") => {
    const ids = flow.triggers.filter((t) => (target === "active" ? t.state !== "active" : t.state === "active")).map((t) => t.subscriptionId);
    if (ids.length === 0) return;
    markBusy(ids, true);
    const results = await Promise.all(ids.map((id) => setTriggerState(gw, id, target)));
    markBusy(ids, false);
    const failed = results.filter((result) => !result.ok);
    if (failed.length === 0) {
      toast.success(target === "active" ? `${flow.name}: triggers on` : `${flow.name}: triggers off`);
    } else {
      toast.error(failed[0].error ?? "Failed to change the triggers", { duration: Infinity });
    }
    void refresh();
  }, [gw, markBusy, refresh]);

  const activeTriggers = projectFlows.reduce((n, f) => n + f.triggers.filter((t) => t.state === "active").length, 0);
  const totalTriggers = projectFlows.reduce((n, f) => n + f.triggers.length, 0);

  const onKillAll = useCallback(async () => {
    setKillConfirm(false);
    if (!projectsEnabled || allProjects) {
      const res = await killAllTriggers(gw);
      if (res.ok) {
        toast.success(`Disabled ${res.disabled ?? 0} trigger${res.disabled === 1 ? "" : "s"}`);
        void refresh();
      } else {
        toast.error(res.error ?? "Failed to disable triggers", { duration: Infinity });
      }
      return;
    }
    if (!projectLinksReady || projectLinks === null) {
      toast.error("Project membership is unavailable. Actions stay blocked until it loads.", { duration: Infinity });
      return;
    }
    const ids = projectFlows.flatMap((flow) =>
      flow.triggers.filter((t) => t.state === "active").map((t) => t.subscriptionId));
    if (ids.length === 0) return;
    markBusy(ids, true);
    const results = await Promise.all(ids.map(async (id) => ({ id, result: await setTriggerState(gw, id, "disabled") })));
    markBusy(ids, false);
    const failures = results.filter(({ result }) => !result.ok);
    const disabled = results.length - failures.length;
    if (failures.length === 0) {
      toast.success(`Disabled ${disabled} trigger${disabled === 1 ? "" : "s"}`);
    } else {
      const firstError = failures.find(({ result }) => result.error)?.result.error;
      toast.error(
        `Disabled ${disabled} of ${results.length} triggers. ${failures.length} could not be disabled${firstError ? `: ${firstError}` : "."}`,
        { duration: Infinity },
      );
    }
    void refresh();
  }, [allProjects, gw, markBusy, projectFlows, projectLinks, projectLinksReady, projectsEnabled, refresh]);

  const canDisableAll = activeTriggers > 0 && projectScopeAuthoritative;
  const listActions: RowAction[] = [
    {
      key: "refresh",
      label: "Refresh",
      icon: RefreshCw,
      onSelect: () => { void refresh(); void activity.refresh(); },
    },
    {
      key: "disable-all",
      label: "Disable all triggers",
      icon: ShieldAlert,
      destructive: true,
      separatorBefore: true,
      disabled: !canDisableAll,
      hint: activeTriggers === 0 ? "None are on" : !projectScopeAuthoritative ? "Loading project" : undefined,
      // Guarded here too: the shared menu passes clicks on a disabled item.
      onSelect: () => { if (canDisableAll) setKillConfirm(true); },
    },
  ];

  const busyLoading = loading || activity.loading;

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select value={status} onValueChange={(value) => setFilter("status", value)}>
          <SelectTrigger aria-label="Status" className="h-8 w-[10.5rem] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} className="text-xs">
                {option.label}
                <span className="ml-1.5 tabular-nums text-muted-foreground">{countStatus(option.value)}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={trigger} onValueChange={(value) => setFilter("trigger", value)}>
          <SelectTrigger aria-label="Trigger" className="h-8 w-[9.5rem] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TRIGGER_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} className="text-xs">
                {option.label}
                <span className="ml-1.5 tabular-nums text-muted-foreground">{countTrigger(option.value)}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="ml-auto flex items-center gap-2">
          <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
            <span className="font-semibold text-foreground">{activeTriggers}</span> of {totalTriggers} trigger{totalTriggers === 1 ? "" : "s"} on
          </span>
          {busyLoading ? <Loader2 aria-label="Loading" className="h-3.5 w-3.5 animate-spin text-muted-foreground" /> : null}
          <RowActionsDropdown
            items={listActions}
            ariaLabel="Flow list actions"
            sheetTitle="Flows"
            contentClassName="w-56"
            trigger={(
              <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" aria-label="Flow list actions">
                <MoreHorizontal aria-hidden className="h-4 w-4" />
              </Button>
            )}
          />
        </div>
      </div>

      {error ? (
        <Notice tone="danger" accent className="mb-3">
          <NoticeText>{error}</NoticeText>
        </Notice>
      ) : null}

      {selectedProjectScope && !projectLinksReady ? (
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          Loading flows for this project…
        </div>
      ) : selectedProjectScope && projectLinks === null ? (
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          Project membership is unavailable. Flow actions are blocked until it can be loaded.
        </div>
      ) : (
        <FlowTableSurface label="Flows">
          <li aria-hidden className={cn(GRID, RUN_TABLE_HEADER_FILL, "hidden px-4 py-2 text-xs font-medium text-muted-foreground md:grid")}>
            <span />
            <span>Flow</span>
            <span>Starts</span>
            <span>Last runs</span>
            <span />
          </li>
          {loading && projectFlows.length === 0 ? (
            <RunTableEmpty>
              <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
              Loading flows
            </RunTableEmpty>
          ) : groups.length === 0 ? (
            <RunTableEmpty>
              {projectFlows.length === 0
                ? "No flows yet. Ask an agent to write one down: a flow is a process it then runs the same way every time."
                : query
                  ? "No flows match your search."
                  : "No flows match these filters."}
            </RunTableEmpty>
          ) : (
            groups.map(({ group, rows: groupRows }) => (
              <FlowGroupRows
                key={group}
                group={group}
                rows={groupRows}
                now={now}
                busyIds={busyIds}
                projectsEnabled={projectsEnabled}
                isStarting={runStarter.isStarting}
                onRun={(row) => runStarter.run(row.flow, row.build)}
                onEdit={(row) => openEditor(row.flow)}
                onOpen={(row, tab) => navigate(flowPageHref(row.flow, tab))}
                onSetTriggers={(row, target) => void setFlowTriggers(row.flow, target)}
                onShowFiles={(row) => navigate(flowFolderHref(row.flow.workspaceId, row.flow.path))}
                onDelete={(row) => flowDelete.requestDelete(row.flow)}
                isDeleting={flowDelete.isDeleting}
              />
            ))
          )}
        </FlowTableSurface>
      )}

      {runStarter.dialog}
      {flowDelete.dialog}

      <AlertDialog open={killConfirm} onOpenChange={setKillConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {projectsEnabled && !allProjects ? "Disable all triggers in this project?" : "Disable all triggers?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              This turns off {activeTriggers} trigger{activeTriggers === 1 ? "" : "s"} {projectsEnabled && !allProjects
                ? "in the selected project. Triggers in other projects stay active."
                : "across all projects."}{" "}
              The flows themselves are untouched; you can turn triggers back on one by one on each flow's page.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void onKillAll()}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Disable all
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface RowHandlers {
  now: number;
  busyIds: Set<string>;
  projectsEnabled: boolean;
  isStarting: (flow: FlowSummary) => boolean;
  onRun: (row: Row) => void;
  onEdit: (row: Row) => void;
  onOpen: (row: Row, tab?: "runs" | "projects") => void;
  onSetTriggers: (row: Row, target: "active" | "disabled") => void;
  onShowFiles: (row: Row) => void;
  onDelete: (row: Row) => void;
  isDeleting: (flow: FlowSummary) => boolean;
}

function FlowGroupRows({ group, rows, ...handlers }: { group: Row["health"]["group"]; rows: Row[] } & RowHandlers) {
  let meta: string | undefined;
  if (group === "attention") {
    meta = attentionSummary(rows.map((row) => row.health)).map((entry) => entry.label).join(" · ");
  } else if (group === "running") {
    const live = rows.reduce((n, row) => n + row.health.liveRuns.length, 0);
    meta = `${live} run${live === 1 ? "" : "s"}`;
  } else {
    meta = `${rows.length} flow${rows.length === 1 ? "" : "s"}`;
  }
  return (
    <>
      <RunTableGroup label={FLOW_GROUP_LABEL[group]} meta={meta} />
      {rows.map((row) => <FlowListRow key={flowKey(row.flow)} row={row} {...handlers} />)}
    </>
  );
}

function StartsCell({ flow, health, now }: { flow: FlowSummary; health: FlowHealth; now: number }) {
  if (flow.triggers.length === 0) {
    return <div className="text-xs text-muted-foreground">Started by hand</div>;
  }
  const first = describeTrigger(flow.triggers[0]);
  const more = flow.triggers.length - 1;
  const off = health.triggersOn === 0;
  const lastFired = Math.max(0, ...flow.triggers.map((t) => t.lastFiredAt ?? 0));
  return (
    <div className="min-w-0">
      <div className="truncate text-sm text-foreground" title={flow.triggers.map((t) => describeTrigger(t).label).join("\n")}>
        {first.label}
        {more > 0 ? <span className="text-muted-foreground"> +{more}</span> : null}
      </div>
      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {off ? <TriggerStateTag state={flow.triggers.some((t) => t.state === "draft") ? "draft" : "disabled"} /> : null}
        <span className="truncate tabular-nums">
          {!off && health.nextFireAt
            ? `next ${relativeTime(health.nextFireAt, now)}`
            : lastFired
              ? `last fired ${relativeTime(lastFired, now)}`
              : off ? "" : "not fired yet"}
        </span>
      </div>
    </div>
  );
}

function LastRunsCell({ row, now }: { row: Row; now: number }) {
  const { health } = row;
  const status = flowStatus(health);
  const live = health.liveRuns[0];
  const first = health.reasons[0];
  let detail: string | undefined;
  let word: string;
  let tone = status.tone;
  if (health.waiting) {
    word = "Waiting for a reply";
    detail = first?.kind === "waiting" ? first.detail : undefined;
    tone = "warning";
  } else if (live) {
    word = health.liveRuns.length > 1 ? `${health.liveRuns.length} running` : "Running";
    detail = live.currentStep ?? undefined;
    tone = "running";
  } else if (health.lastRun) {
    const when = relativeTime(Date.parse(health.lastRun.completedAt ?? health.lastRun.startedAt), now);
    const outcome = health.lastRun.status === "failed" ? "Failed" : health.lastRun.status === "cancelled" ? "Stopped" : "Done";
    word = `${outcome} ${when}`;
    detail = health.lastRun.status === "failed" ? health.lastRun.terminalReason ?? undefined : undefined;
    tone = health.lastRun.status === "failed" ? "danger" : health.lastRun.status === "cancelled" ? "muted" : "done";
  } else {
    // The runs read covers the latest few hundred runs, so older ones may exist.
    word = "No recent runs";
    tone = "muted";
  }
  const busy = health.liveRuns.length > 0 && !health.waiting;
  return (
    <div className="min-w-0">
      <div className={cn(!busy && "mb-1.5", "flex items-baseline justify-between gap-3 text-xs")}>
        <span className="min-w-0 truncate text-muted-foreground" title={detail}>{detail ?? ""}</span>
        <span className={cn(busy && "inline-flex items-center gap-1.5", "shrink-0 whitespace-nowrap font-semibold tabular-nums", STATUS_TEXT[tone])}>
          {busy ? <RunBusyDot /> : null}
          {word}
        </span>
      </div>
      {busy ? null : <RecentRunsBar outcomes={health.recentOutcomes} running={false} label={`${row.flow.name} recent runs`} />}
    </div>
  );
}

function FlowListRow({
  row,
  now,
  busyIds,
  projectsEnabled,
  isStarting,
  onRun,
  onEdit,
  onOpen,
  onSetTriggers,
  onShowFiles,
  onDelete,
  isDeleting,
}: { row: Row } & RowHandlers) {
  const { flow, health } = row;
  const starting = isStarting(flow);
  // A flow with no accepted build has nothing to start; say so rather than
  // let Run end in a refusal.
  const cannotRun = health.needsBuild;
  const triggerBusy = flow.triggers.some((t) => busyIds.has(t.subscriptionId));
  const shapeWord = flow.shape === "agent" ? "Agent flow" : flow.shape === "llm-stepped" ? "Runs in its chat" : null;
  const subline = [shapeWord, flow.description || `${flow.workspaceName} · ${flow.path.split(/[\\/]/).slice(-2, -1)[0] ?? ""}`]
    .filter(Boolean)
    .join(" · ");
  const actions: RowAction[] = [
    { key: "open", label: "Open", icon: SquareArrowOutUpRight, onSelect: () => onOpen(row) },
    { key: "runs", label: "Runs", icon: History, onSelect: () => onOpen(row, "runs") },
    {
      key: "run",
      label: starting ? "Starting…" : "Run",
      icon: Play,
      disabled: starting || cannotRun,
      hint: cannotRun ? "Not accepted yet" : undefined,
      separatorBefore: true,
      onSelect: () => onRun(row),
    },
    { key: "edit", label: "Edit flow", icon: Pencil, onSelect: () => onEdit(row) },
  ];
  if (flow.triggers.length > 0) {
    actions.push(health.triggersOn > 0
      ? { key: "triggers-off", label: "Turn triggers off", icon: Pause, disabled: triggerBusy, onSelect: () => onSetTriggers(row, "disabled") }
      : { key: "triggers-on", label: "Turn triggers on", icon: Play, disabled: triggerBusy, onSelect: () => onSetTriggers(row, "active") });
  }
  actions.push({ key: "files", label: "Show in Files", icon: FolderOpen, separatorBefore: true, onSelect: () => onShowFiles(row) });
  if (projectsEnabled) actions.push({ key: "projects", label: "Projects", icon: Users, onSelect: () => onOpen(row, "projects") });
  // A live run is the operator's to stop first; the runtime refuses it too.
  const deleting = isDeleting(flow);
  const live = health.liveRuns.length > 0;
  actions.push({
    key: "delete",
    label: deleting ? "Deleting…" : "Delete flow",
    icon: Trash2,
    destructive: true,
    separatorBefore: true,
    disabled: deleting || live,
    hint: live ? "Stop its runs first" : undefined,
    // Guarded here too: the shared menu passes clicks on a disabled item.
    onSelect: () => { if (!deleting && !live) onDelete(row); },
  });

  return (
    <RowActionsContextMenu items={actions}>
      <li
        data-flow-row={flowKey(flow)}
        className={cn(GRID, RUN_TABLE_ROW_HOVER, "relative border-t border-border px-4 py-3 transition-colors")}
      >
        <div className="col-start-1 row-start-1">
          <FlowStatusGlyph health={health} />
        </div>
        <div className="col-start-2 row-start-1 min-w-0">
          <Link
            to={flowPageHref(flow)}
            className={cn(
              "block truncate text-sm font-semibold after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
              health.group === "off" ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {flow.name}
          </Link>
          <div className="mt-0.5 truncate text-xs text-muted-foreground" title={subline}>{subline}</div>
        </div>
        <div className="col-span-3 row-start-2 min-w-0 md:col-span-1 md:col-start-3 md:row-start-1">
          <StartsCell flow={flow} health={health} now={now} />
        </div>
        <div className="col-span-3 row-start-3 min-w-0 md:col-span-1 md:col-start-4 md:row-start-1">
          <LastRunsCell row={row} now={now} />
        </div>
        <div className="relative z-10 col-start-3 row-start-1 flex items-center justify-end gap-0.5 md:col-start-5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
            disabled={starting || cannotRun}
            onClick={() => onRun(row)}
            aria-label={`Run ${flow.name}`}
            title={cannotRun ? "Not accepted yet: compile it in its editing chat first" : "Run"}
          >
            {starting ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : <Play aria-hidden className="h-3.5 w-3.5" />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="hidden h-8 w-8 text-muted-foreground hover:text-foreground md:inline-flex"
            onClick={() => onEdit(row)}
            aria-label={`Edit ${flow.name}`}
            title="Edit flow"
          >
            <Pencil aria-hidden className="h-3.5 w-3.5" />
          </Button>
          <RowActionsDropdown
            items={actions}
            ariaLabel={`Actions for ${flow.name}`}
            contentClassName="w-52"
            triggerClassName="inline-flex h-8 w-8 items-center justify-center"
          />
        </div>
      </li>
    </RowActionsContextMenu>
  );
}
