/* eslint-disable react-refresh/only-export-components */
// Renders the runtime's internal task-completion event (a subagent or cron
// child finished; the runtime injects a user-role prompt telling the parent
// agent to announce the result). The raw prompt is internal plumbing --
// "OpenClaw runtime context (internal): ... <<<BEGIN_UNTRUSTED_CHILD_RESULT>>>"
// -- and must never show verbatim in the operator's chat. UserMessage detects
// the header and swaps the text for one compact card per event: outcome pill,
// task label, sending session link, and the child's result behind a toggle
// (the parent agent's own announcement follows as a normal assistant message,
// so the result here is reference material, collapsed by default).
import { useState } from "react";
import { Check, ChevronDown, ChevronRight, ExternalLink, TriangleAlert, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useNavigate } from "react-router-dom";

const REACT_MARKDOWN_PLUGINS = [remarkGfm];

const HEADER_RE = /^\s*OpenClaw runtime context \(internal\):/;
const EVENT_MARKER = "[Internal task completion event]";
const RESULT_BEGIN = "<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>";
const RESULT_END = "<<<END_UNTRUSTED_CHILD_RESULT>>>";

export type InternalTaskOutcome = "ok" | "failed" | "warn";

export interface ParsedInternalTaskCompletion {
  outcome: InternalTaskOutcome;
  statusLabel: string;
  task: string;
  source?: string;
  sessionKey?: string;
  result?: string;
}

function readField(block: string, name: string): string | undefined {
  const match = block.match(new RegExp(`^${name}:[ \\t]*(.+)$`, "m"));
  return match?.[1]?.trim() || undefined;
}

function classifyStatus(statusLabel: string): InternalTaskOutcome {
  const s = statusLabel.toLowerCase();
  if (/(error|fail)/.test(s)) return "failed";
  if (/timeout/.test(s)) return "warn";
  if (/(success|completed|\bok\b)/.test(s)) return "ok";
  return "warn";
}

/**
 * Detects the internal task-completion prompt on a user message and parses
 * every event block it carries (multiple events are joined with `---`).
 * Returns null for normal user messages or when no block parses, so the
 * message falls through to the next renderer (team-chat card via provenance).
 */
export function parseInternalTaskCompletionMarker(
  text: string,
): ParsedInternalTaskCompletion[] | null {
  if (!HEADER_RE.test(text)) return null;
  const events: ParsedInternalTaskCompletion[] = [];
  const parts = text.split(EVENT_MARKER).slice(1);
  for (const block of parts) {
    const statusLabel = readField(block, "status") ?? "unknown";
    const beginIdx = block.indexOf(RESULT_BEGIN);
    const endIdx = block.indexOf(RESULT_END);
    const result =
      beginIdx >= 0 && endIdx > beginIdx
        ? block.slice(beginIdx + RESULT_BEGIN.length, endIdx).trim()
        : undefined;
    events.push({
      outcome: classifyStatus(statusLabel),
      statusLabel,
      task: readField(block, "task") ?? "(untitled)",
      source: readField(block, "source"),
      sessionKey: readField(block, "session_key"),
      result: result && result !== "(no output)" ? result : undefined,
    });
  }
  return events.length > 0 ? events : null;
}

const VARIANTS: Record<InternalTaskOutcome, { label: string; icon: typeof Check; cls: string; iconCls: string }> = {
  ok: {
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
  warn: {
    label: "Task ended",
    icon: TriangleAlert,
    cls: "border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]",
    iconCls: "bg-[hsl(var(--status-warn)/0.18)]",
  },
};

function sessionChatPath(sessionKey?: string): string | null {
  if (!sessionKey) return null;
  const parts = sessionKey.split(":").filter(Boolean);
  if (parts[0] !== "agent" || parts.length < 3) return null;
  return `/chat/${parts.map(encodeURIComponent).join("/")}`;
}

function InternalTaskCompletionEvent({ event }: { event: ParsedInternalTaskCompletion }) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const variant = VARIANTS[event.outcome];
  const Icon = variant.icon;
  const path = sessionChatPath(event.sessionKey);
  const agentId = event.sessionKey?.split(":").filter(Boolean)[1];

  return (
    <div className="flex w-full flex-col items-start">
      <div className={`inline-flex max-w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${variant.cls}`}>
        <span className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${variant.iconCls}`}>
          <Icon className="h-3 w-3" strokeWidth={3} />
        </span>
        <span className="font-medium shrink-0">{variant.label}</span>
        <span className="truncate opacity-80">— {event.task}</span>
        {agentId && (
          <span className="hidden md:inline truncate opacity-60" title={event.sessionKey}>
            · {agentId}
          </span>
        )}
        {event.result && (
          <button
            onClick={() => setExpanded((v) => !v)}
            className="ml-1 inline-flex shrink-0 items-center gap-1 underline opacity-80 hover:opacity-100"
            title={expanded ? "Hide the result" : "Show the result"}
          >
            {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            Result
          </button>
        )}
        {path && (
          <button
            onClick={() => navigate(path)}
            className="ml-1 inline-flex shrink-0 items-center gap-1 underline opacity-80 hover:opacity-100"
            title="Open the session that ran this task"
          >
            <ExternalLink className="h-3 w-3" />
            Open
          </button>
        )}
      </div>
      {expanded && event.result && (
        <div className="mt-1 max-w-[95vw] sm:max-w-[80%] rounded-lg border border-dashed border-border bg-muted/30 px-3.5 py-2 text-sm leading-relaxed text-foreground [&_a]:underline [&_p+p]:mt-2">
          <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS}>{event.result}</ReactMarkdown>
        </div>
      )}
    </div>
  );
}

export function InternalTaskCompletionCard({
  events,
}: {
  events: ParsedInternalTaskCompletion[];
}) {
  return (
    <div className="flex w-full flex-col gap-1.5">
      {events.map((event, i) => (
        <InternalTaskCompletionEvent key={`${event.sessionKey ?? "event"}-${i}`} event={event} />
      ))}
    </div>
  );
}
