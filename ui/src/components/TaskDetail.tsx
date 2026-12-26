import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ExternalLink, RotateCcw, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { useJobsApi, type Task, type TaskActivity } from "@/gateway/jobsApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import ActivityTimeline from "./ActivityTimeline";
import ArtifactViewer from "./ArtifactViewer";
import TaskAssignmentNote from "./TaskAssignmentNote";

interface Props {
  task: Task;
  jobId: string;
  onClose: () => void;
}

function statusLabel(status: Task["status"]): { text: string; cls: string } {
  switch (status) {
    case "pending":
      return { text: "Pending", cls: "bg-muted text-muted-foreground" };
    case "planning":
      return { text: "Plan submitted", cls: "bg-info/20 text-info" };
    case "approved":
      return { text: "Approved", cls: "bg-success/20 text-success" };
    case "claimed":
      return { text: "Working", cls: "bg-warning/20 text-warning" };
    case "done":
      return { text: "Done", cls: "bg-success/20 text-success" };
    case "failed":
      return { text: "Failed", cls: "bg-destructive/20 text-destructive" };
    case "dropped":
      return { text: "Dropped", cls: "bg-muted text-muted-foreground" };
    case "cancelled":
      return { text: "Cancelled", cls: "bg-destructive/20 text-destructive" };
    default:
      return { text: status, cls: "bg-muted text-muted-foreground" };
  }
}

export default function TaskDetail({ task, jobId, onClose }: Props) {
  const api = useJobsApi();
  const navigate = useNavigate();
  const [activities, setActivities] = useState<TaskActivity[]>([]);

  const loadActivities = useCallback(() => {
    api.getActivities(jobId, task.id).then(setActivities).catch(() => {});
  }, [api, jobId, task.id]);

  useEffect(() => {
    loadActivities();
  }, [loadActivities]);

  useVisiblePolling(loadActivities, true, 10_000);

  const [retrying, setRetrying] = useState(false);
  const canRetry = task.status === "failed";

  const handleRetry = async () => {
    setRetrying(true);
    try {
      await api.retryTask(task.id, jobId, "Retried from task detail");
      onClose();
    } catch {
      setRetrying(false);
    }
  };

  const status = statusLabel(task.status);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />

      <div className="relative bg-card border border-border rounded-xl shadow-xl w-full max-w-2xl max-h-[80vh] flex flex-col mx-4">
        <div className="flex items-start justify-between px-5 py-4 border-b border-border">
          <div className="flex-1 min-w-0">
            <h3 className="text-sm font-semibold text-foreground truncate">{task.title}</h3>
            <div className="flex items-center gap-2 mt-0.5">
              {task.assignedTo && <span className="text-xs text-muted-foreground">Assigned to {task.assignedTo}</span>}
              {task.status !== "done" && task.status !== "failed" && (
                <span className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${status.cls}`}>{status.text}</span>
              )}
              {task.sessionKey && (
                <button
                  onClick={() => {
                    // Open this task's worker session in the Team tab on
                    // the job page. The Team panel reads the task id from
                    // the path and auto-selects the matching sidebar row,
                    // landing you on the right conversation with the rest
                    // of the run's sessions still in the sidebar. Close
                    // the modal first so the user lands on the new view
                    // rather than the same task card overlay.
                    onClose();
                    navigate(`/jobs/${jobId}/team/${encodeURIComponent(task.id)}`);
                  }}
                  className="inline-flex items-center gap-1 text-xs text-info underline hover:text-info/80 cursor-pointer"
                >
                  <ExternalLink className="w-3 h-3" />
                  Open session
                </button>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 ml-3 shrink-0 self-center">
            {task.status === "done" && (
              <div className="w-8 h-8 rounded-full bg-success flex items-center justify-center">
                <svg className="w-5 h-5 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </div>
            )}
            {task.status === "failed" && (
              <>
                <div className="w-8 h-8 rounded-full bg-warning flex items-center justify-center">
                  <svg className="w-5 h-5 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="12" y1="9" x2="12" y2="13" />
                    <line x1="12" y1="17" x2="12.01" y2="17" />
                  </svg>
                </div>
                {canRetry && (
                  <button
                    onClick={handleRetry}
                    disabled={retrying}
                    className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg bg-warning text-white font-medium hover:bg-warning/90 transition-colors disabled:opacity-50"
                  >
                    <RotateCcw className={`w-3.5 h-3.5${retrying ? " animate-spin" : ""}`} />
                    {retrying ? "Retrying..." : "Retry"}
                  </button>
                )}
              </>
            )}
            <button onClick={onClose} className="text-muted-foreground hover:text-foreground transition-colors p-1 rounded-lg hover:bg-muted">
              <X className="w-6 h-6" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          <TaskAssignmentNote note={task.assignment} assignee={task.assignedTo} />

          {task.description && (
            <div>
              <p className="text-xs font-medium text-muted-foreground mb-1">Description</p>
              <div className="prose prose-sm dark:prose-invert max-w-none text-foreground text-[15px] prose-p:my-1 prose-ul:my-1 prose-ol:my-1 prose-li:my-0 prose-headings:text-foreground prose-headings:text-[15px] prose-headings:mt-2 prose-headings:mb-1">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{task.description}</ReactMarkdown>
              </div>
            </div>
          )}

          {task.result && (
            <div>
              <p className="text-xs font-medium text-muted-foreground mb-1">Result</p>
              <pre className="bg-muted rounded-lg p-3 text-xs text-foreground overflow-x-auto whitespace-pre-wrap font-mono">{task.result}</pre>
            </div>
          )}

          {task.artifacts && task.artifacts.length > 0 && <ArtifactViewer artifacts={task.artifacts} />}

          <div>
            <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">Activity</h4>
            <ActivityTimeline activities={activities} />
          </div>
        </div>
      </div>
    </div>
  );
}

