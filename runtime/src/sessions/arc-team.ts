import type { SessionEntry } from "../config/sessions/types.js";
import { resolveLineageChain } from "./session-lineage.js";

/**
 * Arc's teams (private-repo/1p/plans/arc/sections/02-the-tree.md, "Teams").
 * A team is the sessions a manager adds below it, led by that manager; the top
 * team is led by the main chat. The manager that leads a team founds it: it
 * mints the id, a short slug the system only keeps, and starts each member
 * into it. A new manager is a member of its starter's team and founds its own
 * when it needs sessions, so every manager is a member of one team and leads
 * one other, and the main chat only leads (Frank, 2026-11-10: "a manager
 * creates the team it leads"). A session's team and role are named by
 * `teammate` start and kept on its own row (`arcTeam`, `arcRole`); the first
 * start that names a team not the starter's own founds the team the starter
 * leads (`arcTeamsLed`, never more than one), so nobody types it twice.
 *
 * Pure: the rules, and the walk up the stored parent chain with the row reader
 * handed in. The store reads and writes are `arc-team-store.ts`.
 */

export const ARC_ROLES = ["manager", "worker"] as const;
export type ArcRole = (typeof ARC_ROLES)[number];

/** A team id: a short slug, as a label is. Letters, digits, `.`, `_` and `-`. */
const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ArcTeamFields = Pick<
  SessionEntry,
  "spawnedBy" | "parentSessionKey" | "spawnDepth" | "rootSessionKey" | "label" | "arcTeam" | "arcRole" | "arcTeamsLed"
>;
export type ArcTeamEntryReader = (sessionKey: string) => ArcTeamFields | null | undefined;

type Refusal = { ok: false; message: string };

const isArcRole = (value: unknown): value is ArcRole => ARC_ROLES.some((role) => role === value);

/** `team` and `role` as `teammate` start takes them (the runtime refuses both on any other action). */
export function parseArcStart(
  args: Record<string, unknown>,
): { ok: true; value: { team?: string; role?: ArcRole } } | Refusal {
  const team = args.team == null ? undefined : typeof args.team === "string" ? args.team.trim() : "";
  if (team !== undefined && !TEAM_ID.test(team)) {
    return {
      ok: false,
      message:
        'team must be a short id such as "team-a1b2": 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or a digit.',
    };
  }
  const role = args.role == null ? undefined : args.role;
  if (role !== undefined && !isArcRole(role)) {
    return { ok: false, message: 'role must be "manager" or "worker" (a specialist is a worker).' };
  }
  return { ok: true, value: { ...(team ? { team } : {}), ...(role ? { role } : {}) } };
}

/** What a new session is given, and whether its start founds the team its manager leads. */
export type ArcStartPlacement = { team?: string; role?: ArcRole; teamsLed?: string[] };

/**
 * The team and role a new session takes: what the start named; else, for a
 * replacement, its position's (the ended session whose label it takes; the
 * team it led goes with the position); else the team its manager leads, or
 * that manager's own team when it leads none. A manager leads one team: the
 * first start naming a team not its own founds it, and a start naming another
 * after that is refused, with the id the manager leads, since one mis-copied
 * id would otherwise found a second team for good. A role is stored only in an
 * arc: named, the position's, or `worker` when the session has a team or its
 * manager has a role.
 */
export function decideArcStartTeam(params: {
  team?: string;
  role?: ArcRole;
  position?: Pick<ArcTeamFields, "arcTeam" | "arcRole" | "arcTeamsLed">;
  manager?: Pick<ArcTeamFields, "arcTeam" | "arcRole" | "arcTeamsLed">;
}): { ok: true; value: ArcStartPlacement & { founds: boolean } } | Refusal {
  const { manager, position } = params;
  const led = manager?.arcTeamsLed?.[0];
  const team = params.team ?? position?.arcTeam ?? led ?? manager?.arcTeam;
  const founds = team !== undefined && team !== manager?.arcTeam && team !== led;
  if (founds && led) {
    const own = manager?.arcTeam ? `, or its own team ${manager.arcTeam}` : "";
    return {
      ok: false,
      message: `The session this one goes under leads ${led}, and a session leads one team, so ${team} cannot be founded under it. Leave team out to join ${led}, or name ${led}${own}. No session was created.`,
    };
  }
  const role = params.role ?? position?.arcRole ?? (team || manager?.arcRole ? "worker" : undefined);
  const teamsLed = position?.arcTeamsLed?.length ? position.arcTeamsLed : undefined;
  return {
    ok: true,
    value: { ...(team ? { team } : {}), ...(role ? { role } : {}), ...(teamsLed ? { teamsLed } : {}), founds },
  };
}

/** A session's place among the teams, read from its own row and the rows above it. */
export type ArcTeamPlace = {
  sessionKey: string;
  label?: string;
  role?: ArcRole;
  team?: string;
  teamsLed: string[];
  /** The team of each session above it in the stored parent chain, nearest first; one with none is skipped. */
  teamsAbove: string[];
  /** The team its own team sits in: the nearest team above that is not its own. */
  parentTeam?: string;
};

/**
 * Read a session's place: one read of its row, then one per session above it,
 * up the stored links (stamps not trusted, bounded and cycle-safe like every
 * chain walk: `resolveLineageChain`). Null when the store has no such row. A
 * session with no team of its own (one a `sessions_spawn` helper or a harness
 * started, which `teammate` start never placed) is in the team its nearest
 * placed session above leads, else that session's own, the rule start applies,
 * read as it stands now, however many unplaced helpers sit between.
 */
export function readArcTeamPlace(sessionKey: string, read: ArcTeamEntryReader): ArcTeamPlace | null {
  const own = read(sessionKey);
  if (!own) {
    return null;
  }
  const above: ArcTeamFields[] = [];
  resolveLineageChain({
    sessionKey,
    trustStamps: false,
    read: (key) => {
      if (key === sessionKey) {
        return own;
      }
      const row = read(key);
      if (row) {
        above.push(row);
      }
      return row;
    },
  });
  // The nearest session above with a team, so a helper's own helper keeps it.
  const placedAbove = above.find((row) => row.arcTeamsLed?.length || row.arcTeam);
  const team = own.arcTeam ?? placedAbove?.arcTeamsLed?.[0] ?? placedAbove?.arcTeam;
  const teamsAbove = above.flatMap((row) => (row.arcTeam ? [row.arcTeam] : []));
  const label = own.label?.trim();
  const parentTeam = teamsAbove.find((other) => other !== team);
  return {
    sessionKey,
    ...(label ? { label } : {}),
    ...(own.arcRole ? { role: own.arcRole } : {}),
    ...(team ? { team } : {}),
    teamsLed: own.arcTeamsLed ?? [],
    teamsAbove,
    ...(parentTeam ? { parentTeam } : {}),
  };
}

/**
 * The set of team ids a journal entry by this session belongs to: its own
 * team, the team it leads, and the team of every session above it. Reading
 * by one id then gives that team and every team below it.
 */
export function arcTeamSetOf(place: ArcTeamPlace): string[] {
  return [...new Set([...(place.team ? [place.team] : []), ...place.teamsLed, ...place.teamsAbove])];
}
