/* eslint-disable react-refresh/only-export-components */
// Renders the runtime's internal task-completion event (a subagent or cron
// child finished; the runtime injects a user-role prompt telling the parent
// agent to announce the result). The raw prompt is internal plumbing --
// "Runtime context (internal): ... <<<BEGIN_UNTRUSTED_CHILD_RESULT>>>"
// -- and must never show verbatim in the operator's chat. UserMessage detects
// the header and renders each event as a regular agent-style message (the
// child agent's avatar, name, and layout via TeamChatMessageCard) with the
// child's result as the body and the task outcome as a coloured footer note.
import {
  TeamChatMessageCard,
  type TeamChatStatusNote,
} from "@/components/chat/TeamChatMessageCard";
import { startsWithInternalContextMarker } from "@/lib/internal-context-marker";

// The runtime emits the neutral marker; transcripts written before the rename
// carry the legacy Easy and OpenClaw spellings until the legacy conversion
// rewrites them, and a card that stopped matching those would show the raw
// internal block in the operator's chat for their whole history. All three are
// in lib/internal-context-marker.ts, pinned to the runtime's canon.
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
  if (!startsWithInternalContextMarker(text)) return null;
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

const OUTCOME_LABEL: Record<InternalTaskOutcome, string> = {
  ok: "Task completed",
  failed: "Task failed",
  warn: "Task ended",
};

function statusNoteFor(event: ParsedInternalTaskCompletion): TeamChatStatusNote {
  return {
    label: `${OUTCOME_LABEL[event.outcome]} — ${event.task}`,
    tone: event.outcome,
  };
}

export function InternalTaskCompletionCard({
  events,
  createdAt,
}: {
  events: ParsedInternalTaskCompletion[];
  createdAt?: Date;
}) {
  return (
    <div className="flex w-full flex-col gap-1.5">
      {events.map((event, i) => (
        <TeamChatMessageCard
          key={`${event.sessionKey ?? "event"}-${i}`}
          sourceSessionKey={event.sessionKey}
          text={event.result ?? event.statusLabel}
          createdAt={createdAt}
          statusNote={statusNoteFor(event)}
        />
      ))}
    </div>
  );
}
