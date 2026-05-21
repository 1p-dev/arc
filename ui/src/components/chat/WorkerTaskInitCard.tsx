/* eslint-disable react-refresh/only-export-components */
import { ClipboardList, ExternalLink } from "lucide-react";
import { useNavigate } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Module-level stable reference -- inline `[remarkGfm]` literals defeat
// ReactMarkdown's memoisation and rebuild the DOM on every parent render.
const REACT_MARKDOWN_PLUGINS = [remarkGfm];

interface WorkerTaskInitCardProps {
  taskId: string;
  jobId: string;
  brief: string;
}

/**
 * Renders the synthetic boot message that `task_spawn_worker` injects at
 * the head of a worker session. The raw message is a marker line +
 * "IMPORTANT FIRST STEP" boilerplate + the actual brief; this card hides
 * the boilerplate and surfaces the brief plus a deep-link to the task
 * inside the Team tab.
 *
 * The plugin emits a user-role message of the form:
 *   `[[oc:worker-task-init]] {"taskId":"...","jobId":"..."}
 *
 *    IMPORTANT FIRST STEP: ...
 *
 *    --- BRIEF FOLLOWS ---
 *    <actual brief markdown>`
 *
 * which `UserMessage` detects and replaces with this card.
 */
export function WorkerTaskInitCard({ taskId, jobId, brief }: WorkerTaskInitCardProps) {
  const navigate = useNavigate();
  const shortTask = taskId.slice(0, 8);

  return (
    <div className="flex w-full justify-start">
      <div className="w-full max-w-3xl rounded-lg border border-border bg-card shadow-sm">
        {/* Header */}
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-info/15">
            <ClipboardList className="h-3 w-3 text-info" />
          </span>
          <span className="text-xs font-semibold text-foreground">Task assigned</span>
          <span className="text-[11px] font-mono text-muted-foreground">{shortTask}</span>
          <button
            onClick={() => navigate(`/jobs/${jobId}/team/${encodeURIComponent(taskId)}`)}
            className="ml-auto inline-flex items-center gap-1 text-[11px] text-info underline hover:text-info/80"
            title="Open this task in the Team tab"
          >
            <ExternalLink className="h-3 w-3" />
            Open task
          </button>
        </div>

        {/* Brief */}
        {brief.trim().length > 0 && (
          <div
            className="prose prose-sm dark:prose-invert max-w-none px-3 py-2 text-foreground
                       prose-headings:text-foreground prose-strong:text-foreground
                       prose-p:my-1 prose-ul:my-1 prose-ol:my-1"
          >
            <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS}>{brief}</ReactMarkdown>
          </div>
        )}
      </div>
    </div>
  );
}

const MARKER = "[[oc:worker-task-init]]";
const BRIEF_DELIMITER = "--- BRIEF FOLLOWS ---";

export interface ParsedWorkerTaskInit {
  taskId: string;
  jobId: string;
  brief: string;
}

/**
 * Detects the worker-task-init boot marker on a user message and parses
 * its payload + brief. Returns null when the message is a normal user
 * message.
 *
 * The boilerplate "IMPORTANT FIRST STEP" between the marker line and the
 * brief delimiter is intentionally discarded -- it's an LLM instruction,
 * not something the operator needs to read.
 */
export function parseWorkerTaskInitMarker(text: string): ParsedWorkerTaskInit | null {
  if (!text.startsWith(MARKER)) return null;
  const newlineIdx = text.indexOf("\n");
  const firstLine = newlineIdx === -1 ? text : text.slice(0, newlineIdx);
  const rest = newlineIdx === -1 ? "" : text.slice(newlineIdx + 1);
  const jsonPart = firstLine.slice(MARKER.length).trim();
  let taskId = "";
  let jobId = "";
  try {
    const data = JSON.parse(jsonPart);
    taskId = typeof data?.taskId === "string" ? data.taskId : "";
    jobId = typeof data?.jobId === "string" ? data.jobId : "";
  } catch {
    return null;
  }
  if (!taskId || !jobId) return null;

  // Slice everything after the brief delimiter when present; otherwise
  // fall back to the full remainder so an older / mis-formatted message
  // still surfaces something.
  const delimIdx = rest.indexOf(BRIEF_DELIMITER);
  const brief = delimIdx === -1
    ? rest.trim()
    : rest.slice(delimIdx + BRIEF_DELIMITER.length).trim();

  return { taskId, jobId, brief };
}
