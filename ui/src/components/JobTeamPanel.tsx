import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useJobsApi, type JobSession, type RichChatMessage, type Run, type Task, type WorkspaceRef } from "@/gateway/jobsApi";
import type { AgentEntry } from "@/monitors/agents";
import { useIsMobile } from "@/hooks/use-mobile";

interface Props {
  jobId: string;
  workspaces: WorkspaceRef[];
  agentMap: Map<string, AgentEntry>;
  /** Coordinator's display agent id (always the pinned row's agentId). */
  coordinatorAgentId: string;
  /** All runs on this job, newest first. The selector picks one. */
  runs: Run[];
  /** All tasks on this job, used to resolve a task-id deep-link to a run. */
  tasks: Task[];
  /**
   * Deep link from `/jobs/<jobId>/team/<taskId>`. When set, the panel jumps
   * to the run that owns this task and auto-selects its sidebar row. The
   * parent passes null when the URL is just `/team` (no selection).
   */
  initialTaskId: string | null;
}

/**
 * Status colour for the sidebar row dot. Active = green (worker has the
 * task claimed and is running), idle = amber (claimed but quiet), grey =
 * terminal (done/failed/dropped) or coordinator after job close.
 */
function rowStatusColour(session: JobSession): string {
  if (session.kind === "coordinator") {
    return "bg-emerald-500";
  }
  const status = session.taskStatus;
  if (!status) return "bg-muted";
  if (status === "claimed" || status === "planning") {
    // Idle vs. active: under 60s since lastActiveAt counts as active.
    if (session.lastActiveAt) {
      const ageMs = Date.now() - Date.parse(session.lastActiveAt);
      if (Number.isFinite(ageMs) && ageMs < 60_000) return "bg-emerald-500";
    }
    return "bg-amber-400";
  }
  return "bg-muted";
}

