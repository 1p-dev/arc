import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ListChecks, X } from "lucide-react";
import { toast } from "sonner";
import { Skeleton } from "@/components/ui/skeleton";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { useJobActivities, useJobDetail, useJobsApi, type RichChatMessage, type Run, type Task } from "@/gateway/jobsApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { readJobsTab, sweepJobsTabStorage, writeJobsTab } from "@/lib/jobs-tab-storage";
import JobTaskBoard from "@/components/JobTaskBoard";
import JobDotsMenu from "@/components/JobDotsMenu";
import JobWorkspacePanel from "@/components/JobWorkspacePanel";
import { PageWithTabs } from "@/components/panels/PageWithTabs";
import JobTeamPanel from "@/components/JobTeamPanel";
import PlanReview from "@/components/PlanReview";
import TaskDetail from "@/components/TaskDetail";
import MessageFeed from "@/components/MessageFeed";
import ActivityTimeline from "@/components/ActivityTimeline";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useSetPageSubtitle } from "@/contexts/PageSubtitleContext";
import { JobStateBadge } from "@/components/JobStateBadge";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useProject } from "@/contexts/ProjectContext";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";

// Module-level stable reference: passing a fresh `[remarkGfm]` array
// literal to ReactMarkdown every render defeats its internal memoisation
// and causes the whole markdown DOM subtree to rebuild on each parent
// re-render (every job poll = every 10s), which throws away the user's
// scroll position. Hoisting the array out fixes the Plan tab "jumps to
// top every few seconds" bug.
const REACT_MARKDOWN_PLUGINS = [remarkGfm];

const tabs = ["Team", "Tasks", "Plan", "Files", "Messages", "Activity", "Projects"] as const;
type Tab = (typeof tabs)[number];

/** URL slug per tab. Lowercase, web convention. Team is the implicit default. */
const TAB_SLUG: Record<Tab, string> = {
  Team: "team",
  Tasks: "tasks",
  Plan: "plan",
  Files: "files",
  Messages: "messages",
  Activity: "activity",
  Projects: "projects",
};
const SLUG_TO_TAB: Record<string, Tab> = Object.fromEntries(
  (Object.entries(TAB_SLUG) as [Tab, string][]).map(([tab, slug]) => [slug, tab]),
);

const runPriority: Record<"planned" | "pending" | "active" | "done" | "failed", number> = {
  active: 5,
  pending: 4,
  planned: 3,
  done: 2,
  failed: 1,
};


const JOBS_ASSIST_DEF = defineAssist({
  id: "jobs",
  title: "Jobs",
  coverage: {
    level: "partial",
    notes:
      "The assistant can start a job and report on its progress, but the work runs autonomously once " +
      "started -- it does not do the workers' work, and a job that needs the operator's input says so " +
      "on its own.",
  },
  summary:
    "The Jobs area: background multi-agent work -- a coordinator plans, dispatches workers, and reports " +
    "back. The list shows every job and its state; a job opens to its team, tasks, plan, files, " +
    "messages and activity. The assistant can start a job and follow or stop one, and it updates live.",
  skills: ["ui-jobs"],
  panel: {
    title: "Jobs",
    placeholder: "Ask about your jobs…",
    greeting: "I can set a team on a piece of work and report back, or tell you how a running job is doing.",
  },
  prompts: [
    {
      id: "start-job",
      label: "Set a team on something",
      mode: "draft",
      prompt: "Set up some background work for me. I want a team to: ",
    },
    {
      id: "job-status",
      label: "How are my jobs doing?",
      prompt:
        "Walk me through my jobs: which are running, which are stuck or waiting on me, and what each " +
        "one is up to.",
    },
  ],
});

