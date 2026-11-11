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

/** What a pill says: arc's two roles, and the main chat's, which arc stores no role for. */
const ROLE_WORDS = { main: "Main", manager: "Manager", worker: "Worker" } as const;
type SessionRole = keyof typeof ROLE_WORDS;

/**
 * The role a session's pill names. Every session a `teammate` start places in
 * a team carries its role (`arcRole`). The main chat is placed by nobody: it
 * founds the top team, so it is the session that leads a team, is a member of
 * none and has no role (`runtime/src/sessions/arc-team.ts`: "the main chat only
 * leads"; the tree tool words it the same way, `leads team-arc`). A chat
 * outside an arc has none of the three, and no pill. A role this build has no
 * word for says nothing.
 */
function sessionRole(session: KnownSession | undefined): SessionRole | undefined {
  if (!session) return undefined;
  if (session.arcRole) {
    return session.arcRole === "manager" || session.arcRole === "worker" ? session.arcRole : undefined;
  }
  return !session.arcTeam && session.arcTeamsLed?.length ? "main" : undefined;
}

export function sessionRoleWord(session: KnownSession | undefined): string | undefined {
  const role = sessionRole(session);
  return role ? ROLE_WORDS[role] : undefined;
}

/** The role as a pill; a worker's reads a step quieter than the main chat's and a manager's. Nothing for a session with no role. */
export function SessionRoleBadge({ session, className }: { session: KnownSession | undefined; className?: string }) {
  const role = sessionRole(session);
  if (!role) return null;
  return (
    <span data-session-role={role} className={cn(SESSION_PILL_CLASS, role !== "worker" && "text-foreground", className)}>
      {ROLE_WORDS[role]}
    </span>
  );
}

/**
 * A session's place in arc's teams: its position's label, the team it is a
 * member of and the team it leads. Undefined outside an arc, where a label is
 * only a spawn handle.
 */
export function sessionPlace(
  session: KnownSession | undefined,
): { label?: string; team?: string; led?: string } | undefined {
  const led = session?.arcTeamsLed?.length ? session.arcTeamsLed.join(", ") : undefined;
  if (!session || (!session.arcRole && !session.arcTeam && !led)) return undefined;
  return { label: session.label?.trim() || undefined, team: session.arcTeam, led };
}

/**
 * "arc1-ui-lead · in team-7c41 · leads team-a1b2": the place on one line, as
 * the tree tool words it, for a team-chat card's popup. `shown` is a line
 * already on screen, so the label is not said twice.
 */
export function sessionPlaceLine(session: KnownSession | undefined, shown?: string): string | undefined {
  const place = sessionPlace(session);
  if (!place) return undefined;
  const parts = [
    place.label && place.label !== shown ? place.label : undefined,
    place.team ? `in ${place.team}` : undefined,
    place.led ? `leads ${place.led}` : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * The team rows of the hover card the strip, its "+N" list and the team map
 * share: the team the session is in and the team it leads, a row each under a
 * quiet label, and only the rows that apply. Nothing outside an arc.
 */
export function SessionTeamRows({ session }: { session: KnownSession | undefined }) {
  const place = sessionPlace(session);
  if (!place?.team && !place?.led) return null;
  return (
    <dl data-session-teams className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs leading-4">
      {place.team && (
        <>
          <dt className="text-muted-foreground">Team</dt>
          <dd className="break-words text-popover-foreground">{place.team}</dd>
        </>
      )}
      {place.led && (
        <>
          <dt className="text-muted-foreground">Leads</dt>
          <dd className="break-words text-popover-foreground">{place.led}</dd>
        </>
      )}
    </dl>
  );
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
