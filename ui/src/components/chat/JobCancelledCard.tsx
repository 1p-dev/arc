/* eslint-disable react-refresh/only-export-components */
import { Ban, ExternalLink } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Notice } from "@/components/ui/notice";

interface JobCancelledCardProps {
  jobId: string;
  actor?: string;
  reason?: string;
}

export function JobCancelledCard({ jobId, actor, reason }: JobCancelledCardProps) {
  const navigate = useNavigate();

  return (
    <div className="flex w-full justify-start">
      <Notice compact tone="danger">
        <Ban aria-hidden="true" strokeWidth={3} />
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-semibold shrink-0">Job cancelled</span>
          <span className="truncate text-muted-foreground">{jobId}</span>
          {reason && (
            <span className="hidden md:inline truncate text-muted-foreground" title={reason}>
              - {reason}
            </span>
          )}
          {actor && (
            <span className="hidden lg:inline truncate text-muted-foreground" title={actor}>
              by {actor}
            </span>
          )}
          <button
            onClick={() => navigate(`/jobs/${jobId}/team`)}
            className="ml-1 inline-flex shrink-0 items-center gap-1 text-muted-foreground underline hover:text-foreground"
            title="Open this job in the Team tab"
          >
            <ExternalLink className="h-3 w-3" />
            Open
          </button>
        </div>
      </Notice>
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
