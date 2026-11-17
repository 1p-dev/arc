import type { SessionEntry } from "../config/sessions/types.js";
import { leadKeyOf, resolveLineageChain } from "./session-lineage.js";
import { isManagerRole, MANAGER_ROLE, parseSessionRole } from "./session-role.js";

/**
 * Arc's divisions (private-repo/1p/plans/arc/sections/02-the-tree.md,
 * "Divisions and teams"). A division is led by its manager, the session
 * started to lead it, not the session above that founded it: a start that
 * names a new id founds the division and makes the new session its manager
 * (`arcTeamsLed`), and a session above founds any number this way. Every
 * division has a manager, but not every manager has a division (Frank,
 * 2026-11-17, after Arc protocol test 5). A session's division and role are
 * named by `teammate` start (`arcDivision`, `role`) and kept on its own row
 * (`arcTeam`, and `role`, the core field `session-role.ts` owns: for Arc
 * "manager" leads and any other role is a worker). Only a manager or the main
 * chat founds a division (the-tree-2 decision). A start names its agent, a
 * team or nothing, in an arc as out of one (`agents/team-chat/start-team.ts`).
 *
 * A division may have several managers (Frank, 2026-11-17: "the parent division
 * was the main manager"). The manager above a division is its main manager, and
 * it adds a manager to the division with a start or a move that names the
 * division and the manager role: a co-manager is `arcTeam: X, role: manager`
 * with no `arcTeamsLed`, it reports to the main manager that added it, and the
 * division's id stays led by its one first manager (`arcTeamsLed` is that
 * manager's alone, so every lookup of "who leads X" still has one answer).
 *
 * Pure: the rules, and the walk up the stored parent chain with the row reader
 * handed in. The store reads and writes are `arc-team-store.ts`.
 *
 * What this file calls a team is a division to Arc and to everything the
 * runtime shows (private-repo `plans/arc/decisions/2026-nov/general.md`, "An
 * arc's parts are divisions"): `teammate` start takes `arcDivision`, and still
 * reads `arcTeam`, its old name, so an agent on an older skill keeps working.
 * The stored fields keep their names (`arcTeam`, `arcTeamsLed` on the row,
 * the journal's `teams` column), so an arc built before the rename loads,
 * stamps and filters as it did, and an older build reads a newer row.
 */

/** A team id: a short slug, as a label is. Letters, digits, `.`, `_` and `-`. */
const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ArcTeamFields = Pick<
  SessionEntry,
  | "reportsTo"
  | "spawnedBy"
  | "parentSessionKey"
  | "spawnDepth"
  | "rootSessionKey"
  | "label"
  | "arcTeam"
  | "role"
  | "arcTeamsLed"
>;
export type ArcTeamEntryReader = (sessionKey: string) => ArcTeamFields | null | undefined;

type Refusal = { ok: false; message: string };

/**
 * The division a `teammate` start names: `arcDivision`, else `arcTeam`, its
 * name before divisions (still read). Undefined when it names none, "" when
 * what it names is not a string; a conflict when the two name different ids.
 */
function namedArcDivision(args: Record<string, unknown>): { field: string; value?: string } | Refusal {
  const read = (raw: unknown) => (raw == null ? undefined : typeof raw === "string" ? raw.trim() : "");
  const division = read(args.arcDivision);
  const old = read(args.arcTeam);
  if (division !== undefined && old !== undefined && division !== old) {
    return {
      ok: false,
      message: "arcDivision and arcTeam name different divisions. arcTeam is the old name of arcDivision: give one.",
    };
  }
  return division !== undefined || old === undefined
    ? { field: "arcDivision", value: division }
    : { field: "arcTeam", value: old };
}

/** `arcDivision` (or `arcTeam`) and `role` as `teammate` start takes them (refused on any other action). */
export function parseArcStart(
  args: Record<string, unknown>,
): { ok: true; value: { team?: string; role?: string } } | Refusal {
  const named = namedArcDivision(args);
  if ("ok" in named) {
    return named;
  }
  const team = named.value;
  if (team !== undefined && !TEAM_ID.test(team)) {
    return {
      ok: false,
      message: `${named.field} must be a short id such as "leaflet-3f9a1c2e77b0": 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or a digit.`,
    };
  }
  const role = parseSessionRole(args.role);
  if (!role.ok) {
    return role;
  }
  return { ok: true, value: { ...(team ? { team } : {}), ...(role.value ? { role: role.value } : {}) } };
}

