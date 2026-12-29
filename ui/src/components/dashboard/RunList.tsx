import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChevronDown, Loader2, Zap } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useJobsApi } from "@/gateway/jobsApi";
import type { AutomationsFeed, AutomationsFeedScope } from "@/hooks/useAutomationsFeed";
import { useSharedDashboardData } from "./board/DashboardDataProvider";
import { useActiveAgentConversations } from "@/hooks/useActiveAgentConversations";
import { useRecentRuns } from "@/hooks/useRecentRuns";
import { formatRelative, formatRuntime } from "@/lib/automations";
import { cn } from "@/lib/utils";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import {
  compareLiveRuns,
  historySummary,
  isDashboardAgentSession,
  liveRunFromCard,
  liveRunFromConversation,
  queuedRunFromWaiter,
  viewFinishedRun,
  viewLiveRun,
  type FinishedRun,
  type LiveRun,
  type RunKind,
} from "./run-rows";
import { RunRow, RunTable, RunTableEmpty, RunTableGroup } from "./RunTable";

type StatusFilter = "all" | "active" | "completed" | "failed";
type KindFilter = "all" | RunKind;

const STATUS_OPTIONS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: "active", label: "Active" },
  { value: "completed", label: "Completed" },
  { value: "failed", label: "Failed" },
];
const KIND_OPTIONS: Array<{ value: KindFilter; label: string }> = [
  { value: "all", label: "All kinds" },
  { value: "agent", label: "Agents" },
  { value: "job", label: "Jobs" },
  { value: "flow", label: "Flows" },
  { value: "cron", label: "Scheduled" },
];
const FIRST_FINISHED = 10;

function oneOf<T extends string>(options: Array<{ value: T }>, raw: string | null): T {
  return options.find((option) => option.value === raw)?.value ?? options[0].value;
}

/** Completed is what ended well; Failed holds what failed and what was stopped, as the jobs views do. */
function finishedMatches(run: FinishedRun, status: StatusFilter): boolean {
  if (status === "completed") return run.outcome === "done" || run.outcome === "skipped";
  if (status === "failed") return run.outcome === "failed" || run.outcome === "stopped";
  return status === "all";
}

/** A clock that ticks each second while something on screen is running, else each minute. */
function useTickingNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ticking ? 1000 : 60_000);
    return () => clearInterval(id);
  }, [ticking]);
  return now;
}

function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * One list of the instance's work: what is running now at the top (agents at
 * work, jobs, flows, scheduled tasks; waiting on the operator first, the turn
 * queue last), then the jobs, flows and scheduled runs that finished in the
 * last 24 hours, newest first. Every row is the same `RunRow`. Running
 * automations come from the dashboard's shared feed, agents and the queue from
 * the Active agents page's source, and the history from `useRecentRuns`.
 */
export function RunList({
  feed,
  scope,
}: {
  feed: AutomationsFeed;
  scope: AutomationsFeedScope & { refreshKey?: string };
}) {
  const shared = useSharedDashboardData();
  if (shared) {
    return <RunListInner feed={feed} scope={scope} agents={shared.activeAgents} recent={shared.recentRuns} />;
  }
  return <RunListStandalone feed={feed} scope={scope} />;
}

function RunListStandalone({
  feed,
  scope,
}: {
  feed: AutomationsFeed;
  scope: AutomationsFeedScope & { refreshKey?: string };
}) {
  const agents = useActiveAgentConversations();
  const recent = useRecentRuns(scope);
  return <RunListInner feed={feed} scope={scope} agents={agents} recent={recent} />;
}

