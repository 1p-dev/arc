/* eslint-disable react-refresh/only-export-components */
import { ClipboardList } from "lucide-react";
import { useNavigate } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { WorkerTaskCard } from "@/components/chat/WorkerTaskCard";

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
  const summary = brief
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^First:\s*skills_load\b/i.test(line))
    ?.replace(/^Task:\s*/i, "");

  return (
    <WorkerTaskCard
      title="Task assigned"
      toggleLabel="Toggle task brief"
      icon={ClipboardList}
      tone="info"
      reference={shortTask}
      summary={summary}
      action={{
        label: "Open task",
        title: "Open this task in the Team tab",
        onClick: () => navigate(`/jobs/${jobId}/team/${encodeURIComponent(taskId)}`),
      }}
    >
      {brief.trim().length > 0 && (
        <div
          className="prose prose-sm dark:prose-invert max-w-none px-3 py-2 text-foreground
                     prose-headings:text-foreground prose-strong:text-foreground
                     prose-p:my-1 prose-ul:my-1 prose-ol:my-1"
        >
          <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS}>{brief}</ReactMarkdown>
        </div>
      )}
    </WorkerTaskCard>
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
  const markerIndex = text.indexOf(MARKER);
  if (markerIndex < 0) return null;
  const prefix = text.slice(0, markerIndex);
  if (prefix.trim() && !/^\s*\[Team Chat Message\]\s*:\s*$/i.test(prefix)) return null;

  const markedText = text.slice(markerIndex);
  const newlineIdx = markedText.indexOf("\n");
  const firstLine = newlineIdx === -1 ? markedText : markedText.slice(0, newlineIdx);
  const rest = newlineIdx === -1 ? "" : markedText.slice(newlineIdx + 1);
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
