/* eslint-disable react-refresh/only-export-components */
import { Ban, ExternalLink } from "lucide-react";
import { useNavigate } from "react-router-dom";

interface JobCancelledCardProps {
  jobId: string;
  actor?: string;
  reason?: string;
}

export function JobCancelledCard({ jobId, actor, reason }: JobCancelledCardProps) {
  const navigate = useNavigate();

  return (
    <div className="flex w-full justify-start">
      <div className="inline-flex max-w-full items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-destructive/15">
          <Ban className="h-3 w-3" strokeWidth={3} />
        </span>
        <span className="font-medium shrink-0">Job cancelled</span>
        <span className="truncate opacity-80">{jobId}</span>
        {reason && (
          <span className="hidden md:inline truncate opacity-70" title={reason}>
            - {reason}
          </span>
        )}
        {actor && (
          <span className="hidden lg:inline truncate opacity-60" title={actor}>
            by {actor}
          </span>
        )}
        <button
          onClick={() => navigate(`/jobs/${jobId}/team`)}
          className="ml-1 inline-flex shrink-0 items-center gap-1 underline opacity-80 hover:opacity-100"
          title="Open this job in the Team tab"
        >
          <ExternalLink className="h-3 w-3" />
          Open
        </button>
      </div>
    </div>
  );
}

const MARKER = "[[oc:job-cancelled]]";

export interface ParsedJobCancelled {
  jobId: string;
  actor?: string;
  reason?: string;
}

export function parseJobCancelledMarker(text: string): ParsedJobCancelled | null {
  if (!text.startsWith(MARKER)) return null;

  const jobMatch = text.match(/\bJob\s+([0-9a-fA-F-]{36})\s+has been cancelled(?:\s+by\s+(.+?))?\./);
  if (!jobMatch) return null;

  const reasonMatch = text.match(/^Reason:\s*(.+)$/m);
  return {
    jobId: jobMatch[1],
    actor: jobMatch[2]?.trim(),
    reason: reasonMatch?.[1]?.trim(),
  };
}