export default function JobTeamPanel({ jobId, workspaces, agentMap, coordinatorAgentId, runs, tasks, initialTaskId }: Props) {
  const api = useJobsApi();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [sessions, setSessions] = useState<JobSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // On mobile we switch between a list view and a chat view (master/detail)
  // because the 256px sidebar + chat-pane split leaves ~170px for the chat
  // on a phone and the message text wraps to a single word per line.
  const [mobileView, setMobileView] = useState<"list" | "chat">(initialTaskId ? "chat" : "list");
  const [resolvedKey, setResolvedKey] = useState<string | null>(null);
  const [history, setHistory] = useState<RichChatMessage[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  // "Talk to worker" gating: a worker session's composer is locked until the
  // operator explicitly clicks the takeover button. Per-session because each
  // worker is a separate conversation -- clicking takeover on one shouldn't
  // unlock the others. State lives in-memory; navigating away and back
  // re-locks the composer (deliberate -- guards against accidental typing).
  const [takenOver, setTakenOver] = useState<Set<string>>(new Set());

  // Default to the most recent run (active > pending > done > failed),
  // falling back to the first listed. The selector lets the user switch.
  // If a deep-link initialTaskId is set, jump to THAT task's run first --
  // resolved via tasks.runId. Only applied on first mount / when the
  // deep-link param changes, so the user can click sibling rows in the
  // same run without being yanked back.
  const orderedRuns = useMemo(() => {
    const priority: Record<Run["status"], number> = {
      active: 5, pending: 4, planned: 3, done: 2, failed: 1,
    };
    return [...runs].sort((a, b) => {
      const p = (priority[b.status] ?? 0) - (priority[a.status] ?? 0);
      if (p !== 0) return p;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
  }, [runs]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  useEffect(() => {
    if (initialTaskId) {
      const task = tasks.find((t) => t.id === initialTaskId);
      if (task?.runId && orderedRuns.some((r) => r.id === task.runId)) {
        setSelectedRunId(task.runId);
        return;
      }
    }
    if (selectedRunId && orderedRuns.some((r) => r.id === selectedRunId)) return;
    setSelectedRunId(orderedRuns[0]?.id ?? null);
  }, [orderedRuns, selectedRunId, initialTaskId, tasks]);

  // When initialTaskId resolves to a sidebar row in this run, select it.
  useEffect(() => {
    if (!initialTaskId) return;
    const match = sessions.find((s) => s.taskId === initialTaskId);
    if (match) {
      setSelectedKey(match.sessionKey);
    }
  }, [initialTaskId, sessions]);

  // After a sidebar click, sync the URL: `/jobs/<jobId>/team/<taskId>` if a
  // worker row, `/jobs/<jobId>/team` for the coordinator pin. Replace
  // (no history push) so the back button still escapes the job page in
  // one step instead of cycling through every sidebar click.
  const onSelectSession = (session: JobSession) => {
    setSelectedKey(session.sessionKey);
    if (isMobile) setMobileView("chat");
    if (session.kind === "coordinator" || !session.taskId) {
      navigate(`/jobs/${jobId}/team`, { replace: true });
    } else {
      navigate(`/jobs/${jobId}/team/${encodeURIComponent(session.taskId)}`, { replace: true });
    }
  };

  // Poll session list for the selected run. New worker sessions show up
  // while the run is live.
  useEffect(() => {
    if (!selectedRunId) {
      setSessions([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const load = async () => {
      const rows = await api.listJobSessions(jobId, selectedRunId);
      if (cancelled) return;
      setSessions(rows);
      setLoading(false);
      // First load for this run: default to the coordinator (pinned first).
      setSelectedKey((current) => {
        if (current && rows.some((r) => r.sessionKey === current)) return current;
        return rows[0]?.sessionKey ?? null;
      });
    };
    load();
    const t = setInterval(load, 5_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [api, jobId, selectedRunId]);

  // Resolve + load chat history for the selected session.
  useEffect(() => {
    if (!selectedKey) {
      setResolvedKey(null);
      setHistory([]);
      return;
    }
    let cancelled = false;
    setHistoryLoading(true);
    (async () => {
      const resolved = (await api.resolveSessionKey(selectedKey)) ?? selectedKey;
      const msgs = await api.getChatHistory(resolved);
      if (cancelled) return;
      setResolvedKey(resolved);
      setHistory(msgs);
    })().finally(() => {
      if (!cancelled) setHistoryLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [api, selectedKey]);

  // Sort: coordinator first; active workers next; idle next; terminal last.
  // Within each bucket, most-recently-active first.
  const ordered = useMemo(() => {
    const tier = (s: JobSession): number => {
      if (s.kind === "coordinator") return 0;
      const status = s.taskStatus;
      if (status === "claimed" || status === "planning") return 1;
      if (status === "pending" || status === "approved") return 2;
      return 3;
    };
    return [...sessions].sort((a, b) => {
      const ta = tier(a);
      const tb = tier(b);
      if (ta !== tb) return ta - tb;
      const aAt = a.lastActiveAt ? Date.parse(a.lastActiveAt) : 0;
      const bAt = b.lastActiveAt ? Date.parse(b.lastActiveAt) : 0;
      return bAt - aAt;
    });
  }, [sessions]);

  const selected = ordered.find((s) => s.sessionKey === selectedKey) ?? null;

  const runLabel = (r: Run, idx: number) => {
    // Stable, human-readable label for the dropdown. Newest first via
    // orderedRuns, so idx=0 is "Latest". Append status when not done.
    const ordinal = idx === 0 ? "Latest" : `Run ${orderedRuns.length - idx}`;
    return `${ordinal} · ${r.status} · ${new Date(r.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;
  };

  // On mobile, master/detail: list and chat occupy the full width, switching
  // between each other via row taps and the chat header's back arrow.
  const showSidebar = !isMobile || mobileView === "list";
  const showChat = !isMobile || mobileView === "chat";
  const selectedName = selected ? (agentMap.get(selected.agentId)?.name ?? selected.agentId) : null;

  return (
    <div className="flex h-full min-h-0">
      {/* Sidebar */}
      <aside className={`${showSidebar ? "flex" : "hidden"} ${isMobile ? "w-full" : "w-64"} shrink-0 border-r border-border bg-card overflow-y-auto flex-col`}>
        {/* Run selector */}
        {orderedRuns.length > 0 && (
          <div className="shrink-0 border-b border-border px-3 py-2 bg-card">
            <label className="block text-[10px] uppercase tracking-wide text-muted-foreground font-semibold mb-1">
              Run
            </label>
            <select
              value={selectedRunId ?? ""}
              onChange={(e) => {
                setSelectedRunId(e.target.value);
                setSelectedKey(null);
              }}
              className="w-full h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              {orderedRuns.map((r, idx) => (
                <option key={r.id} value={r.id}>
                  {runLabel(r, idx)}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="flex-1 min-h-0 overflow-y-auto">
        {loading && sessions.length === 0 ? (
          <div className="p-3 text-xs text-muted-foreground">Loading sessions...</div>
        ) : sessions.length === 0 ? (
          <div className="p-3 text-xs text-muted-foreground">
            No sessions in this run yet. Start the run to spawn the coordinator.
          </div>
        ) : (
          <ul className="py-1">
            {ordered.map((session) => {
              const agent = agentMap.get(session.agentId);
              const avatarUrl = getAgentAvatarUrl(agent ?? { id: session.agentId });
              const isSelected = session.sessionKey === selectedKey;
              const name = agent?.name ?? session.agentId;
              const subtitle = session.kind === "coordinator"
                ? "Coordinator"
                : session.taskTitle ?? "(no task)";
              return (
                <li key={`${session.sessionKey}:${session.taskId ?? "_"}`}>
                  <button
                    onClick={() => onSelectSession(session)}
                    className={`w-full flex items-start gap-2.5 px-3 py-2 text-left transition-colors ${
                      isSelected
                        ? "bg-sidebar-primary/10 border-l-2 border-sidebar-primary"
                        : "hover:bg-accent border-l-2 border-transparent"
                    }`}
                  >
                    <div className="relative shrink-0">
                      <img
                        src={avatarUrl}
                        alt={name}
                        className="w-9 h-9 rounded-full object-cover border border-border"
                      />
                      <span
                        className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-card ${rowStatusColour(session)}`}
                        aria-hidden
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="text-sm font-medium text-foreground truncate">{name}</span>
                        {session.kind === "coordinator" && (
                          <span className="text-[9px] uppercase tracking-wide text-muted-foreground font-semibold">pin</span>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">{subtitle}</div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        </div>
      </aside>

      {/* Chat pane */}
      <div className={`${showChat ? "flex" : "hidden"} flex-1 min-w-0 min-h-0 relative flex-col`}>
        {isMobile && selected && (
          <button
            type="button"
            onClick={() => { setMobileView("list"); }}
            className="shrink-0 flex items-center gap-1.5 px-3 py-2 border-b border-border bg-card text-sm font-medium text-foreground hover:bg-accent transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            <span className="truncate">{selectedName ?? "Team"}</span>
          </button>
        )}
        <div className="flex-1 min-h-0 relative">
        {!selected ? (
          <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
            Select an agent on the left to view their session.
          </div>
        ) : !resolvedKey && historyLoading ? (
          <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
            Loading session...
          </div>
        ) : resolvedKey ? (
          <>
            <ChatArtifactWorkspace
              key={resolvedKey}
              agentName={parseAgentIdFromKey(resolvedKey) ?? selected.agentId ?? coordinatorAgentId}
              sessionKey={resolvedKey}
              initialMessages={history}
              placeholder={`Message ${agentMap.get(selected.agentId)?.name ?? selected.agentId}...`}
              jobId={jobId}
              workspaces={workspaces}
            />
            {/*
              Worker composer takeover gate. Backend already detects operator
              engagement (real user message in the worker's transcript) and
              tells the coordinator + orchestrator to back off. This overlay
              is a UI guardrail: prevents accidental typing into a running
              worker until the operator deliberately opts in. Coordinator
              sessions are exempt -- they exist to be chatted with.
              Click "Talk to worker" -> composer unlocks for this view. The
              ~140px height covers the composer + its surrounding padding;
              the rest of the chat (history) stays interactive behind.
            */}
            {selected.kind === "worker" && !takenOver.has(resolvedKey) && (
              <div className="absolute inset-x-0 bottom-0 z-30 bg-background/85 backdrop-blur-sm border-t border-border pt-3 pb-4 px-4 flex flex-col items-center gap-2">
                <p className="text-xs text-muted-foreground text-center max-w-md">
                  This worker is running a task. Sending a message will pause the
                  coordinator's recovery actions on this task while you chat.
                </p>
                <button
                  type="button"
                  onClick={() => setTakenOver((prev) => new Set(prev).add(resolvedKey))}
                  className="inline-flex items-center justify-center px-3 py-1.5 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-ring transition-colors"
                >
                  Talk to worker
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
            Session not resolvable.
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