export default function Jobs() {
  useAssistDefinition(JOBS_ASSIST_DEF, "page");
  const { jobId: routeJobId } = useParams<{ jobId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const api = useJobsApi();
  const { enabled: projectsEnabled } = useProject();

  // Tab + optional Team-task deep-link come from the path:
  //   /jobs/<jobId>            -> Team (default)
  //   /jobs/<jobId>/team       -> Team
  //   /jobs/<jobId>/team/<id>  -> Team with worker session auto-selected
  //   /jobs/<jobId>/tasks      -> Tasks  (also: plan, files, messages, activity)
  // Legacy ?tab=<name> URLs still work -- a redirect effect below
  // normalises them into the path form on first load.
  const pathSegments = useMemo(() => {
    if (!routeJobId) return [] as string[];
    const marker = `/jobs/${routeJobId}`;
    const idx = location.pathname.indexOf(marker);
    if (idx < 0) return [];
    const rest = location.pathname.slice(idx + marker.length).replace(/^\/+|\/+$/g, "");
    return rest === "" ? [] : rest.split("/");
  }, [routeJobId, location.pathname]);
  const pathTab: Tab = (pathSegments[0] && SLUG_TO_TAB[pathSegments[0].toLowerCase()]) || "Team";
  const pathTaskId = pathTab === "Team" ? (pathSegments[1] ?? null) : null;
  // Optional 3rd segment disambiguates which session for a task (a task can
  // have several after a coordinator re-spawn): /jobs/<id>/team/<taskId>/<sessionId>.
  const pathSessionId = pathTab === "Team" ? (pathSegments[2] ?? null) : null;

  const tabParam = searchParams.get("tab");
  // URL is the single source of truth for which tab is active. Don't
  // mirror it into local state -- a mirror plus an effect-set-back loop
  // caused the page to flash the previous tab for one frame on every
  // switch, and the Plan content to remount (resetting scroll to the
  // top) on every flash. Just read pathTab directly everywhere.
  const activeTab: Tab = pathTab;
  const [reviewTask, setReviewTask] = useState<Task | null>(null);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [selectedCoordinatorSourceKey, setSelectedCoordinatorSourceKey] = useState<string | null>(null);
  const [resolvedCoordinatorSessionKey, setResolvedCoordinatorSessionKey] = useState<string | null>(null);
  const [coordinatorMessages, setCoordinatorMessages] = useState<RichChatMessage[]>([]);
  const [coordinatorResolving, setCoordinatorResolving] = useState(false);
  const [coordinatorLoadingHistory, setCoordinatorLoadingHistory] = useState(false);
  const [coordinatorSessionUsability, setCoordinatorSessionUsability] = useState<Record<string, boolean>>({});
  const [coordinatorRuntimeNonce, setCoordinatorRuntimeNonce] = useState(0);
  const [startingRunId, setStartingRunId] = useState<string | null>(null);
  const [planContent, setPlanContent] = useState<string | null>(null);

  // Persistent banner dismissal. Keyed on the job id; the stored value is
  // the banner's "version" -- pendingReview.requestedAt or bailedOutAt --
  // so a new occurrence (operator gets re-asked, orchestrator bails again)
  // re-opens the banner automatically. localStorage so it survives reloads
  // for the same operator on the same machine.
  const [bannerDismissedVersion, setBannerDismissedVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!routeJobId) return;
    try {
      setBannerDismissedVersion(localStorage.getItem(`oc:banner-dismissed:${routeJobId}`));
    } catch {
      setBannerDismissedVersion(null);
    }
  }, [routeJobId]);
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

  // Freshest worker-session activity for the header badge (#114): the badge
  // derives from coordinator run freshness alone, so it said "Paused" while
  // the team panel visibly showed a live worker. Poll the newest (preferably
  // active) run's sessions while the job is active and feed the freshest
  // worker lastActiveAt into the badge's derivation.
  const [workerLastActiveAt, setWorkerLastActiveAt] = useState<string | null>(null);
  const badgeRunId = useMemo(() => {
    if (runs.length === 0) return null;
    const sorted = [...runs].sort(
      (a, b) =>
        (Number(b.status === "active") - Number(a.status === "active")) || (b.order - a.order),
    );
    return sorted[0]?.id ?? null;
  }, [runs]);
  const badgeJobId = job?.status === "active" ? job.id : null;
  const workerBadgeGenRef = useRef(0);
  const pollWorkerBadge = useCallback(async () => {
    if (!badgeJobId || !badgeRunId) return;
    const gen = workerBadgeGenRef.current;
    try {
      const rows = await api.listJobSessions(badgeJobId, badgeRunId);
      if (workerBadgeGenRef.current !== gen) return;
      const newest = rows
        .filter((row) => row.kind === "worker" && row.lastActiveAt)
        .map((row) => Date.parse(row.lastActiveAt!))
        .filter(Number.isFinite)
        .sort((a, b) => b - a)[0];
      setWorkerLastActiveAt(newest ? new Date(newest).toISOString() : null);
    } catch {
      // Transient fetch failure: keep the previous value; the badge falls
      // back to the coordinator-only derivation as the timestamp ages out.
    }
  }, [api, badgeJobId, badgeRunId]);

  useEffect(() => {
    workerBadgeGenRef.current += 1;
    if (!badgeJobId || !badgeRunId) {
      setWorkerLastActiveAt(null);
      return;
    }
    void pollWorkerBadge();
    return () => {
      workerBadgeGenRef.current += 1;
    };
  }, [badgeJobId, badgeRunId, pollWorkerBadge]);

  useVisiblePolling(() => {
    void pollWorkerBadge();
  }, Boolean(badgeJobId && badgeRunId), 30_000);

  // Fetch plan.md from workspace when the Plan tab is active. The deps
  // intentionally narrow to the fields that actually change plan content
  // (job id, planUpdatedAt, workspace identifiers). Depending on the
  // whole `job` object would re-fire on every poll/event refresh from
  // useJobDetail -- `job` is a fresh reference every time even when the
  // plan hasn't changed -- which made the panel "blink" through its
  // loading state while a run was streaming updates.
  const planWorkspaceId = job?.workspaces?.[0]?.workspaceId;
  const planWorkspacePath = job?.workspaces?.[0]?.path;
  const planUpdatedAt = job?.planUpdatedAt;
  // Tracks whether we have any plan content to show. Background refreshes
  // skip the loading state when content is already on screen so the
  // rendered markdown doesn't flash.
  const planContentRef = useRef<string | null>(null);
  useEffect(() => { planContentRef.current = planContent; }, [planContent]);
  useEffect(() => {
    if (activeTab !== "Plan" || !job) return;
    const ws = job.workspaces?.[0];
    if (!ws) { setPlanContent(null); return; }

    if (planContentRef.current === null) setPlanLoading(true);

    const download = ws.workspaceId
      ? api.downloadNamedWorkspaceFile(ws.workspaceId, ws.path ? `${ws.path}/plan.md` : "plan.md")
      : api.downloadWorkspaceFile(job.id, "plan.md");

    download
      .then((result) => {
        const bytes = Uint8Array.from(atob(result.contentBase64), (c) => c.charCodeAt(0));
        const next = new TextDecoder().decode(bytes);
        // Skip the state update if the content is identical -- avoids a
        // pointless re-render of the markdown tree on every poll cycle.
        setPlanContent((prev) => (prev === next ? prev : next));
      })
      .catch(() => setPlanContent(null))
      .finally(() => setPlanLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, api, job?.id, planUpdatedAt, planWorkspaceId, planWorkspacePath]);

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

  // Legacy ?tab=<name> redirect: rewrite querystring-form URLs into the
  // path-form (`/jobs/<jobId>/<tab>`) once on mount. "coordinator" -> "team"
  // covers old links from before the Coordinator -> Team rename.
  useEffect(() => {
    if (!tabParam || !routeJobId) return;
    const lower = tabParam.toLowerCase();
    const normalised = lower === "coordinator" ? "team" : lower;
    const targetTab = SLUG_TO_TAB[normalised];
    if (!targetTab) {
      // Unknown ?tab=... -- strip it and stay on default (Team).
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete("tab");
        return next;
      }, { replace: true });
      return;
    }
    navigate(`/jobs/${routeJobId}/${TAB_SLUG[targetTab]}`, { replace: true });
  }, [tabParam, routeJobId, navigate, setSearchParams]);

  // Entries that only name the default tab say nothing; drop them all once.
  useEffect(() => {
    sweepJobsTabStorage();
  }, []);

  // Persist the user's last tab choice so a bare `/jobs/<id>` landing
  // restores it via the effect below. Team is where the page opens anyway, so
  // it is forgotten rather than written (jobs-tab-storage).
  useEffect(() => {
    if (!routeJobId) return;
    writeJobsTab(routeJobId, pathTab);
  }, [routeJobId, pathTab]);

  // Restore the last-visited tab on a bare `/jobs/<id>` landing. Skipped
  // if the URL already names a tab (path has segments) or has a legacy
  // ?tab= param (handled by the redirect above).
  useEffect(() => {
    if (!routeJobId) return;
    if (pathSegments.length > 0 || tabParam) return;
    const stored = readJobsTab(routeJobId);
    if (!stored) return;
    const match = tabs.find((tab) => tab === stored);
    if (match) {
      navigate(`/jobs/${routeJobId}/${TAB_SLUG[match]}`, { replace: true });
    }
  }, [routeJobId, pathSegments.length, tabParam, navigate]);

  const selectTab = (nextTab: Tab) => {
    if (!routeJobId) return;
    // URL change does everything: pathTab recomputes from location, the
    // persistence effect rewrites localStorage. No local state to bump.
    navigate(`/jobs/${routeJobId}/${TAB_SLUG[nextTab]}`, { replace: true });
  };

  const runCounts = runs.reduce(
    (acc, run) => {
      acc[run.status] += 1;
      return acc;
    },
    { planned: 0, pending: 0, active: 0, done: 0, failed: 0 },
  );

  // Memoise the rendered markdown so the subtree element is reference-
  // stable when planContent is unchanged. Even with REACT_MARKDOWN_PLUGINS
  // pulled out, ReactMarkdown can still rebuild its tree if React decides
  // to re-render the parent JSX -- and the Plan tab's parent re-renders
  // every job poll (every ~10s) when fresh runs / agents arrive. Keying
  // on the string content keeps the DOM stable so the user's scroll
  // position survives polls.
  const planMarkdown = useMemo(() => (
    planContent === null ? null : (
      <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS} components={OUTSIDE_LINK_COMPONENTS}>{planContent}</ReactMarkdown>
    )
  ), [planContent]);

  type CoordinatorSessionEntry = {
    key: string;
    source: string;
    runId?: string;
    runStatus?: Run["status"];
    runInstruction?: string;
  };

  const coordinatorSessions = useMemo<CoordinatorSessionEntry[]>(() => {
    if (!job) return [];

    const entries: CoordinatorSessionEntry[] = [];
    const sortedRuns = [...runs].sort(
      (a, b) => (runPriority[b.status] - runPriority[a.status]) || b.order - a.order,
    );
    for (const run of sortedRuns) {
      const key = run.coordinatorSessionKey?.trim();
      if (!key) continue;
      entries.push({
        key,
        source: `Run ${run.order + 1}`,
        runId: run.id,
        runStatus: run.status,
        runInstruction: run.instruction,
      });
    }

    const coordinatorKey = job.team.coordinator.sessionKey?.trim();
    if (coordinatorKey && entries.length === 0) {
      entries.push({
        key: coordinatorKey,
        source: "Coordinator",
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
    if (activeTab !== "Team") return;
    if (!selectedCoordinatorSourceKey) {
      setResolvedCoordinatorSessionKey(null);
      setCoordinatorMessages([]);
      return;
    }

    let cancelled = false;
    setCoordinatorResolving(true);
    setCoordinatorLoadingHistory(true);
    // Don't blank the resolved key and messages here -- keep showing the
    // previous chat while we re-resolve.  Only clear on explicit failure.

    (async () => {
      const orderedKeys = [
        selectedCoordinatorSourceKey,
        ...coordinatorSessionKeyList.filter((key) => key !== selectedCoordinatorSourceKey),
      ];

      type Candidate = {
        sourceKey: string;
        resolvedKey: string;
        history: RichChatMessage[];
        usable: boolean;
      };

      const usabilityUpdates: Record<string, boolean> = {};
      let selectedCandidate: Candidate | null = null;
      let firstWithMessages: Candidate | null = null;
      let firstUsableAlternate: Candidate | null = null;

      for (const sourceKey of orderedKeys) {
        try {
          const resolvedFromGateway = await api.resolveSessionKey(sourceKey);
          const resolved = resolvedFromGateway ?? sourceKey;
          const history = await api.getChatHistory(resolved);
          const usable = Boolean(resolvedFromGateway) || history.length > 0;
          const candidate: Candidate = {
            sourceKey,
            resolvedKey: resolved,
            history,
            usable,
          };

          usabilityUpdates[sourceKey] = usable;
          if (sourceKey === selectedCoordinatorSourceKey) {
            selectedCandidate = candidate;
          } else {
            if (history.length > 0 && !firstWithMessages) {
              firstWithMessages = candidate;
            }
            if (usable && !firstUsableAlternate) {
              firstUsableAlternate = candidate;
            }
          }
        } catch {
          usabilityUpdates[sourceKey] = false;
          if (sourceKey === selectedCoordinatorSourceKey) {
            selectedCandidate = {
              sourceKey,
              resolvedKey: sourceKey,
              history: [],
              usable: false,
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

      const fallback = selectedCandidate?.usable
        ? selectedCandidate
        : firstWithMessages ?? firstUsableAlternate ?? selectedCandidate;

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
      .finally(() => {
        if (cancelled) return;
        setCoordinatorResolving(false);
        setCoordinatorLoadingHistory(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeTab, api, coordinatorSessionKeyList, selectedCoordinatorSourceKey]);

  const startRun = async (runId: string) => {
    if (!job) return;
    setStartingRunId(runId);
    try {
      const res = await api.startRun(job.id, runId);
      if (!res.ok) {
        toast.error(res.error?.message ?? "This run didn't start.");
        return;
      }
      const payload = res.payload as { sessionKey: string };
      const resolvedSessionKey = (await api.resolveSessionKey(payload.sessionKey)) ?? payload.sessionKey;
      navigate(`/?session=${encodeURIComponent(resolvedSessionKey)}`);
      refresh();
    } finally {
      setStartingRunId(null);
    }
  };

  const visibleTabs = useMemo(() => {
    return tabs.filter((tab) =>
      (tab !== "Plan" || !job || Boolean(job.planUpdatedAt)) &&
      (tab !== "Projects" || projectsEnabled),
    );
  }, [job, projectsEnabled]);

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

  // The three lifecycle actions the operator previously had to ask for in chat.
  // Which of them is offered is decided by jobActionAvailability (lib/jobState),
  // so these handlers only have to do the call, say what happened, and refresh.
  // Every one reports the server's own message on refusal rather than failing
  // silently, and a dropped connection surfaces the same way instead of leaving
  // an unhandled rejection.
  const runJobAction = async (
    call: () => Promise<{ ok: true } | { ok: false; error: string; message?: string }>,
    success: { title: string; description: string },
    failedTitle: string,
  ) => {
    try {
      const res = await call();
      if (res.ok) {
        toast.success(success.title, { description: success.description });
        refresh();
        return;
      }
      const failed = res as { ok: false; error: string; message?: string };
      toast.error(failedTitle, { description: failed.message ?? failed.error });
    } catch (err) {
      toast.error(failedTitle, { description: err instanceof Error ? err.message : String(err) });
    }
  };

  const stopJob = async () => {
    // Stopping is the one action worth a confirm: it interrupts running agents.
    // It is also reversible, and saying so is what stops the operator hesitating
    // over a button that only pauses the work.
    const confirmed = window.confirm(`Stop job "${job.title}"?\n\nThe coordinator and its workers are asked to stop, so anything mid-turn may take a moment to wind down.\n\nNothing is deleted: the runs, tasks and workspace stay exactly as they are, and you can resume the job afterwards.`);
    if (!confirmed) return;
    await runJobAction(
      () => api.cancelJob(job.id, "Stopped from the job page by the operator"),
      {
        title: "Stopping the job",
        description: "The workers stop as they reach a safe point. You can resume it whenever you like.",
      },
      "Couldn't stop the job",
    );
  };

  const resumeJob = async () => {
    await runJobAction(
      () => api.resumeJob(job.id, "Resumed from the job page by the operator"),
      {
        title: "Resuming the job",
        description: "The coordinator picks the work back up with its runs, tasks and workspace intact.",
      },
      "Couldn't resume the job",
    );
  };

  const closeJob = async () => {
    await runJobAction(
      () => api.closeJob(job.id),
      { title: "Job closed", description: "Marked done. Any run still in flight has been ended." },
      "Couldn't close the job",
    );
  };

  const deleteJob = async () => {
    const confirmed = window.confirm(`Delete job "${job.title}"?\n\nThis removes the job and all its tasks, runs, messages, and activity.\n\nThe job's folder is removed only if it is empty; if the workers wrote anything it is kept and its path is reported.`);
    if (!confirmed) return;
    const res = await api.deleteJob(job.id, "Deleted from the job page by the operator");
    if (res.ok) { navigate("/jobs"); return; }
    // A live job is now refused rather than deleted from under its own workers
    // (#642). The server names the run to cancel, so show what it said.
    const failed = res as { ok: false; error: string; message?: string };
    window.alert(`Couldn't delete the job.${failed.message ? `\n\n${failed.message}` : ""}`);
  };

  const renderJobHeaderActions = () => (
    <div className="flex items-center gap-2 pb-px">
      {/* Single derived state badge -- Working / Needs input / Recovering
          / Needs attention / Paused / Completed / Archived. Shared with
          the job list (lib/jobState.ts). */}
      <JobStateBadge job={job} workerLastActiveAt={workerLastActiveAt} />
      {job.agents && job.agents.length > 0 && (
        <div className="flex items-center -space-x-2">
          {job.agents.slice(0, 5).map((id) => {
            const agent = agentMap.get(id);
            const avatarUrl = getAgentAvatarUrl(agent ?? { id });
            return (
              <button
                key={id}
                className="w-8 h-8 rounded-full border-2 border-card bg-muted flex items-center justify-center overflow-hidden hover:ring-2 hover:ring-primary/40 hover:z-10 transition-all"
                title={agent?.name ?? id}
                onClick={() => navigate(`/agents/${id}`)}
              >
                <img
                  src={avatarUrl}
                  alt={agent?.name ?? id}
                  onError={handleAvatarError(agent ?? { id })}
                  className="w-full h-full object-cover"
                />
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
    </div>
  );

  const stickyHeader = (
    <ResponsiveTabHeader
      // The page carries its own way back to the list at every width, where
      // the top bar used to (private-repo/1p/plans/ui-shell/, B1 as overturned).
      leading={<PageBackButton to="/jobs" label="Back to Jobs" className="mr-2" />}
      actions={renderJobHeaderActions()}
      persistentActions={(
        <JobDotsMenu
          job={job}
          agentMap={agentMap}
          workerLastActiveAt={workerLastActiveAt}
          onStop={stopJob}
          onResume={resumeJob}
          onCloseJob={closeJob}
          onDelete={() => void deleteJob()}
        />
      )}
    >
      {visibleTabs.map((tab) => {
        const count = tab === "Tasks" ? tasks.length : tab === "Messages" ? messages.length : tab === "Activity" ? activities.length : null;
        return (
          <ResponsiveTab
            key={tab}
            active={activeTab === tab}
            // Via the prop, so the count keeps a fixed slot: rendering it
            // conditionally made the tab narrow and widen as counts reloaded.
            count={count ?? undefined}
            onClick={() => selectTab(tab)}
          >
            {tab}
          </ResponsiveTab>
        );
      })}
    </ResponsiveTabHeader>
  );

  const coordinatorContent = (() => {
    if (coordinatorSessions.length === 0) {
      return (
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          No coordinator session is available yet. Start planning or start a run to create one.
        </div>
      );
    }

    // Only show loading states if we don't already have a resolved session to show
    if (!resolvedCoordinatorSessionKey && coordinatorResolving) {
      return (
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          Resolving coordinator session...
        </div>
      );
    }

    if (!resolvedCoordinatorSessionKey && coordinatorLoadingHistory) {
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
              className="h-7 rounded-xl border border-border bg-card px-1.5 text-[11px] text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              {coordinatorSessions.map((entry) => (
                <option key={entry.key} value={entry.key}>
                  {entry.source}
                  {entry.runStatus ? ` (${entry.runStatus})` : ""}
                  {coordinatorSessionUsability[entry.key] === false ? " [stale]" : ""}
                </option>
              ))}
            </select>
          ) : undefined
        }
      />
    );
  })();

  // Attention banner: surfaces both "Needs input" (operator decision
  // pending, amber) and "Needs attention" (orchestrator bailed out or
  // parked dirty terminal work for review, red). Built once here so the PageShell tabs
  // and the Team tab's full-height chat column can share it. Lower-
  // priority orchestrator states (recovering, paused) intentionally don't
  // get a banner -- the chip in the page header is enough; we only banner
  // states the operator must actually act on.
  const attentionBanner = (() => {
    const orch = job.orchestrator;
    // The banner's "version" -- changes when the underlying condition is
    // newly raised (re-bail / re-ask). Compared against the dismissed
    // version in localStorage so a NEW occurrence re-opens the banner
    // even after a previous dismissal, but the SAME occurrence stays
    // hidden across reloads.
    const bannerVersion = orch?.bailedOutAt
      ? `bail:${orch.bailedOutAt}`
      : orch?.needsOperatorAt
      ? `operator:${orch.needsOperatorAt}`
      : orch?.pendingReview
      ? `review:${orch.pendingReview.requestedAt}`
      : null;
    if (bannerVersion && bannerDismissedVersion === bannerVersion) return null;

    const dismiss = () => {
      if (!routeJobId || !bannerVersion) return;
      try {
        localStorage.setItem(`oc:banner-dismissed:${routeJobId}`, bannerVersion);
      } catch { /* ignore quota errors */ }
      setBannerDismissedVersion(bannerVersion);
    };
    const dismissBtn = (
      <button
        onClick={dismiss}
        className="ml-1 shrink-0 inline-flex items-center justify-center w-6 h-6 rounded hover:bg-foreground/10 text-muted-foreground hover:text-foreground transition-colors"
        title="Dismiss this banner (re-appears if a new question is raised)"
        aria-label="Dismiss banner"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    );

    if (orch?.bailedOutAt || orch?.needsOperatorAt) {
      // Orchestrator gave up after repeated resume attempts or parked dirty
      // terminal work for review. Red banner -- this is the most urgent live
      // state a job can be in short of failed.
      const raisedAt = orch.bailedOutAt ?? orch.needsOperatorAt;
      const reason = orch.needsOperatorReason || orch.needsResumeReason;
      return (
        <Notice tone="danger" accent>
          <span className="notice-icon flex items-center justify-center" aria-hidden="true">
            <span className="w-2 h-2 rounded-full bg-current" />
          </span>
          <h3 className="notice-title">Needs attention</h3>
          <NoticeEnd className="flex items-center gap-2">
            {raisedAt && (
              <span className="text-[11px] text-muted-foreground">
                Raised {new Date(raisedAt).toLocaleString()}
              </span>
            )}
            {dismissBtn}
          </NoticeEnd>
          <NoticeText>
            Manual intervention is needed. Inspect the runs and tasks, fix or retry failed work, then resume or close the job.
          </NoticeText>
          {reason && (
            <p className="text-[11px] text-muted-foreground mt-2">
              Reason: {reason}
            </p>
          )}
        </Notice>
      );
    }
    if (orch?.pendingReview) {
      // Coordinator escalated an operator-only decision (job_request_input).
      return (
        <Notice tone="warning" accent>
          <span className="notice-icon flex items-center justify-center" aria-hidden="true">
            <span className="w-2 h-2 rounded-full bg-current" />
          </span>
          <h3 className="notice-title">Needs your input</h3>
          <NoticeEnd className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground">
              Asked {new Date(orch.pendingReview.requestedAt).toLocaleString()}
            </span>
            {dismissBtn}
          </NoticeEnd>
          {orch.pendingReview.summary && (
            <NoticeText>{orch.pendingReview.summary}</NoticeText>
          )}
          {orch.pendingReview.questions.length > 0 && (
            <ol className="list-decimal ml-5 mt-2 space-y-1 text-sm text-foreground/80">
              {orch.pendingReview.questions.map((q, i) => (
                <li key={i}>{q}</li>
              ))}
            </ol>
          )}
          <p className="text-[11px] text-muted-foreground mt-3">
            Answer in the originating chat. The coordinator resumes automatically once you do.
          </p>
        </Notice>
      );
    }
    return null;
  })();

  // Team tab: full-height two-pane layout (sidebar + selected session chat).
  // Replaces the old Coordinator tab; the coordinator is now the pinned
  // first row in the sidebar alongside every worker session that's touched
  // this job. See JobTeamPanel for sidebar/status-dot rendering.
  if (activeTab === "Team") {
    return (
      <div className="absolute inset-0 flex flex-col">
        {/* The page's first header row, outside PageShell here, so it asks for the corner-clearing end gutter. */}
        <div data-first-header-row className="shrink-0 bg-background">
          {stickyHeader}
        </div>
        <div className="flex-1 min-h-0">
          <JobTeamPanel
            jobId={job.id}
            workspaces={job.workspaces}
            agentMap={agentMap}
            coordinatorAgentId={job.team.coordinator.agentId}
            runs={runs}
            tasks={tasks}
            initialTaskId={pathTaskId}
            initialSessionId={pathSessionId}
            chatHeaderBanner={attentionBanner}
          />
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
    // A file in the job's workspace opens as a tab beside the page (private-repo/1p/plans/panels/ ruling 35).
    <PageWithTabs scope={`job:${job.id}`}>
    <PageShell stickyHeader={stickyHeader} fullBleedHeader scrollRef={pageScrollRef}>
      <div className="space-y-5">
      {/* Attention banner (Needs input / Needs attention) -- shared with the Team-tab layout above. */}
      {attentionBanner}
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
          onDeleteRun={async (runId) => {
            const confirmed = window.confirm(
              `Delete this run?\n\nThis removes the run and its tasks and activity from the job. The job and its other runs stay.`,
            );
            if (!confirmed) return;
            const res = await api.deleteRun(job.id, runId);
            if (res.ok) { refresh(); return; }
            const failed = res as { ok: false; error: string; message?: string };
            window.alert(`Couldn't delete the run.${failed.message ? `\n\n${failed.message}` : ""}`);
          }}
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
              {planMarkdown}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No plan.md in workspace yet.
            </p>
          )}

          <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
            <div className="rounded-xl border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Planned</div>
              <div className="text-sm font-semibold text-foreground">{runCounts.planned}</div>
            </div>
            <div className="rounded-xl border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Pending</div>
              <div className="text-sm font-semibold text-warning">{runCounts.pending}</div>
            </div>
            <div className="rounded-xl border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Active</div>
              <div className="text-sm font-semibold text-info">{runCounts.active}</div>
            </div>
            <div className="rounded-xl border border-border px-2 py-1.5">
              <div className="text-[11px] text-muted-foreground">Done</div>
              <div className="text-sm font-semibold text-success">{runCounts.done}</div>
            </div>
            <div className="rounded-xl border border-border px-2 py-1.5">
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
        <ActivityTimeline activities={activities} showTaskId scrollElement={pageScrollRef.current} />
      )}

      {activeTab === "Projects" && (
        <EntityProjectsTab entityType="job" entityId={job.id} entityLabel="this job" />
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
    </PageWithTabs>
  );
}
