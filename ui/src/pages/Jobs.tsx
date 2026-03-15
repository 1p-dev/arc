import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ListChecks, RefreshCw, Sparkles } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import PageShell from "@/components/PageShell";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useJobActivities, useJobDetail, useJobsApi, type RichChatMessage, type Run, type Task } from "@/gateway/jobsApi";
import JobTaskBoard from "@/components/JobTaskBoard";
import JobDotsMenu from "@/components/JobDotsMenu";
import JobWorkspacePanel from "@/components/JobWorkspacePanel";
import PlanReview from "@/components/PlanReview";
import TaskDetail from "@/components/TaskDetail";
import MessageFeed from "@/components/MessageFeed";
import ActivityTimeline from "@/components/ActivityTimeline";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useSetPageSubtitle } from "@/contexts/PageSubtitleContext";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";

const tabs = ["Tasks", "Plan", "Coordinator", "Files", "Messages", "Activity"] as const;
type Tab = (typeof tabs)[number];

const runPriority: Record<"planned" | "pending" | "active" | "done" | "failed", number> = {
  active: 5,
  pending: 4,
  planned: 3,
  done: 2,
  failed: 1,
};

function isStartedRun(status: Run["status"]): boolean {
  return status === "active" || status === "done" || status === "failed";
}

function inferRunSessionKey(coordinatorAgentId: string, jobId: string, runId: string): string {
  return `agent:${coordinatorAgentId}:subagent:job-${jobId}-${runId}`;
}