/**
 * The main chat, as the founding rule reads it: a chat no other session
 * started, with no role, in no team by its own row or the rows above it. A
 * `sessions_spawn` helper with no team of its own is not one. No row at all
 * (a caller with nothing above it) reads as one.
 */
export function isMainChat(
  row: Pick<ArcTeamFields, "arcTeam" | "role" | "reportsTo" | "spawnedBy" | "parentSessionKey"> | undefined,
  inATeam: (() => boolean) | undefined,
): boolean {
  if (!row) {
    return true;
  }
  if (row.role || row.arcTeam || leadKeyOf(row)) {
    return false;
  }
  return !(inATeam?.() ?? false);
}

/**
 * Why a session that is not a manager cannot go into `team`: the id names no
 * division the session it goes under leads or is in. Skills run B (2026-11-17):
 * a move naming the writers' own division was told it was "a new division",
 * which it was not, so the refusal says which it is when the arc can tell.
 */
function foundingRefused(team: string, role: string, leadOf: ((team: string) => string | null) | undefined): string {
  const lead = leadOf?.(team);
  if (lead) {
    return `${team} is led by ${lead}, and the session this one goes under is not in it, so a ${role} cannot join it here. Leave arcDivision out, then move it into ${team} from a session above ${lead} (teammate action=move with arcDivision). No session was created.`;
  }
  if (lead === null) {
    return `${team} is not a division yet: no session in this arc leads it. A division is founded by the session that will lead it, with role manager, so it cannot be founded with a ${role}. To join a division that exists, name its id. No session was created.`;
  }
  return `${team} is neither the division of the session this one goes under nor one it leads, so naming it founds a division, and a division is led by the session started for it as its manager: it cannot be founded with a ${role}. Start its manager with role manager, or name a division that exists. No session was created.`;
}

/**
 * Why a start or a move cannot found a division whose id the tree already has
 * (`lead` leads it). The two ways forward are named, so nobody who meant to add
 * a manager to the division is told to mint another id: a manager above the
 * lead adds one, or the caller founds a division of its own under a new id.
 */
export function divisionIdTakenRefusal(team: string, lead: string): string {
  return `${team} is already a division in this tree, led by ${lead}, so it cannot be founded again. To add a manager to ${team}, start or move a session into it with role manager, from a manager above ${lead}. To found a new division instead, use an id that no division here has.`;
}

/** What a new session is given: its division, its role, and the division it leads. */
export type ArcStartPlacement = { team?: string; role?: string; teamsLed?: string[] };

/**
 * The division and role a new session takes: what the start named; else, for
 * a replacement, its position's (the ended session whose label it takes; the
 * division it led goes with the position); else the division its manager
 * leads, or that manager's own division when it leads none.
 *
 * A start naming an id that is neither the manager's own division nor the one
 * it leads founds that division, and the session started for it leads it, as
 * its manager (the protocol: the manager of a division is the session started
 * to lead it, not the session above that founded it; a session above founds any
 * number of divisions; every division has a manager, but not every manager has
 * a division). So the started session is a manager unless the start named
 * another role, which is refused: a division is led by its manager. Only a
 * manager or the main chat founds a division or adds a manager: the session it
 * goes under must have the manager's role, or be the main chat (`isMainChat`:
 * started by no session, no role, in no division; `managerInATeam` asks the
 * rows above, so a helper inside a division is not taken for one). A role
 * named by the start is kept as written, in an arc or not; else, in an arc, it
 * is the position's or `worker`.
 *
 * A start that names a division another session already leads, with the
 * manager role, from a session above that lead (`leadOf`, `reaches`), adds a
 * manager to it:
 * the new session is `arcTeam: X, role: manager` and leads nothing, so
 * nothing is founded and it goes under the session that started it, the main
 * manager above the division. From any other session the id is taken and the
 * start is refused as a founding.
 */
