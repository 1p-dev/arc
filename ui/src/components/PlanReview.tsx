import { useState } from "react";
import { Check, X, XCircle } from "lucide-react";
import { useJobsApi, type Task } from "@/gateway/jobsApi";

interface Props {
  task: Task;
  jobId: string;
  onClose: () => void;
}

export default function PlanReview({ task, jobId, onClose }: Props) {
  const api = useJobsApi();
  const [reason, setReason] = useState("");
  const [loading, setLoading] = useState(false);

  const approve = async () => {
    setLoading(true);
    try {
      await api.approvePlan(task.id, jobId);
      onClose();
    } catch {
      setLoading(false);
    }
  };

  const reject = async () => {
    if (!reason.trim()) return;
    setLoading(true);
    try {
      await api.rejectPlan(task.id, jobId, reason);
      onClose();
    } catch {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />

      <div className="relative bg-card border border-border rounded-xl shadow-xl w-full max-w-2xl max-h-[80vh] flex flex-col mx-4">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Review Plan</h3>
            <p className="text-xs text-muted-foreground mt-0.5">{task.title}</p>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground transition-colors">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {task.description && (
            <div>
              <p className="text-xs font-medium text-muted-foreground mb-1">Task description</p>
              <p className="text-sm text-foreground">{task.description}</p>
            </div>
          )}

          <div>
            <p className="text-xs font-medium text-muted-foreground mb-1">Submitted plan</p>
            <pre className="bg-muted rounded-lg p-3 text-xs text-foreground overflow-x-auto whitespace-pre-wrap font-mono">
              {task.plan ?? "(no plan text)"}
            </pre>
          </div>

          <div>
            <p className="text-xs font-medium text-muted-foreground mb-1">Rejection reason (required to reject)</p>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Be specific so the agent can revise..."
              className="w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-2 focus:ring-ring resize-y min-h-[80px]"
            />
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-border">
          <button
            onClick={reject}
            disabled={loading || !reason.trim()}
            className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-destructive text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
          >
            <XCircle className="w-4 h-4" />
            Reject
          </button>
          <button
            onClick={approve}
            disabled={loading}
            className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-full bg-primary text-primary-foreground hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            <Check className="w-4 h-4" />
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}

