import { useRef, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { TaskActivity, TaskActivityKind } from "@/gateway/jobsApi";

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

const kindMeta: Record<TaskActivityKind, { label: string; color: string }> = {
  created: { label: "Created", color: "bg-muted text-muted-foreground" },
  plan_submitted: { label: "Plan submitted", color: "bg-info/20 text-info" },
  plan_approved: { label: "Plan approved", color: "bg-success/20 text-success" },
  plan_rejected: { label: "Plan rejected", color: "bg-destructive/20 text-destructive" },
  claimed: { label: "Claimed", color: "bg-warning/20 text-warning" },
  completed: { label: "Completed", color: "bg-success/20 text-success" },
  failed: { label: "Failed", color: "bg-destructive/20 text-destructive" },
  session_linked: { label: "Session linked", color: "bg-info/20 text-info" },
  log: { label: "Log", color: "bg-muted text-muted-foreground" },
  retried: { label: "Retried", color: "bg-warning/20 text-warning" },
  escalated: { label: "Escalated", color: "bg-destructive/20 text-destructive" },
};

const dotColor: Record<TaskActivityKind, string> = {
  created: "bg-muted-foreground",
  plan_submitted: "bg-info",
  plan_approved: "bg-success",
  plan_rejected: "bg-destructive",
  claimed: "bg-warning",
  completed: "bg-success",
  failed: "bg-destructive",
  session_linked: "bg-info",
  log: "bg-muted-foreground",
  retried: "bg-warning",
  escalated: "bg-destructive",
};

interface Props {
  activities: TaskActivity[];
  showTaskId?: boolean;
  /** External scroll container element (e.g. PageShell's scroll div). */
  scrollElement?: HTMLDivElement | null;
}

export default function ActivityTimeline({ activities, showTaskId = false, scrollElement }: Props) {
  const navigate = useNavigate();
  const hasScrolledRef = useRef(false);
  const prevCountRef = useRef(0);

  const virtualizer = useVirtualizer({
    count: activities.length,
    getScrollElement: () => scrollElement ?? null,
    estimateSize: () => 52,
    overscan: 15,
  });

  const scrollPhaseRef = useRef<"idle" | "pending" | "settling">("idle");
  const settleTotalRef = useRef(0);
  const settleAttemptsRef = useRef(0);
  const totalSize = virtualizer.getTotalSize();

  // Abort settling phase if the user scrolls during it
  useEffect(() => {
    if (!scrollElement) return;
    const onScroll = () => {
      if (scrollPhaseRef.current !== "idle") {
        // Check if the user scrolled away from the bottom
        const distFromBottom = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight;
        if (distFromBottom > 150) {
          scrollPhaseRef.current = "idle";
        }
      }
    };
    scrollElement.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollElement.removeEventListener("scroll", onScroll);
  }, [scrollElement]);

  // Trigger initial scroll-to-bottom when activities first arrive
  useEffect(() => {
    if (activities.length === 0 || !scrollElement || scrollPhaseRef.current !== "idle") return;
    scrollPhaseRef.current = "pending";
    settleAttemptsRef.current = 0;
    prevCountRef.current = activities.length;
  }, [activities.length, scrollElement]);

  // Keep scrolling to bottom until virtualizer measurements stabilise (max 10 rounds).
  useEffect(() => {
    if (!scrollElement) return;
    if (scrollPhaseRef.current === "idle") return;

    scrollElement.scrollTop = scrollElement.scrollHeight;

    if (scrollPhaseRef.current === "pending") {
      scrollPhaseRef.current = "settling";
      settleTotalRef.current = totalSize;
      settleAttemptsRef.current = 1;
      return;
    }

    settleAttemptsRef.current += 1;
    if (settleAttemptsRef.current > 10) {
      scrollPhaseRef.current = "idle";
    } else if (totalSize !== settleTotalRef.current) {
      settleTotalRef.current = totalSize;
    } else {
      scrollPhaseRef.current = "idle";
    }
  }, [totalSize, scrollElement, activities.length]);

  // When new activities arrive after initial settle, auto-scroll if near bottom
  useEffect(() => {
    if (scrollPhaseRef.current !== "idle" || activities.length === 0 || !scrollElement) return;
    if (activities.length <= prevCountRef.current) {
      prevCountRef.current = activities.length;
      return;
    }
    prevCountRef.current = activities.length;
    const nearBottom = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight < 120;
    if (nearBottom) {
      requestAnimationFrame(() => {
        scrollElement.scrollTop = scrollElement.scrollHeight;
      });
    }
  }, [activities.length, scrollElement]);

  if (activities.length === 0) {
    return (
      <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
        No activity yet
      </div>
    );
  }

  return (
    <div
      className="relative"
      style={{ height: virtualizer.getTotalSize(), width: "100%" }}
    >
      {virtualizer.getVirtualItems().map((vItem) => {
        const a = activities[vItem.index];
        const meta = kindMeta[a.kind] ?? kindMeta.log;
        const dot = dotColor[a.kind] ?? "bg-muted-foreground";
        const isLast = vItem.index === activities.length - 1;

        return (
          <div
            key={a.id}
            ref={virtualizer.measureElement}
            data-index={vItem.index}
            className="absolute left-0 top-0 w-full"
            style={{ transform: `translateY(${vItem.start}px)` }}
          >
            <div className="relative flex gap-3 pb-4">
              {/* Timeline rail */}
              <div className="flex flex-col items-center">
                <div className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${dot}`} />
                {!isLast && <div className="w-px flex-1 bg-border" />}
              </div>

              {/* Content */}
              <div className="flex-1 min-w-0 pb-1">
                <div className="flex items-center gap-2 flex-wrap">
                  {a.kind !== "session_linked" && (
                    <span className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${meta.color}`}>
                      {meta.label}
                    </span>
                  )}
                  <span className="text-xs text-muted-foreground">{a.agent}</span>
                  {showTaskId && (
                    <span className="text-[11px] text-muted-foreground font-mono">{a.taskId.slice(0, 8)}</span>
                  )}
                  <span className="text-xs text-muted-foreground ml-auto" title={a.timestamp}>
                    {relativeTime(a.timestamp)}
                  </span>
                </div>
                {a.message && a.kind !== "session_linked" && (
                  <p className="text-sm text-card-foreground mt-0.5 whitespace-pre-wrap">{a.message}</p>
                )}
                {a.kind === "session_linked" && a.sessionKey && (() => {
                  const parts = a.sessionKey!.split(":");
                  const agentName = parts.length >= 2 ? parts[1] : null;
                  return (
                    <button
                      onClick={() => {
                        // Prefer the Team tab deep-link when we have a
                        // jobId + taskId: lands in the per-run sidebar
                        // with this worker's session auto-selected.
                        // Falls back to the agent chat view (legacy
                        // path) only when the activity isn't task-bound.
                        if (a.jobId && a.taskId) {
                          navigate(`/jobs/${a.jobId}/team/${encodeURIComponent(a.taskId)}`);
                        } else if (agentName) {
                          navigate(`/agents/${encodeURIComponent(agentName)}?tab=Chats&session=${encodeURIComponent(a.sessionKey!)}`);
                        } else {
                          navigate(`/?session=${encodeURIComponent(a.sessionKey!)}`);
                        }
                      }}
                      className="inline-flex items-center gap-1 mt-1 text-xs text-info underline hover:text-info/80 cursor-pointer"
                    >
                      <ExternalLink className="w-3 h-3" />
                      {agentName ? `${agentName} session` : "Session linked"}
                    </button>
                  );
                })()}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
