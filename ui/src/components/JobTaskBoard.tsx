import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronDown, FileText, Flag, Lock, MoreVertical, Play, RotateCcw, Trash2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { useJobsApi, type Run, type Task } from "@/gateway/jobsApi";
import type { AgentEntry } from "@/monitors/agents";
import { handleAvatarError, resolveAvatarRef } from "@/lib/agentAvatar";

interface Column {
  id: string;
  title: string;
  color: string;
  bgClass: string;
  statuses: Task["status"][];
}

// The third column holds every task that has stopped moving, which is not the
// same thing as every task that succeeded. It used to be titled "Done", so a
// failed, dropped or cancelled task sat under a heading claiming it had worked.
// The column is named for the thing all four statuses share -- they are
// finished -- and each card carries its own outcome badge (see statusBadge), so
// the operator reads the result off the card rather than off the heading.
const columns: Column[] = [
  { id: "pending", title: "Pending", color: "bg-foreground", bgClass: "bg-muted/50", statuses: ["pending"] },
  { id: "in-progress", title: "In Progress", color: "bg-warning", bgClass: "bg-muted/50", statuses: ["planning", "approved", "claimed"] },
  { id: "finished", title: "Finished", color: "bg-muted-foreground", bgClass: "bg-muted/50", statuses: ["done", "failed", "dropped", "cancelled"] },
];

/**
 * The single place a task's status becomes a chip. Every terminal status has
 * one, so no card in the Finished column is unlabelled: "Done" is the only
 * success there, and Failed / Cancelled / Dropped say plainly that it is not.
 */
function statusBadge(status: Task["status"]) {
  switch (status) {
    case "planning":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-info/20 text-info font-medium">Plan submitted</span>;
    case "approved":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-success/20 text-success font-medium">Approved</span>;
    case "claimed":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-warning/20 text-warning font-medium">Working</span>;
    case "done":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-success/20 text-success font-medium">Done</span>;
    case "failed":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-destructive/20 text-destructive font-medium">Failed</span>;
    case "dropped":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">Dropped</span>;
    case "cancelled":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-destructive/20 text-destructive font-medium">Cancelled</span>;
    default:
      return null;
  }
}

function runStatusBadge(status: Run["status"]) {
  switch (status) {
    case "planned":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">Planned</span>;
    case "pending":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-warning/20 text-warning font-medium">Pending</span>;
    case "active":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-info/20 text-info font-medium">Active</span>;
    case "done":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-success/20 text-success font-medium">Done</span>;
    case "failed":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-destructive/20 text-destructive font-medium">Failed</span>;
    case "cancelled":
      return <span className="text-[11px] px-1.5 py-0.5 rounded bg-destructive/20 text-destructive font-medium">Cancelled</span>;
    default:
      return null;
  }
}

interface Props {
  tasks: Task[];
  allTasks: Task[];
  runs: Run[];
  jobId: string;
  agentMap?: Map<string, AgentEntry>;
  startingRunId?: string | null;
  onStartRun?: (runId: string) => void;
  onReviewPlan?: (task: Task) => void;
  onSelectTask?: (task: Task) => void;
  onRetry?: () => void;
  onDeleteRun?: (runId: string) => void;
  scrollElement?: HTMLDivElement | null;
}