export default function Jobs() {
  const { jobId: routeJobId } = useParams<{ jobId: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const api = useJobsApi();

  const tabParam = searchParams.get("tab");
  const [activeTab, setActiveTab] = useState<Tab>("Tasks");
  const [reviewTask, setReviewTask] = useState<Task | null>(null);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [planningBusy, setPlanningBusy] = useState(false);
  const [selectedCoordinatorSourceKey, setSelectedCoordinatorSourceKey] = useState<string | null>(null);
  const [resolvedCoordinatorSessionKey, setResolvedCoordinatorSessionKey] = useState<string | null>(null);
  const [coordinatorMessages, setCoordinatorMessages] = useState<RichChatMessage[]>([]);
  const [coordinatorResolving, setCoordinatorResolving] = useState(false);
  const [coordinatorLoadingHistory, setCoordinatorLoadingHistory] = useState(false);
  const [coordinatorSessionUsability, setCoordinatorSessionUsability] = useState<Record<string, boolean>>({});
  const [coordinatorRuntimeNonce, setCoordinatorRuntimeNonce] = useState(0);
  const [startingRunId, setStartingRunId] = useState<string | null>(null);
  const [planContent, setPlanContent] = useState<string | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const pageScrollRef = useRef<HTMLDivElement>(null);

  const setPageSubtitle = useSetPageSubtitle(`/jobs/${routeJobId ?? ""}`);
  const { job, tasks, messages, runs, refresh } = useJobDetail(routeJobId ?? null);
  const { activities } = useJobActivities(routeJobId ?? null);
  const { data: agentsData } = useAgentsMonitor();
  const agentMap = useMemo(() => {
    const map = new Map<string, AgentEntry>();
    for (const agent of agentsData?.agents ?? []) map.set(agent.id, agent);
    return map;
  }, [agentsData]);

  // Push job title into the Layout header subtitle
  useEffect(() => {
    if (job) setPageSubtitle(job.title);
  }, [job, setPageSubtitle]);

  // Fetch plan.md from workspace when Plan tab is active
  useEffect(() => {
    if (activeTab !== "Plan" || !job) return;
    const ws = job.workspaces?.[0];
    if (!ws) { setPlanContent(null); return; }

    setPlanLoading(true);

    const download = ws.workspaceId
      ? api.downloadNamedWorkspaceFile(ws.workspaceId, ws.path ? `${ws.path}/plan.md` : "plan.md")
      : api.downloadWorkspaceFile(job.id, "plan.md");

    download
      .then((result) => {
        const bytes = Uint8Array.from(atob(result.contentBase64), (c) => c.charCodeAt(0));
        setPlanContent(new TextDecoder().decode(bytes));
      })
      .catch(() => setPlanContent(null))
      .finally(() => setPlanLoading(false));
  }, [activeTab, api, job?.id, job?.planUpdatedAt]);

  // Reset coordinator state when switching jobs so stale messages don't linger
  useEffect(() => {
    setSelectedCoordinatorSourceKey(null);
    setResolvedCoordinatorSessionKey(null);
    setCoordinatorMessages([]);
    setCoordinatorSessionUsability({});
    setCoordinatorRuntimeNonce((n) => n + 1);
  }, [routeJobId]);

  // Redirect to selector if no jobId in route
  useEffect(() => {
    if (!routeJobId) navigate("/jobs", { replace: true });
  }, [routeJobId, navigate]);

  // Tab persistence: URL param > localStorage > default "Tasks"
  useEffect(() => {
    if (tabParam) {
      const requestedTab = tabs.find((tab) => tab.toLowerCase() === tabParam.toLowerCase());
      if (requestedTab) {
        setActiveTab(requestedTab);
        return;
      }
    }

    if (routeJobId) {
      const stored = localStorage.getItem(`oc:jobs:tab:${routeJobId}`);
      if (stored) {
        const match = tabs.find((tab) => tab === stored);
        if (match) {
          setActiveTab(match);
          return;
        }
      }
    }

    setActiveTab("Tasks");
    if (tabParam) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete("tab");
        return next;
      }, { replace: true });
    }
  }, [tabParam, routeJobId, setSearchParams]);

  const selectTab = (nextTab: Tab) => {
    setActiveTab(nextTab);
    if (routeJobId) {
      localStorage.setItem(`oc:jobs:tab:${routeJobId}`, nextTab);
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextTab === "Tasks") next.delete("tab");
      else next.set("tab", nextTab);
      return next;
    }, { replace: true });
  };

  const runCounts = runs.reduce(
    (acc, run) => {
      acc[run.status] += 1;
      return acc;
    },
    { planned: 0, pending: 0, active: 0, done: 0, failed: 0 },
  );

  type CoordinatorSessionEntry = {
    key: string;
    source: string;
    runId?: string;
    runStatus?: Run["status"];
    runInstruction?: string;
    inferred?: boolean;
  };

  const coordinatorSessions = useMemo<CoordinatorSessionEntry[]>(() => {
    if (!job) return [];

    const entries: CoordinatorSessionEntry[] = [];
    const coordinatorKey = job.team.coordinator.sessionKey?.trim();
    if (coordinatorKey) {
      entries.push({
        key: coordinatorKey,
        source: "Coordinator (job record)",
      });
    }

    const sortedRuns = [...runs].sort(
      (a, b) => (runPriority[b.status] - runPriority[a.status]) || b.order - a.order,
    );
    for (const run of sortedRuns) {
      const persisted = run.coordinatorSessionKey?.trim();
      const key = persisted || (isStartedRun(run.status) ? inferRunSessionKey(job.team.coordinator.agentId, job.id, run.id) : "");
      if (!key) continue;
      entries.push({
        key,
        source: `Run ${run.order + 1}`,
        runId: run.id,
        runStatus: run.status,
        runInstruction: run.instruction,
        inferred: !persisted,
      });
    }

    const seen = new Set<string>();
    return entries.filter((entry) => {
      if (seen.has(entry.key)) return false;
      seen.add(entry.key);
      return true;
    });
  }, [job, runs]);

  const coordinatorSessionSignature = useMemo(
    () => coordinatorSessions.map((entry) => entry.key).join("|"),
    [coordinatorSessions],
  );
  const coordinatorSessionKeyList = useMemo(
    () => (coordinatorSessionSignature ? coordinatorSessionSignature.split("|") : []),
    [coordinatorSessionSignature],
  );

  useEffect(() => {
    const knownKeys = new Set(coordinatorSessions.map((entry) => entry.key));
    setCoordinatorSessionUsability((previous) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(previous)) {
        if (!knownKeys.has(key)) {
          changed = true;
          continue;
        }
        next[key] = value;
      }
      return changed ? next : previous;
    });
  }, [coordinatorSessions]);

  useEffect(() => {
    const available = coordinatorSessionKeyList;
    if (available.length === 0) {
      setSelectedCoordinatorSourceKey(null);
      setResolvedCoordinatorSessionKey(null);
      setCoordinatorMessages([]);
      return;
    }
    if (!selectedCoordinatorSourceKey || !available.includes(selectedCoordinatorSourceKey)) {
      setSelectedCoordinatorSourceKey(available[0]);
    }
  }, [coordinatorSessionKeyList, selectedCoordinatorSourceKey]);

  useEffect(() => {
    if (activeTab !== "Coordinator") return;
    if (!selectedCoordinatorSourceKey) {
      setResolvedCoordinatorSessionKey(null);
      setCoordinatorMessages([]);
      return;
    }

    let cancelled = false;
    setCoordinatorResolving(true);
    setCoordinatorLoadingHistory(true);
    setResolvedCoordinatorSessionKey(null);
    setCoordinatorMessages([]);

    (async () => {
      if (cancelled) return;

      const orderedKeys = [
        selectedCoordinatorSourceKey,
        ...coordinatorSessionKeyList.filter((key) => key !== selectedCoordinatorSourceKey),
      ];

      let firstResolved: { sourceKey: string; resolvedKey: string; history: RichChatMessage[] } | null = null;
      let firstWithMessages: { sourceKey: string; resolvedKey: string; history: RichChatMessage[] } | null = null;
      let firstAny: { sourceKey: string; resolvedKey: string; history: RichChatMessage[] } | null = null;
      const usabilityUpdates: Record<string, boolean> = {};

      for (const sourceKey of orderedKeys) {
        try {
          const resolvedFromGateway = await api.resolveSessionKey(sourceKey);
          const resolved = resolvedFromGateway ?? sourceKey;
          const history = await api.getChatHistory(resolved);
          const usable = Boolean(resolvedFromGateway) || history.length > 0;
          const candidate = {
            sourceKey,
            resolvedKey: resolved,
            history,
          };

          usabilityUpdates[sourceKey] = usable;
          if (!firstAny) {
            firstAny = candidate;
          }
          if (usable && !firstResolved) {
            firstResolved = candidate;
          }
          if (history.length > 0 && !firstWithMessages) {
            firstWithMessages = candidate;
          }
        } catch {
          usabilityUpdates[sourceKey] = false;
          if (!firstAny) {
            firstAny = {
              sourceKey,
              resolvedKey: sourceKey,
              history: [],
            };
          }
        }
      }

      if (cancelled) return;
      if (Object.keys(usabilityUpdates).length > 0) {
        setCoordinatorSessionUsability((previous) => {
          let changed = false;
          const next = { ...previous };
          for (const [key, value] of Object.entries(usabilityUpdates)) {
            if (next[key] !== value) {
              next[key] = value;
              changed = true;
            }
          }
          return changed ? next : previous;
        });
      }

      const fallback = firstResolved ?? firstWithMessages ?? firstAny;
      if (!fallback) {
        setResolvedCoordinatorSessionKey(null);
        setCoordinatorMessages([]);
        return;
      }

      if (fallback.sourceKey !== selectedCoordinatorSourceKey) {
        setSelectedCoordinatorSourceKey(fallback.sourceKey);
      }
      setResolvedCoordinatorSessionKey(fallback.resolvedKey);
      setCoordinatorMessages(fallback.history);
      setCoordinatorRuntimeNonce((value) => value + 1);
    })()
      .catch(() => {
        if (cancelled) return;
        setResolvedCoordinatorSessionKey(null);
        setCoordinatorMessages([]);
      })
      .finally(() => {
        if (cancelled) return;
        setCoordinatorResolving(false);
        setCoordinatorLoadingHistory(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeTab, api, coordinatorSessionKeyList, selectedCoordinatorSourceKey]);

  const startPlanning = async () => {
    if (!job) return;
    setPlanningBusy(true);
    try {
      const res = await api.startPlanning(job.id);
      if (!res.ok) return;
      const payload = res.payload as { sessionKey: string };
      const resolvedSessionKey = (await api.resolveSessionKey(payload.sessionKey)) ?? payload.sessionKey;
      navigate(`/?session=${encodeURIComponent(resolvedSessionKey)}`);
    } finally {
      setPlanningBusy(false);
    }
  };

  const startRun = async (runId: string) => {
    if (!job) return;
    setStartingRunId(runId);
    try {
      const res = await api.startRun(job.id, runId);
      if (!res.ok) return;
      const payload = res.payload as { sessionKey: string };
      const resolvedSessionKey = (await api.resolveSessionKey(payload.sessionKey)) ?? payload.sessionKey;
      navigate(`/?session=${encodeURIComponent(resolvedSessionKey)}`);
      refresh();
    } finally {
      setStartingRunId(null);
    }
  };

  const visibleTabs = useMemo(() => {
    if (!job) return [...tabs];
    return tabs.filter((tab) => tab !== "Plan" || Boolean(job.planUpdatedAt));
  }, [job?.planUpdatedAt]);

  if (!job) {
    return (
      <PageShell>
        <div className="space-y-5">
          {/* Tab bar skeleton */}
          <div className="flex items-center gap-1 border-b border-border pb-px">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-5 w-16 mx-2 my-2.5" />
            ))}
          </div>
          {/* Task board skeleton */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {Array.from({ length: 3 }).map((_, col) => (
              <div key={col} className="space-y-3">
                <Skeleton className="h-4 w-20" />
                <div className="bg-card rounded-xl border border-border p-3 space-y-3">
                  {Array.from({ length: col === 0 ? 3 : 2 }).map((_, i) => (
                    <div key={i} className="space-y-2 p-3 rounded-lg border border-border">
                      <Skeleton className="h-4 w-3/4" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </PageShell>
    );
  }

  const stickyHeader = (
      <div className="flex items-center border-b border-border bg-card px-4 overflow-x-auto scrollbar-none">
        {visibleTabs.map((tab) => {
          const isActive = activeTab === tab;
          const count = tab === "Tasks" ? tasks.length : tab === "Messages" ? messages.length : tab === "Activity" ? activities.length : null;
          return (
            <button
              key={tab}
              onClick={() => selectTab(tab)}
              className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                isActive
                  ? "border-primary text-primary"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab}
              {count != null && (
                <span className={`text-[11px] px-1.5 py-px rounded-full font-medium ${
                  isActive ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"
                }`}>
                  {count}
                </span>
              )}
            </button>
          );
        })}
        <div className="flex items-center gap-2 ml-auto shrink-0 pb-px">
          {job.team.coordinator.mode === "delegate" && (
            <span className="text-[11px] px-1.5 py-0.5 rounded bg-info/20 text-info font-medium">delegate</span>
          )}
          {job.status === "completed" && (
            <span className="text-[11px] px-1.5 py-0.5 rounded bg-success/15 text-success font-medium">completed</span>
          )}
          {job.status === "archived" && (
            <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">archived</span>
          )}
          {job.agents && job.agents.length > 0 && (
            <div className="flex items-center -space-x-2">
              {job.agents.slice(0, 5).map((id) => {
                const agent = agentMap.get(id);
                const avatarUrl = agent?.identity?.avatarUrl;
                const emoji = agent?.identity?.emoji;
                const initial = (agent?.name ?? id)[0]?.toUpperCase() ?? "?";
                return (
                  <button
                    key={id}
                    className="w-8 h-8 rounded-full border-2 border-card bg-muted flex items-center justify-center overflow-hidden hover:ring-2 hover:ring-primary/40 hover:z-10 transition-all"
                    title={agent?.name ?? id}
                    onClick={() => navigate(`/agents/${id}`)}
                  >
                    {avatarUrl ? (
                      <img src={avatarUrl} alt={id} className="w-full h-full object-cover" />
                    ) : emoji ? (
                      <span className="text-sm leading-none">{emoji}</span>
                    ) : (
                      <span className="text-[10px] font-semibold text-muted-foreground leading-none">{initial}</span>
                    )}
                  </button>
                );
              })}
              {job.agents.length > 5 && (
                <div className="w-8 h-8 rounded-full border-2 border-card bg-muted flex items-center justify-center">
                  <span className="text-[10px] font-semibold text-muted-foreground">+{job.agents.length - 5}</span>
                </div>
              )}
            </div>
          )}
          {(job.team.config.requirePlanning || !job.planUpdatedAt) && (
            <button
              onClick={startPlanning}
              disabled={planningBusy}
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-border bg-card hover:bg-accent text-xs text-muted-foreground transition-colors disabled:opacity-60"
              title="Start planning with coordinator"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{planningBusy ? "Starting..." : "Plan"}</span>
            </button>
          )}
          <button
            onClick={refresh}
            className="inline-flex items-center justify-center w-7 h-7 rounded-md border border-border bg-card hover:bg-accent text-muted-foreground transition-colors"
            title="Refresh"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
          <JobDotsMenu
            job={job}
            onDelete={async () => {
              const confirmed = window.confirm(`Delete job "${job.title}"?\n\nThis removes the job and all its tasks, runs, messages, and activity.`);
              if (!confirmed) return;
              const ok = await api.deleteJob(job.id);
              if (ok) {
                navigate("/jobs");
              }
            }}
          />
        </div>
      </div>
  );

  const coordinatorContent = (() => {
    if (coordinatorSessions.length === 0) {
      return (
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          No coordinator session is available yet. Start planning or start a run to create one.
        </div>
      );
    }

    if (coordinatorResolving) {
      return (
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          Resolving coordinator session...
        </div>
      );
    }

    if (coordinatorLoadingHistory) {
      return (
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          Loading coordinator chat...
        </div>
      );
    }

    if (!resolvedCoordinatorSessionKey) {
      return (
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          No coordinator session selected.
        </div>
      );
    }

    return (
      <ChatArtifactWorkspace
        key={`coordinator-${resolvedCoordinatorSessionKey}-${coordinatorRuntimeNonce}`}
        agentName={parseAgentIdFromKey(resolvedCoordinatorSessionKey) ?? job.team.coordinator.agentId}
        sessionKey={resolvedCoordinatorSessionKey}
        initialMessages={coordinatorMessages}
        placeholder={`Ask ${job.team.coordinator.agentId}...`}
        jobId={job.id}
        workspaces={job.workspaces}
        composerExtra={
          coordinatorSessions.length > 1 ? (
            <select
              value={selectedCoordinatorSourceKey ?? ""}
              onChange={(event) => setSelectedCoordinatorSourceKey(event.target.value)}
              className="h-7 rounded-md border border-border bg-card px-1.5 text-[11px] text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              {coordinatorSessions.map((entry) => (
                <option key={entry.key} value={entry.key}>
                  {entry.source}
                  {entry.runStatus ? ` (${entry.runStatus})` : ""}
                  {entry.inferred ? " (inferred)" : ""}
                  {coordinatorSessionUsability[entry.key] === false ? " [stale]" : ""}
                </option>
              ))}
            </select>
          ) : undefined
        }
      />
    );
  })();

  // Coordinator tab: full-height chat layout (no PageShell scroll wrapper)
  if (activeTab === "Coordinator") {
    return (
      <div className="absolute inset-0 flex flex-col">
        {/* Tab bar */}
        <div className="shrink-0 bg-background">
          {stickyHeader}
        </div>
        {/* Chat fills remaining height */}
        <div className="flex-1 min-h-0">
          {coordinatorContent}
        </div>

        {reviewTask && (
          <PlanReview
            task={reviewTask}
            jobId={job.id}
            onClose={() => { setReviewTask(null); refresh(); }}
          />
        )}
        {selectedTask && (
          <TaskDetail
            task={selectedTask}
            jobId={job.id}
            onClose={() => { setSelectedTask(null); refresh(); }}
          />
        )}
      </div>
    );
  }

  return (
    <PageShell stickyHeader={stickyHeader} fullBleedHeader scrollRef={pageScrollRef}>
      <div className="space-y-5">
      {activeTab === "Tasks" && (
        <JobTaskBoard
          tasks={tasks}
          allTasks={tasks}
          runs={runs}
          jobId={job.id}
          agentMap={agentMap}
          startingRunId={startingRunId}
          onStartRun={startRun}
          onReviewPlan={(task) => setReviewTask(task)}
          onSelectTask={(task) => setSelectedTask(task)}
          onRetry={refresh}
          scrollElement={pageScrollRef.current}
        />
      )}

      {activeTab === "Plan" && (
        <div className="rounded-lg border border-border bg-card p-4 space-y-3">
          <div className="flex items-center gap-2">
            <ListChecks className="w-4 h-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold text-foreground">Plan</h3>
            {job.planUpdatedAt && (
              <span className="ml-auto text-[11px] text-muted-foreground">
                Updated {new Date(job.planUpdatedAt).toLocaleString()}
              </span>
            )}
          </div>

          {planLoading ? (
            <p className="text-sm text-muted-foreground">Loading plan...</p>
          ) : planContent ? (
            <div className="prose prose-base dark:prose-invert max-w-none text-foreground prose-headings:text-foreground prose-strong:text-foreground prose-p:my-1 prose-ul:my-1 prose-ol:my-1">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{planContent}</ReactMarkdown>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No plan.md in workspace yet.
            </p>
          )}

          <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
            <div className="rounded-md border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Planned</div>
              <div className="text-sm font-semibold text-foreground">{runCounts.planned}</div>
            </div>
            <div className="rounded-md border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Pending</div>
              <div className="text-sm font-semibold text-warning">{runCounts.pending}</div>
            </div>
            <div className="rounded-md border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Active</div>
              <div className="text-sm font-semibold text-info">{runCounts.active}</div>
            </div>
            <div className="rounded-md border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Done</div>
              <div className="text-sm font-semibold text-success">{runCounts.done}</div>
            </div>
            <div className="rounded-md border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Failed</div>
              <div className="text-sm font-semibold text-destructive">{runCounts.failed}</div>
            </div>
          </div>
        </div>
      )}

      {activeTab === "Files" && (
        <JobWorkspacePanel jobId={job.id} workspaces={job.workspaces} onWorkspacesChanged={refresh} />
      )}

      {activeTab === "Messages" && <MessageFeed messages={messages} scrollElement={pageScrollRef.current} />}

      {activeTab === "Activity" && (
        <div className="rounded-lg border border-border bg-card p-4">
          <ActivityTimeline activities={activities} showTaskId scrollElement={pageScrollRef.current} />
        </div>
      )}
      </div>

      {reviewTask && (
        <PlanReview
          task={reviewTask}
          jobId={job.id}
          onClose={() => {
            setReviewTask(null);
            refresh();
          }}
        />
      )}

      {selectedTask && (
        <TaskDetail
          task={selectedTask}
          jobId={job.id}
          onClose={() => {
            setSelectedTask(null);
            refresh();
          }}
        />
      )}
    </PageShell>
  );
}
