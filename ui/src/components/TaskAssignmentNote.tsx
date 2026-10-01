import { Flag } from "lucide-react";
import type { TaskAssignmentNote as Note } from "@/gateway/jobsApi";

/**
 * Why a task went to its assignee, when the runtime asked the claim to say
 * (#641): the job named other agents, or the generic worker took work a
 * specialist on the roster declares as its domain. Renders nothing when the
 * claim needed no note.
 */
export default function TaskAssignmentNote({ note, assignee }: { note?: Note; assignee?: string }) {
  if (!note || !assignee) return null;
  const named = note.namedAgents ?? [];
  const specialists = note.matchingSpecialists ?? [];
  if (named.length === 0 && specialists.length === 0 && !note.reason) return null;
  const flagged = named.length > 0 || specialists.length > 0;

  return (
    <section
      aria-label="Assignment"
      className={`rounded-lg border px-3 py-2 text-xs space-y-1 ${flagged ? "border-warning/40 bg-warning/10" : "border-border bg-muted/40"}`}
    >
      <p className="flex items-center gap-1.5 font-medium text-foreground">
        {flagged && <Flag className="w-3.5 h-3.5 text-warning shrink-0" aria-hidden="true" />}
        Assigned to {assignee}
      </p>
      {named.length > 0 && (
        <p className="text-muted-foreground">
          This job names {named.join(", ")} for its work, and {assignee} is not one of them.
        </p>
      )}
      {specialists.length > 0 && (
        <p className="text-muted-foreground">
          {specialists.length === 1 ? "A specialist" : "Specialists"} for this kind of work {specialists.length === 1 ? "was" : "were"} on the roster: {specialists.join(", ")}.
        </p>
      )}
      <p className="text-foreground">{note.reason ? `Reason given: ${note.reason}` : "No reason was given."}</p>
    </section>
  );
}
