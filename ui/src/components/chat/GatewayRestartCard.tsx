/* eslint-disable react-refresh/only-export-components */
import { RefreshCw, ExternalLink } from "lucide-react";
import { useNavigate } from "react-router-dom";

interface GatewayRestartCardProps {
  taskId: string;
  jobId: string;
  taskTitle: string;
  jobTitle?: string;
}

/**
 * Renders the resume nudge the webchat client injects into a worker
 * session after the runtime restarts mid-task. The client emits a
 * user-role message of the form:
 *
 *   [[oc:gateway-restart]] {"taskId":"...","jobId":"...","taskTitle":"...","jobTitle":"..."}
 *
 *   [Runtime restart] The runtime restarted while you were working on ...
 *
 * `UserMessage` detects the marker and swaps the raw text for this card.
 * The human-readable instruction after the marker is the LLM's copy; the
 * operator just needs to know a restart happened and which task resumed.
 */
export function GatewayRestartCard({ taskId, jobId, taskTitle, jobTitle }: GatewayRestartCardProps) {
  const navigate = useNavigate();

  return (
    <div className="flex w-full justify-start">
      <div
        className="inline-flex max-w-full items-center gap-2 rounded-lg border
                   border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)]
                   px-3 py-1.5 text-xs text-[hsl(var(--tone-warning-fg))]"
      >
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--status-warn)/0.18)]">
          <RefreshCw className="h-3 w-3" strokeWidth={2.5} />
        </span>
        <span className="font-medium shrink-0">Runtime restarted</span>
        <span className="truncate opacity-80">
          — resumed “{taskTitle}”{jobTitle ? ` in ${jobTitle}` : ""}
        </span>
        <button
          onClick={() => navigate(`/jobs/${jobId}/team/${encodeURIComponent(taskId)}`)}
          className="ml-1 inline-flex shrink-0 items-center gap-1 underline opacity-80 hover:opacity-100"
          title="Open this task in the Team tab"
        >
          <ExternalLink className="h-3 w-3" />
          Open
        </button>
      </div>
    </div>
  );
}

const MARKER = "[[oc:gateway-restart]]";

export interface ParsedGatewayRestart {
  taskId: string;
  jobId: string;
  taskTitle: string;
  jobTitle?: string;
}

/**
 * Detects the gateway-restart resume marker on a user message and parses
 * its payload. Returns null when the message is a normal user message or
 * the payload is missing required ids.
 */
export function parseGatewayRestartMarker(text: string): ParsedGatewayRestart | null {
  if (!text.startsWith(MARKER)) return null;
  const newlineIdx = text.indexOf("\n");
  const firstLine = newlineIdx === -1 ? text : text.slice(0, newlineIdx);
  const jsonPart = firstLine.slice(MARKER.length).trim();
  try {
    const data = JSON.parse(jsonPart);
    const taskId = typeof data?.taskId === "string" ? data.taskId : "";
    const jobId = typeof data?.jobId === "string" ? data.jobId : "";
    if (!taskId || !jobId) return null;
    return {
      taskId,
      jobId,
      taskTitle: typeof data?.taskTitle === "string" ? data.taskTitle : "(untitled)",
      jobTitle: typeof data?.jobTitle === "string" ? data.jobTitle : undefined,
    };
  } catch {
    return null;
  }
}