function RunListInner({
  feed,
  scope,
  agents,
  recent,
}: {
  feed: AutomationsFeed;
  scope: AutomationsFeedScope & { refreshKey?: string };
  agents: ReturnType<typeof useActiveAgentConversations>;
  recent: ReturnType<typeof useRecentRuns>;
}) {
  const { data: agentsData } = useAgentsMonitor();
  const api = useJobsApi();
  // Filters live in the URL, so a status card or an old Active page link can
  // open the list already filtered (`/dashboard?status=failed`).
  const [params, setParams] = useSearchParams();
  const status = oneOf(STATUS_OPTIONS, params.get("status"));
  const kind = oneOf(KIND_OPTIONS, params.get("kind"));
  const setFilter = (key: "status" | "kind", value: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value === "all") next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  };
  const [expanded, setExpanded] = useState(false);
  const [stoppingJobId, setStoppingJobId] = useState<string | null>(null);

  const agentMap = useMemo(() => {
    const map = new Map<string, AgentEntry>();
    for (const agent of agentsData?.agents ?? []) map.set(agent.id, agent);
    return map;
  }, [agentsData]);

  const live = useMemo(() => {
    if (!scope.ready) return [];
    const projectId = scope.projectId;
    const inScope = (scopeId: string | undefined) => !projectId || !scopeId || scopeId === projectId;
    const fromFeed = feed.cards.map(liveRunFromCard).filter((run): run is LiveRun => run != null);
    const fromAgents = agents.conversations
      .filter((conversation) => isDashboardAgentSession(conversation.sessionKey) && inScope(conversation.projectId))
      .map((conversation) => liveRunFromConversation(conversation, agentMap.get(conversation.agentId)));
    const queued = (agents.queue?.waiting ?? [])
      .map((waiter) => queuedRunFromWaiter(waiter, agents.queue?.holds))
      .filter((run): run is LiveRun => run != null);
    return [...fromFeed, ...fromAgents, ...queued].sort(compareLiveRuns);
  }, [agentMap, agents.conversations, agents.queue, feed.cards, scope.projectId, scope.ready]);
  const finished = recent.runs;

  const now = useTickingNow(live.some((run) => run.phase === "running"));
  const ofKind = <T extends { kind: RunKind }>(rows: T[], value: KindFilter) =>
    value === "all" ? rows : rows.filter((row) => row.kind === value);
  const countFor = (statusValue: StatusFilter, kindValue: KindFilter) =>
    (statusValue === "all" || statusValue === "active" ? ofKind(live, kindValue).length : 0)
    + ofKind(finished, kindValue).filter((run) => statusValue === "all" || finishedMatches(run, statusValue)).length;
  const showLive = status === "all" || status === "active";
  const showFinished = status !== "active";
  const shownLive = showLive ? ofKind(live, kind) : [];
  const filteredFinished = showFinished
    ? ofKind(finished, kind).filter((run) => status === "all" || finishedMatches(run, status))
    : [];
  const shownFinished = expanded ? filteredFinished : filteredFinished.slice(0, FIRST_FINISHED);
  const hiddenFinished = filteredFinished.length - shownFinished.length;

  const running = live.filter((run) => run.phase !== "queued").length;
  const queued = live.length - running;
  const summary = historySummary(finished);
  const liveLoading = (feed.loading || agents.loading) && live.length === 0;

  const stop = async (run: LiveRun) => {
    if (!run.stop) return;
    if (run.stop.kind === "agent") {
      const sessionKey = run.stop.sessionKey;
      const conversation = agents.conversations.find((item) => item.sessionKey === sessionKey);
      if (conversation) await agents.stopConversation(conversation);
      return;
    }
    const jobId = run.stop.jobId;
    // The same confirm as the job's own page: stopping interrupts running
    // agents, and saying it is reversible stops the operator hesitating.
    const confirmed = window.confirm(`Stop job "${run.title}"?\n\nThe coordinator and its workers are asked to stop, so anything mid-turn may take a moment to wind down.\n\nNothing is deleted: the runs, tasks and workspace stay exactly as they are, and you can resume the job afterwards.`);
    if (!confirmed) return;
    setStoppingJobId(jobId);
    try {
      const result = await api.cancelJob(jobId, "Stopped from the dashboard by the operator");
      if (result.ok) {
        toast.success("Stopping the job", { description: "The workers stop as they reach a safe point. You can resume it whenever you like." });
      } else {
        const failed = result as { ok: false; error: string; message?: string };
        toast.error("Couldn't stop the job", { description: failed.message ?? failed.error });
      }
    } catch (err) {
      toast.error("Couldn't stop the job", { description: err instanceof Error ? err.message : String(err) });
    } finally {
      setStoppingJobId(null);
    }
  };

  const liveRows = shownLive.map((run) => {
    const stoppable = run.stop != null && run.phase !== "queued";
    const stopping = run.stop?.kind === "agent"
      ? agents.stoppingSessionKey === run.stop.sessionKey
      : run.stop?.kind === "job" && stoppingJobId === run.stop.jobId;
    return (
      <RunRow
        key={run.id}
        kind={run.kind}
        title={run.title}
        href={run.href}
        agentId={run.agentId}
        agent={run.agentId ? agentMap.get(run.agentId) : undefined}
        view={viewLiveRun(run, now)}
        time={run.phase === "queued" || run.startedAtMs == null ? "–" : formatRuntime(Math.max(0, now - run.startedAtMs))}
        when={run.startedAtMs == null ? "" : formatRelative(run.startedAtMs, now)}
        whenTitle={run.startedAtMs == null ? undefined : clockTime(run.startedAtMs)}
        onStop={stoppable ? () => void stop(run) : undefined}
        stopping={stopping}
      />
    );
  });

  const finishedRows = shownFinished.map((run) => (
    <RunRow
      key={run.id}
      kind={run.kind}
      title={run.title}
      href={run.href}
      agentId={run.agentId}
      agent={run.agentId ? agentMap.get(run.agentId) : undefined}
      view={viewFinishedRun(run)}
      time={run.durationMs == null ? "–" : `${run.repeats ? "avg " : ""}${formatRuntime(run.durationMs)}`}
      when={formatRelative(run.endedAtMs, now)}
      whenTitle={clockTime(run.endedAtMs)}
    />
  ));

  const footer = hiddenFinished > 0 || (expanded && filteredFinished.length > FIRST_FINISHED) ? (
    <div className="flex justify-center border-t border-border">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="my-1 h-8 text-xs text-muted-foreground"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? "Show fewer" : `Show ${hiddenFinished} more`}
        <ChevronDown aria-hidden className={cn("h-3.5 w-3.5 transition-transform motion-reduce:transition-none", expanded && "rotate-180")} />
      </Button>
    </div>
  ) : null;

  return (
    <section
      aria-labelledby="dashboard-runs-heading"
      className="w-full [container-type:inline-size] [container-name:dashboard-runs]"
    >
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 px-1">
        <h2 id="dashboard-runs-heading" className="flex items-center gap-2 text-base font-semibold text-foreground">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-icon/10">
            <Zap aria-hidden className="h-4 w-4 text-brand-icon" />
          </span>
          Running and recent
        </h2>
        <div className="flex w-full flex-wrap items-center gap-2 [@container_dashboard-runs_(min-width:34rem)]:ml-auto [@container_dashboard-runs_(min-width:34rem)]:w-auto">
          <Select value={status} onValueChange={(value) => setFilter("status", value)}>
            <SelectTrigger
              aria-label="Status"
              className="h-8 min-w-[8.5rem] flex-1 text-xs [@container_dashboard-runs_(min-width:34rem)]:w-[9.5rem] [@container_dashboard-runs_(min-width:34rem)]:flex-none"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUS_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value} className="text-xs">
                  {option.label}
                  <span className="ml-1.5 tabular-nums text-muted-foreground">{countFor(option.value, kind)}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={kind} onValueChange={(value) => setFilter("kind", value)}>
            <SelectTrigger
              aria-label="Kind"
              className="h-8 min-w-[8.5rem] flex-1 text-xs [@container_dashboard-runs_(min-width:34rem)]:w-[9.5rem] [@container_dashboard-runs_(min-width:34rem)]:flex-none"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KIND_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value} className="text-xs">
                  {option.label}
                  <span className="ml-1.5 tabular-nums text-muted-foreground">{countFor(status, option.value)}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {/* No column headings (operator, 2026-10-13): "Running now" heads the table. */}
      <RunTable label="Running and recent" footer={footer}>
        {showLive ? (
          <>
            <RunTableGroup
              label="Running now"
              meta={live.length > 0 ? `${running} running${queued ? ` · ${queued} queued` : ""}` : undefined}
            />
            {liveLoading ? (
              <RunTableEmpty compact>
                <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
                Loading
              </RunTableEmpty>
            ) : liveRows.length > 0 ? liveRows : (
              <RunTableEmpty compact>{live.length === 0 ? "Nothing is running right now." : "Nothing of this kind is running."}</RunTableEmpty>
            )}
          </>
        ) : null}
        {showFinished ? (
          <>
            <RunTableGroup
              label="Last 24 hours"
              meta={summary.total > 0 ? (
                <>
                  {recent.capped
                    ? recent.totalAvailable != null && recent.totalAvailable > summary.total
                      ? `${summary.total.toLocaleString()} most recent of ${recent.totalAvailable.toLocaleString()}`
                      : `${summary.total.toLocaleString()}+ ${summary.total === 1 ? "run" : "runs"}`
                    : `${summary.total} ${summary.total === 1 ? "run" : "runs"}`}
                  {" · "}<span className="font-semibold text-[hsl(var(--tone-success-fg))]">{summary.done} done</span>
                  {summary.failed ? <>{" · "}<span className="font-semibold text-destructive">{summary.failed} failed</span></> : null}
                  {summary.stopped ? ` · ${summary.stopped} stopped` : ""}
                </>
              ) : undefined}
            />
            {recent.loading ? (
              <RunTableEmpty compact>
                <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
                Loading
              </RunTableEmpty>
            ) : finishedRows.length > 0 ? finishedRows : (
              <RunTableEmpty compact>
                {finished.length === 0 ? "Nothing finished in the last 24 hours." : "Nothing matches these filters in the last 24 hours."}
              </RunTableEmpty>
            )}
          </>
        ) : null}
      </RunTable>
    </section>
  );
}

export default RunList;
