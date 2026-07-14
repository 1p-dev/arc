/* eslint-disable react-refresh/only-export-components */
import { Ban, RotateCcw } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { WorkerTaskCard } from "@/components/chat/WorkerTaskCard";

const FOLLOW_UP_MARKER = "[[oc:silent-exit-reminder]]";
const CANCELLED_MARKER = "[[oc:worker-cancelled]]";

export type ParsedWorkerRuntimeNotice =
  | { kind: "follow-up"; taskId: string; jobId: string }
  | { kind: "cancelled"; reason?: string };

function markerRemainder(text: string, marker: string): string | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(marker)) return null;
  return trimmed.slice(marker.length);
}

/** Parses worker-only recovery and cancellation prompts without exposing their instructions. */
export function parseWorkerRuntimeNotice(text: string): ParsedWorkerRuntimeNotice | null {
  const followUp = markerRemainder(text, FOLLOW_UP_MARKER);
  if (followUp !== null) {
    const firstLine = followUp.split(/\r?\n/, 1)[0].trim();
    try {
      const data: unknown = JSON.parse(firstLine);
      if (!data || typeof data !== "object") return null;
      const record = data as Record<string, unknown>;
      if (typeof record.taskId !== "string" || typeof record.jobId !== "string") return null;
      return { kind: "follow-up", taskId: record.taskId, jobId: record.jobId };
    } catch {
      return null;
    }
  }

  const cancelled = markerRemainder(text, CANCELLED_MARKER);
  if (cancelled === null) return null;
  const reason = cancelled.match(/^Reason:\s*(.+)$/m)?.[1]?.trim();
  return { kind: "cancelled", ...(reason ? { reason } : {}) };
}

export function WorkerRuntimeNoticeCard({ notice }: { notice: ParsedWorkerRuntimeNotice }) {
  const navigate = useNavigate();

  if (notice.kind === "follow-up") {
    return (
      <WorkerTaskCard
        title="Task follow-up"
        toggleLabel="Toggle task follow-up details"
        icon={RotateCcw}
        tone="warning"
        reference={notice.taskId.slice(0, 8)}
        summary="Worker was prompted to close the task"
        action={{
          label: "Open task",
          title: "Open this task in the Team tab",
          onClick: () => navigate(`/jobs/${notice.jobId}/team/${encodeURIComponent(notice.taskId)}`),
        }}
      >
        <p className="px-3 py-2 text-sm text-muted-foreground">
          The worker stopped without completing or failing the task. The runtime asked it to continue and close the task.
        </p>
      </WorkerTaskCard>
    );
  }

  return (
    <WorkerTaskCard
      title="Worker cancelled"
      toggleLabel="Toggle worker cancellation details"
      icon={Ban}
      tone="danger"
      summary={notice.reason}
    >
      {notice.reason && (
        <p className="px-3 py-2 text-sm text-muted-foreground">
          <span className="font-medium text-foreground">Reason:</span> {notice.reason}
        </p>
      )}
    </WorkerTaskCard>
  );
}
