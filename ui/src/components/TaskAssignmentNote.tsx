import { Flag } from "lucide-react";
import type { TaskAssignmentNote as Note } from "@/gateway/jobsApi";
import { NoticeText, NoticeTitle, noticeClassName } from "@/components/ui/notice";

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
      className={noticeClassName({ tone: flagged ? "warning" : "neutral", accent: flagged })}
    >
      {flagged && <Flag aria-hidden="true" />}
      <NoticeTitle>
        Assigned to {assignee}
      </NoticeTitle>
      {named.length > 0 && (
        <NoticeText>
          This job names {named.join(", ")} for its work, and {assignee} is not one of them.
        </NoticeText>
      )}
      {specialists.length > 0 && (
        <NoticeText>
          {specialists.length === 1 ? "A specialist" : "Specialists"} for this kind of work {specialists.length === 1 ? "was" : "were"} on the roster: {specialists.join(", ")}.
        </NoticeText>
      )}
      <p className="text-foreground">{note.reason ? `Reason given: ${note.reason}` : "No reason was given."}</p>
    </section>
  );
}
