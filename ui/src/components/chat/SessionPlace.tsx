/* eslint-disable react-refresh/only-export-components */
import { Link } from "react-router-dom";
import type { KnownSession } from "@/hooks/useKnownSession";
import { cn } from "@/lib/utils";

/**
 * Which session this is, where every agent on screen may be the same one: its
 * role in an arc, its position's label, the division it is in and the division
 * it leads, and its short line. One module, so the strip's popup, the team map
 * and a team-chat card say the same thing about the same session. A session
 * outside an arc has no role and no division, and draws nothing here but its
 * line. The runtime's rows still carry a division as `arcTeam` and
 * `arcTeamsLed`, the stored names (`runtime/src/sessions/arc-team.ts`).
 */

/** The small outlined pill the popups mark a chat with: "Parent chat", a role. */
export const SESSION_PILL_CLASS =
  "shrink-0 rounded-full border border-border px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide text-muted-foreground";

/** What a pill says: arc's two roles, and the main chat's, which arc stores no role for. */
const ROLE_WORDS = { main: "Main", manager: "Manager", worker: "Worker" } as const;
type SessionRole = keyof typeof ROLE_WORDS;

/**
 * The role a session's pill names, in an arc only. A session's role is free
 * text (`sessionRole`, `runtime/src/sessions/session-role.ts`), and Arc reads
 * it one way: a manager manages its division and any other role is a worker.
 * A division may have several managers (`runtime/src/sessions/arc-team.ts`): the
 * one started to found it leads it (`arcTeamsLed`), and each other manager is in
 * the division with the manager role and leads nothing, so every one of them
 * wears the Manager pill. The main chat is placed by nobody and has no role.
 * Since 17 Nov 2026 it leads no division either: it is the chat no session
 * started, with a division below it, and the runtime says so in `arcMain` on
 * the top row of a team read (`runtime/src/chat-catalog/session-team-arc-main.ts`),
 * which the rows a browser holds cannot show. A session that leads a division
 * with no division of its own and no role is pilled Main too: the shape an arc
 * built before that gave its top chat, which led the first division itself. A
 * member with no role says nothing. A chat outside an arc, a member of no
 * division and leading none, has no pill, whatever role it was started with.
 */
function sessionRole(session: KnownSession | undefined): SessionRole | undefined {
  if (!session) return undefined;
  if (session.arcMain) return "main";
  const led = Boolean(session.arcTeamsLed?.length);
  if (!session.arcTeam && !led) return undefined;
  const role = session.sessionRole?.trim().toLowerCase();
  if (role) return role === "manager" ? "manager" : "worker";
  return session.arcTeam ? undefined : "main";
}

/**
 * The arc's main chat, its top: the session whose pill says Main. The
 * operator's go-ahead for the arc is given here (`ArcGoAhead`).
 */
export function isArcMainChat(session: KnownSession | undefined): boolean {
  return sessionRole(session) === "main";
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
 * A session's place in an arc: its position's label, the division it is a
 * member of and the division it leads. Undefined outside an arc, where a label
 * is only a spawn handle.
 */
export function sessionPlace(
  session: KnownSession | undefined,
): { label?: string; team?: string; led?: string } | undefined {
  const led = session?.arcTeamsLed?.length ? session.arcTeamsLed.join(", ") : undefined;
  if (!session || (!session.arcTeam && !led)) return undefined;
  return { label: session.label?.trim() || undefined, team: session.arcTeam, led };
}

/**
 * The division rows of the hover card the strip, its "+N" list and the team
 * map share: the division the session is in and the one it leads, a row each
 * under a quiet label, and only the rows that apply. Nothing outside an arc.
 */
export function SessionTeamRows({ session }: { session: KnownSession | undefined }) {
  const place = sessionPlace(session);
  if (!place?.team && !place?.led) return null;
  return (
    <dl data-session-teams className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs leading-4">
      {place.team && (
        <>
          <dt className="text-muted-foreground">Division</dt>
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
 * The short line a session is known by on a team-chat card: the title its
 * starter gave it; with no title, the start of its description; in an arc with
 * neither, its label. Nothing when none of them is set, and the card then has
 * no name to draw for that chat.
 */
export function sessionLine(session: KnownSession | undefined): string | undefined {
  if (!session) return undefined;
  return (
    session.displayName?.trim() ||
    session.description?.trim() ||
    (sessionPlace(session) ? session.label?.trim() || undefined : undefined)
  );
}

/**
 * One side of a team-chat card's header, after the agent's name: the session's
 * role, then the name of its chat (`sessionLine`).
 *
 * The name is the link to that chat (`to`), a plain link and no popup (operator,
 * 2026-11-11). It is plain words when the caller has no route to give it.
 *
 * `here` marks the side whose chat the reader is in, decided by the caller from
 * the session key. That side keeps its role and says no name: the reader knows
 * the chat they are in, and the other side's name is what tells them where a
 * message went or came from (operator, 2026-11-11).
 */
export function SessionShortLine({
  session,
  here = false,
  to,
}: {
  session: KnownSession | undefined;
  here?: boolean;
  to?: string | null;
}) {
  if (!session) return null;
  const role = <SessionRoleBadge session={session} />;
  const line = here ? undefined : sessionLine(session);
  if (!line) return role;
  return (
    <>
      {role}
      {to ? (
        <Link
          to={to}
          className={cn(
            SHORT_LINE_CLASS,
            "rounded-sm underline decoration-border underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
        >
          {line}
        </Link>
      ) : (
        <span className={SHORT_LINE_CLASS}>{line}</span>
      )}
    </>
  );
}
