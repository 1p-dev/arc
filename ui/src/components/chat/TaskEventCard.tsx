/* eslint-disable react-refresh/only-export-components */
import { Check, X, MinusCircle, ExternalLink } from "lucide-react";
import { useNavigate } from "react-router-dom";

export type TaskEventType = "completed" | "failed" | "dropped";

interface TaskEventCardProps {
  type: TaskEventType;
  taskId: string;
  jobId: string;
  taskTitle: string;
  reason?: string;
}

/**
 * Renders the wake-nudge marker that the platform injects into a
 * coordinator session after a worker calls task_complete /
 * task_fail / task_drop. The plugin emits a synthetic user-role
 * message of the form:
 *
 *   [[oc:task-event]] {"type":"completed","taskId":"...","jobId":"...","taskTitle":"...","reason":"..."}
 *
 * `UserMessage` detects the marker and swaps the raw text for this
 * card. The card visually distinguishes the three outcomes (green
 * tick / red X / amber skip) and offers a deep-link to the task's
 * session in the Team tab.
 */
export function TaskEventCard({ type, taskId, jobId, taskTitle, reason }: TaskEventCardProps) {
  const navigate = useNavigate();

  // Tailwind class sets per outcome. CSS vars come from the shared
  // status palette already used by ToolsLoadedCard / task-status badges.
  const VARIANTS: Record<TaskEventType, {
    label: string;
    icon: typeof Check;
    cls: string;       // pill colour
    iconCls: string;   // inner icon bubble
  }> = {
    completed: {
      label: "Task completed",
      icon: Check,
      cls: "border-[hsl(var(--status-done)/0.3)] bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]",
      iconCls: "bg-[hsl(var(--status-done)/0.18)]",
    },
    failed: {
      label: "Task failed",
      icon: X,
      cls: "border-destructive/30 bg-destructive/12 text-destructive",
      iconCls: "bg-destructive/18",
    },
    dropped: {
      label: "Task dropped",
      icon: MinusCircle,
      cls: "border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]",
      iconCls: "bg-[hsl(var(--status-warn)/0.18)]",
    },
  };

  const variant = VARIANTS[type];
  const Icon = variant.icon;

  return (
    <div className="flex w-full justify-start">
      <div className={`inline-flex max-w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${variant.cls}`}>
        <span className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${variant.iconCls}`}>
          <Icon className="h-3 w-3" strokeWidth={3} />
        </span>
        <span className="font-medium shrink-0">{variant.label}</span>
        <span className="truncate opacity-80">— {taskTitle}</span>
        {reason && (
          <span className="hidden md:inline truncate opacity-60" title={reason}>
            · {reason}
          </span>
        )}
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

const MARKER = "[[oc:task-event]]";

export interface ParsedTaskEvent {
  type: TaskEventType;
  taskId: string;
  jobId: string;
  taskTitle: string;
  reason?: string;
}

/**
 * Detects the task-event wake marker on a user message and parses its
 * payload. Returns null when the message is a normal user message, or
 * when the payload is missing required fields (taskId / jobId / type).
 *
 * Only the JSON line is parsed; any guidance text that follows the
 * payload on subsequent lines is intentionally discarded -- it's the
 * coordinator's recovery-ladder instruction to itself, not something
 * the operator needs in the chat view.
 */
export function parseTaskEventMarker(text: string): ParsedTaskEvent | null {
  if (!text.startsWith(MARKER)) return null;
  const newlineIdx = text.indexOf("\n");
  const firstLine = newlineIdx === -1 ? text : text.slice(0, newlineIdx);
  const jsonPart = firstLine.slice(MARKER.length).trim();
  try {
    const data = JSON.parse(jsonPart);
    const type = data?.type;
    if (type !== "completed" && type !== "failed" && type !== "dropped") return null;
    const taskId = typeof data?.taskId === "string" ? data.taskId : "";
    const jobId = typeof data?.jobId === "string" ? data.jobId : "";
    if (!taskId || !jobId) return null;
    return {
      type,
      taskId,
      jobId,
      taskTitle: typeof data?.taskTitle === "string" ? data.taskTitle : "(untitled)",
      reason: typeof data?.reason === "string" ? data.reason : undefined,
    };
  } catch {
    return null;
  }
}
