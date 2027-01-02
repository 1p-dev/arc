// Renders the runtime's internal task-completion event (a subagent or cron
// child finished; the runtime injects a user-role prompt telling the parent
// agent to announce the result). The raw prompt is internal plumbing --
// "Runtime context (internal): ... <<<BEGIN_UNTRUSTED_CHILD_RESULT>>>"
// -- and must never show verbatim in the operator's chat. UserMessage detects
// the header (lib/internal-task-completion.ts) and renders each event as a
// regular agent-style message (the child agent's avatar, name, and layout via
// TeamChatMessageCard) with the child's result as the body and the task
// outcome as a coloured footer note.
import {
  TeamChatMessageCard,
  type TeamChatStatusNote,
} from "@/components/chat/TeamChatMessageCard";
import {
  formatDroppedTaskResults,
  type InternalTaskOutcome,
  type ParsedInternalTaskCompletion,
} from "@/lib/internal-task-completion";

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
  droppedCount = 0,
  createdAt,
}: {
  events: ParsedInternalTaskCompletion[];
  droppedCount?: number;
  createdAt?: Date;
}) {
  return (
    <div className="flex w-full flex-col gap-1.5">
      {droppedCount > 0 ? (
        <p
          className="text-xs font-medium text-[hsl(var(--tone-warning-fg))]"
          data-task-completion-dropped={droppedCount}
        >
          {formatDroppedTaskResults(droppedCount)}
        </p>
      ) : null}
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