export function decideArcStartTeam(params: {
  team?: string;
  role?: string;
  position?: Pick<ArcTeamFields, "arcTeam" | "role" | "arcTeamsLed">;
  manager?: Pick<ArcTeamFields, "arcTeam" | "role" | "arcTeamsLed" | "reportsTo" | "spawnedBy" | "parentSessionKey">;
  /** Whether the session it goes under is in a division, by its own row or the rows above; asked only when the start founds one or adds a manager. */
  managerInATeam?: () => boolean;
  /**
   * The session in this arc that leads `team`, or null when none does; asked
   * only to say why a founding is refused. Left out, the refusal cannot tell
   * a division that exists elsewhere from a new id.
   */
  leadOf?: (team: string) => string | null;
  /**
   * Whether the session it goes under is above `lead`, the session that
   * leads the division the start names: only then does a manager start add a
   * manager to that division rather than found it. Left out, none does.
   */
  reaches?: (lead: string) => boolean;
}): { ok: true; value: ArcStartPlacement & { founds: boolean } } | Refusal {
  const { manager, position } = params;
  const led = manager?.arcTeamsLed?.[0];
  const team = params.team ?? position?.arcTeam ?? led ?? manager?.arcTeam;
  // A replacement goes back into its position's division, or takes over the one
  // its position led: neither is a founding, whoever it now goes under.
  const positions =
    team !== undefined && (team === position?.arcTeam || position?.arcTeamsLed?.includes(team) === true);
  // Any division the manager leads, not only its first: a replacement can lead several.
  const leads = team !== undefined && manager?.arcTeamsLed?.includes(team) === true;
  const named = team !== undefined && team !== manager?.arcTeam && !leads && !positions;
  const role = params.role ?? position?.role ?? (named ? MANAGER_ROLE : team ? "worker" : undefined);
  // A manager the start names as one, started into a division another session
  // leads, is an added manager when the session it goes under is above that
  // lead, a founding otherwise (and the id is taken). The role must be named:
  // a start that names a division and no role is a founding's default, and an
  // agent that meant a worker is not handed a second manager.
  const lead =
    named && team !== undefined && params.role !== undefined && isManagerRole(params.role)
      ? params.leadOf?.(team)
      : undefined;
  const addsFromAbove = typeof lead === "string" && params.reaches?.(lead) === true;
  const founds = named && !addsFromAbove;
  if (founds && params.role !== undefined && !isManagerRole(params.role)) {
    return { ok: false, message: foundingRefused(team, params.role, params.leadOf) };
  }
  // Only a manager or the main chat founds a division or adds a manager: a
  // worker that could start a manager would found divisions through it.
  const addsManager = team !== undefined && isManagerRole(role);
  if ((founds || addsManager) && !isManagerRole(manager?.role) && !isMainChat(manager, params.managerInATeam)) {
    const what = founds ? `${team} cannot be founded under it` : "it cannot add a manager";
    const place = manager?.arcTeam ? ` in ${manager.arcTeam}` : "";
    const instead = founds
      ? manager?.arcTeam
        ? `Leave arcDivision out to start into ${manager.arcTeam}, or ask your manager to add a manager for the new division.`
        : "Leave arcDivision out, or ask your manager to add a manager for the new division."
      : "Leave role out, or ask your manager to add the manager.";
    return {
      ok: false,
      message: `Only a manager or the main chat ${founds ? "founds a division" : "adds a manager"}, and the session this one goes under is ${manager?.role ? `a ${manager.role}` : "not a manager"}${place}, so ${what}. ${instead} No session was created.`,
    };
  }
  const teamsLed = founds && team ? [team] : position?.arcTeamsLed?.length ? position.arcTeamsLed : undefined;
  return {
    ok: true,
    value: { ...(team ? { team } : {}), ...(role ? { role } : {}), ...(teamsLed ? { teamsLed } : {}), founds },
  };
}

/** A session's place among the teams, read from its own row and the rows above it. */
export type ArcTeamPlace = {
  sessionKey: string;
  label?: string;
  /** Its role as stored, free text (`session-role.ts`). */
  role?: string;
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
    ...(own.role ? { role: own.role } : {}),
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