export default function JobTaskBoard({
  tasks,
  allTasks,
  runs,
  jobId,
  agentMap,
  startingRunId,
  onStartRun,
  onReviewPlan,
  onSelectTask,
  onRetry,
  onDeleteRun,
  scrollElement,
}: Props) {
  const api = useJobsApi();
  const navigate = useNavigate();
  const hasScrolledRef = useRef(false);

  // Scroll to bottom on initial data load
  useEffect(() => {
    if (tasks.length === 0 || !scrollElement || hasScrolledRef.current) return;
    hasScrolledRef.current = true;
    requestAnimationFrame(() => {
      scrollElement.scrollTop = scrollElement.scrollHeight;
    });
  }, [tasks.length, scrollElement]);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [manualCollapseOverrides, setManualCollapseOverrides] = useState<Record<string, boolean>>({});

  const runGroups = useMemo(() => {
    const runOrder = runs.map((run) => run.id);
    const seen = new Set(runOrder);
    const unknownRunIds = tasks.map((task) => task.runId).filter((runId) => !seen.has(runId));
    const orderedRunIds = [...runOrder, ...unknownRunIds];

    return orderedRunIds
      .map((runId) => {
        const run = runs.find((candidate) => candidate.id === runId);
        const runTasks = tasks.filter((task) => task.runId === runId);
        if (!run && runTasks.length === 0) return null;
        const raw = run?.instruction ?? `Run ${runId.slice(0, 8)}`;
        const displayTitle = raw.length > 60 ? raw.slice(0, 60) + "..." : raw;
        return {
          runId,
          run,
          tasks: runTasks,
          displayTitle,
        };
      })
      .filter((group): group is { runId: string; run: Run | undefined; tasks: Task[]; displayTitle: string } => Boolean(group));
  }, [runs, tasks]);

  const showRunHeaders = runGroups.length > 0;

  const handleRetry = async (e: React.MouseEvent, task: Task) => {
    e.stopPropagation();
    setRetryingId(task.id);
    try {
      await api.retryTask(task.id, jobId, "Retried from task board");
      onRetry?.();
    } catch {
      // ignore
    } finally {
      setRetryingId(null);
    }
  };

  const autoCollapsed = useMemo(() => {
    const result: Record<string, boolean> = {};
    const lastRunId = runGroups.length > 0 ? runGroups[runGroups.length - 1].runId : null;
    for (const group of runGroups) {
      const isActive = group.run?.status === "active";
      const isLast = group.runId === lastRunId;
      result[group.runId] = !(isActive || isLast);
    }
    return result;
  }, [runGroups]);

  const isRunCollapsed = (runId: string) =>
    manualCollapseOverrides[runId] ?? autoCollapsed[runId] ?? false;

  const toggleRun = (runId: string) => {
    setManualCollapseOverrides((prev) => ({
      ...prev,
      [runId]: !(prev[runId] ?? autoCollapsed[runId] ?? false),
    }));
  };

  if (runGroups.length === 0) {
    return (
      <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
        No tasks yet
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {runGroups.map((group) => {
        const isCollapsed = isRunCollapsed(group.runId);
        const tasksByColumn = columns.map((column) => ({
          ...column,
          tasks: group.tasks.filter((task) => column.statuses.includes(task.status)),
        }));

        return (
          <section key={group.runId} className="space-y-3">
            {showRunHeaders && (
              <div className="w-full min-w-0 flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
                <button
                  onClick={() => toggleRun(group.runId)}
                  className="min-w-0 w-0 flex-1 flex items-center gap-2 text-left overflow-hidden"
                >
                  <ChevronDown className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${isCollapsed ? "-rotate-90" : ""}`} />
                  <span className="text-sm font-medium text-foreground truncate">{group.displayTitle}</span>
                </button>
                <div className="flex items-center gap-1.5 shrink-0">
                  {group.run && (group.run.status === "planned" || group.run.status === "pending") && onStartRun && (
                    <button
                      onClick={() => onStartRun(group.run!.id)}
                      disabled={startingRunId === group.run.id}
                      className="flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-primary/10 text-primary hover:bg-primary/20 transition-colors disabled:opacity-50"
                    >
                      <Play className="w-3 h-3" />
                      {startingRunId === group.run.id ? "Starting..." : "Start"}
                    </button>
                  )}
                  {group.run && runStatusBadge(group.run.status)}
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex items-center justify-center w-7 h-7 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                        title="Run details"
                      >
                        <MoreVertical className="w-3.5 h-3.5" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-80 p-0 text-sm flex flex-col max-h-[70vh]">
                      {/* Scrollable details: instruction + summary can both be huge,
                          so they share ONE bounded scroll region and the action
                          footer below stays visible (operator couldn't see the
                          bottom of the panel when instructions were long). */}
                      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
                        <div>
                          <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">Instruction</div>
                          <p className="text-xs text-foreground mt-0.5 break-words">{group.run?.instruction ?? group.displayTitle}</p>
                        </div>
                        {group.run?.summary && (
                          <div>
                            <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">Summary</div>
                            <div className="prose prose-xs dark:prose-invert max-w-none mt-0.5 text-xs text-foreground prose-p:my-0.5 prose-ul:my-0.5 prose-ol:my-0.5 prose-li:my-0 prose-headings:text-foreground prose-headings:text-xs prose-headings:mt-1 prose-headings:mb-0.5">
                              <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{group.run.summary}</ReactMarkdown>
                            </div>
                          </div>
                        )}
                        {group.run?.dependsOn?.length ? (
                          <div>
                            <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">Depends on</div>
                            <p className="text-xs text-foreground mt-0.5 break-words">
                              {group.run.dependsOn
                                .map((depId) => runs.find((candidate) => candidate.id === depId)?.instruction ?? depId.slice(0, 8))
                                .join(", ")}
                            </p>
                          </div>
                        ) : null}
                        <div>
                          <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">Run ID</div>
                          <p className="text-xs font-mono text-muted-foreground mt-0.5 break-all">{group.runId}</p>
                        </div>
                      </div>
                      {onDeleteRun && (
                        <div className="shrink-0 border-t border-border p-2">
                          <button
                            type="button"
                            onClick={() => onDeleteRun(group.runId)}
                            className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md border border-destructive/30 text-xs font-medium text-destructive hover:bg-destructive/10 transition-colors"
                          >
                            <Trash2 className="w-3 h-3" /> Delete run
                          </button>
                        </div>
                      )}
                    </PopoverContent>
                  </Popover>
                </div>
              </div>
            )}

            {!isCollapsed && (
              group.tasks.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border bg-muted/30 p-6 text-sm text-muted-foreground">
                  No tasks in this run yet.
                </div>
              ) : (
                <div className="rounded-xl bg-card border border-border">
                  {/* 3-column Kanban: Pending | In Progress | Finished */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 p-3">
                    {tasksByColumn.map((column) => (
                      <div
                        key={`${group.runId}:col:${column.id}`}
                        data-testid={`task-column-${column.id}`}
                        className="flex flex-col min-w-0"
                      >
                        {/* Column header. A real heading so the board's three
                            groups are reachable by screen reader and by name,
                            and so the count is announced with the group. */}
                        <div className="flex items-center gap-2 px-1 pb-2 mb-2 border-b border-border">
                          <span className={`w-2 h-2 rounded-full ${column.color}`} aria-hidden="true" />
                          <h3 className="text-xs font-semibold uppercase tracking-wide text-foreground">
                            {column.title}
                          </h3>
                          <span
                            className="text-[11px] font-semibold px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground ml-auto"
                            aria-label={`${column.tasks.length} ${column.title.toLowerCase()}`}
                          >
                            {column.tasks.length}
                          </span>
                        </div>
                        {/* Column tasks */}
                        <div className="flex flex-col gap-2">
                          {column.tasks.length === 0 && (
                            <p className="text-xs text-muted-foreground text-center py-6">No tasks</p>
                          )}

                          {column.tasks.map((task) => {
                        const hasUnresolvedDeps =
                          task.dependsOn.length > 0 &&
                          task.dependsOn.some((depId) => {
                            const dep = allTasks.find((candidate) => candidate.id === depId);
                            return !dep || dep.status !== "done";
                          });

                        const isWorking = task.status === "claimed";
                        const isFailed = task.status === "failed";

                        return (
                          <div
                            key={task.id}
                            onClick={() => onSelectTask?.(task)}
                            className={`${isWorking ? "border-pulse" : isFailed ? "bg-card rounded-lg border border-destructive" : "bg-card rounded-lg border border-border"} p-3 hover:shadow-sm transition-shadow${onSelectTask ? " cursor-pointer" : ""}`}
                          >
                            <div className="flex items-start gap-2 min-w-0">
                              <div className={`min-w-0 flex-1 text-sm font-medium break-words ${isFailed ? "text-destructive" : "text-card-foreground"}`}>{task.title}</div>
                              {hasUnresolvedDeps && <Lock className="w-3.5 h-3.5 text-muted-foreground shrink-0 mt-0.5" />}
                            </div>

                            {task.description && <p className="text-xs text-muted-foreground mt-1 line-clamp-2">{task.description}</p>}

                            <div className="flex items-center gap-2 mt-2 flex-wrap">
                              {task.assignedTo && (() => {
                                const agent = agentMap?.get(task.assignedTo);
                                const avatarUrl = resolveAvatarRef(agent?.identity?.avatarUrl);
                                const emoji = agent?.identity?.emoji;
                                const initial = (agent?.name ?? task.assignedTo)[0]?.toUpperCase() ?? "?";
                                return (
                                  <button
                                    className="flex items-center gap-2 group/agent"
                                    onClick={(e) => { e.stopPropagation(); navigate(`/agents/${task.assignedTo}`); }}
                                  >
                                    <div
                                      className="w-10 h-10 rounded-full bg-muted flex items-center justify-center overflow-hidden shrink-0 group-hover/agent:ring-2 group-hover/agent:ring-primary/40 transition-all"
                                      title={agent?.name ?? task.assignedTo}
                                    >
                                      {avatarUrl ? (
                                        <img
                                          src={avatarUrl}
                                          alt={task.assignedTo}
                                          onError={handleAvatarError(agent ?? { id: task.assignedTo, name: agent?.name })}
                                          className="w-full h-full object-cover"
                                        />
                                      ) : emoji ? (
                                        <span className="text-xl leading-none">{emoji}</span>
                                      ) : (
                                        <span className="text-sm font-semibold text-muted-foreground leading-none">{initial}</span>
                                      )}
                                    </div>
                                    <span className="text-xs text-muted-foreground group-hover/agent:text-foreground transition-colors">{agent?.name ?? task.assignedTo}</span>
                                  </button>
                                );
                              })()}
                              {task.assignedTo && (task.assignment?.namedAgents?.length || task.assignment?.matchingSpecialists?.length) ? (
                                <span title="Assignment flagged: open the task to see why" aria-label="Assignment flagged">
                                  <Flag className="w-3.5 h-3.5 text-warning" aria-hidden="true" />
                                </span>
                              ) : null}
                              {task.status !== "claimed" && statusBadge(task.status)}
                              {task.status === "planning" && task.plan && onReviewPlan && (
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onReviewPlan(task);
                                  }}
                                  className="ml-auto flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded bg-primary/10 text-primary font-medium hover:bg-primary/20 transition-colors"
                                >
                                  <FileText className="w-3 h-3" />
                                  Review Plan
                                </button>
                              )}
                              {isWorking && (
                                <span className="ml-auto text-[11px] px-1.5 py-0.5 rounded bg-warning/20 text-warning font-medium">Working</span>
                              )}
                              {isFailed && (
                                <button
                                  onClick={(e) => handleRetry(e, task)}
                                  disabled={retryingId === task.id}
                                  className="ml-auto flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded bg-warning/10 text-warning font-medium hover:bg-warning/20 transition-colors disabled:opacity-50"
                                >
                                  <RotateCcw className={`w-3 h-3${retryingId === task.id ? " animate-spin" : ""}`} />
                                  {retryingId === task.id ? "Retrying..." : "Retry"}
                                </button>
                              )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )
            )}
          </section>
        );
      })}
    </div>
  );
}

