/* eslint-disable react-refresh/only-export-components */
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { KnownSession } from "@/hooks/useKnownSession";
import { cn } from "@/lib/utils";

/**
 * Which session this is, where every agent on screen may be the same one: its
 * role in arc's teams, its position's label, the team it is in and the team
 * it leads, and its short line. One module, so the strip's popup, the team map
 * and a team-chat card say the same thing about the same session. A session
 * outside an arc has no role and no team, and draws nothing here but its line.
 */

/** The small outlined pill the popups mark a chat with: "Parent chat", a role. */
export const SESSION_PILL_CLASS =
  "shrink-0 rounded-full border border-border px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide text-muted-foreground";

/** Arc's roles in words (`runtime/src/sessions/arc-team.ts`). A role this build has no word for says nothing. */
const ROLE_WORDS: Record<string, string> = { manager: "Manager", worker: "Worker" };

export function sessionRoleWord(session: KnownSession | undefined): string | undefined {
  return session?.arcRole ? ROLE_WORDS[session.arcRole] : undefined;
}

/** The role as a pill; a manager's reads a step stronger than a worker's. Nothing for a session with no role. */
export function SessionRoleBadge({ session, className }: { session: KnownSession | undefined; className?: string }) {
  const word = sessionRoleWord(session);
  if (!word) return null;
  return (
    <span
      data-session-role={session?.arcRole}
      className={cn(SESSION_PILL_CLASS, session?.arcRole === "manager" && "text-foreground", className)}
    >
      {word}
    </span>
  );
}

/**
 * "arc1-ui-lead · in team-7c41 · leads team-a1b2": the position's label, the
 * team the session is a member of and the team it leads, as the tree tool
 * words them. Undefined outside an arc, where a label is only a spawn handle.
 * `shown` is a line already on screen, so the label is not said twice.
 */
export function sessionPlaceLine(session: KnownSession | undefined, shown?: string): string | undefined {
  const led = session?.arcTeamsLed?.length ? session.arcTeamsLed.join(", ") : undefined;
  if (!session || (!session.arcRole && !session.arcTeam && !led)) return undefined;
  const label = session.label?.trim();
  const parts = [
    label && label !== shown ? label : undefined,
    session.arcTeam ? `in ${session.arcTeam}` : undefined,
    led ? `leads ${led}` : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Shrinks before the names beside it do, so a long line never cuts an agent's name. */
const SHORT_LINE_CLASS = "min-w-0 shrink-[999] truncate font-normal text-muted-foreground";

/**
 * One side of a team-chat card's header, after the agent's name: the session's
 * role, then its short line. The line is the title its starter gave it; with
 * no title, the start of its description; in an arc with neither, its label.
 * When there is more to say (the full description, the label and the teams)
 * the line is a link that opens it in a popup on the card.
 */
export function SessionShortLine({ session }: { session: KnownSession | undefined }) {
  if (!session) return null;
  const title = session.displayName?.trim() || undefined;
  const description = session.description?.trim() || undefined;
  const line = title ?? description ?? (sessionPlaceLine(session) ? session.label?.trim() : undefined);
  const place = sessionPlaceLine(session, line);
  const role = <SessionRoleBadge session={session} />;
  if (!line) return role;
  if (!description && !place) {
    return (
      <>
        {role}
        <span className={SHORT_LINE_CLASS}>{line}</span>
      </>
    );
  }
  return (
    <>
      {role}
      <Popover>
        <PopoverTrigger
          className={cn(
            SHORT_LINE_CLASS,
            "cursor-pointer rounded-sm underline decoration-border underline-offset-2 hover:text-foreground aria-expanded:text-foreground",
          )}
        >
          {line}
        </PopoverTrigger>
        <PopoverContent
          arrow
          align="start"
          aria-label="About this session"
          className="w-80 max-w-[calc(100vw-2rem)] p-3 text-xs leading-5"
        >
          {title && <div className="text-sm font-semibold leading-5">{title}</div>}
          {place && <div className="text-muted-foreground">{place}</div>}
          {description && <p className="mt-1 whitespace-pre-wrap break-words">{description}</p>}
        </PopoverContent>
      </Popover>
    </>
  );
}
