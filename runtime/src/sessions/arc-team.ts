import type { SessionEntry } from "../config/sessions/types.js";
import { resolveLineageChain } from "./session-lineage.js";
import { isManagerRole, parseSessionRole } from "./session-role.js";

/**
 * Arc's teams (private-repo/1p/plans/arc/sections/02-the-tree.md, "Teams").
 * A team is the sessions a manager adds below it, led by that manager; the top
 * team is led by the main chat. The manager that leads a team founds it: it
 * mints the id, a short slug the system only keeps, and starts each member
 * into it. A new manager is a member of its starter's team and founds its own
 * when it needs sessions, so every manager is a member of one team and leads
 * one other, and the main chat only leads (Frank, 2026-11-10: "a manager
 * creates the team it leads"). A session's team and role are named by
 * `teammate` start (`arcTeam`, `role`) and kept on its own row (`arcTeam`, and
 * `role`, the core field `session-role.ts` owns: for Arc "manager" leads and
 * any other role is a worker); the first start that names a team not the
 * starter's own founds the team the starter leads (`arcTeamsLed`, never more
 * than one), so nobody types it twice. Only a manager or the main chat founds
 * a team (the-tree-2 decision, "Only a manager or the main chat founds a
 * team"), and inside an arc every start names its agent.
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
  "spawnedBy" | "parentSessionKey" | "spawnDepth" | "rootSessionKey" | "label" | "arcTeam" | "role" | "arcTeamsLed"
>;
export type ArcTeamEntryReader = (sessionKey: string) => ArcTeamFields | null | undefined;

type Refusal = { ok: false; message: string };

/**
 * The division a `teammate` start names: `arcDivision`, else `arcTeam`, its
 * name before divisions (still read). Undefined when it names none, "" when
 * what it names is not a string; a conflict when the two name different ids.
 */
export function namedArcDivision(args: Record<string, unknown>): { field: string; value?: string } | Refusal {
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
      message: `${named.field} must be a short id such as "div-a1b2": 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or a digit.`,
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
function isMainChat(
  row: Pick<ArcTeamFields, "arcTeam" | "role" | "spawnedBy" | "parentSessionKey"> | undefined,
  inATeam: (() => boolean) | undefined,
): boolean {
  if (!row) {
    return true;
  }
  if (row.role || row.arcTeam || row.spawnedBy?.trim() || row.parentSessionKey?.trim()) {
    return false;
  }
  return !(inATeam?.() ?? false);
}

/** What a new session is given, and whether its start founds the team its manager leads. */
export type ArcStartPlacement = { team?: string; role?: string; teamsLed?: string[] };

/**
 * Inside an arc every start names its agent: the staffing note says which
 * agent fills each position, and a start left to placement would put a
 * session in the tree that nobody chose (Frank, 2026-11-11, "yes"). An arc is
 * reached by a start naming a division, or by a starter that is in one.
 */
export function refuseArcStartWithoutAgent(params: {
  agentId?: unknown;
  namedTeam?: string;
  starterInATeam: () => boolean;
}): Refusal | null {
  if (typeof params.agentId === "string" && params.agentId.trim()) {
    return null;
  }
  if (!params.namedTeam && !params.starterInATeam()) {
    return null;
  }
  return {
    ok: false,
    message:
      "Inside an arc every start names its agent: give agentId, the agent the staffing note (managers.md) names for this position. No session was created.",
  };
}

/**
 * The team and role a new session takes: what the start named; else, for a
 * replacement, its position's (the ended session whose label it takes; the
 * team it led goes with the position); else the team its manager leads, or
 * that manager's own team when it leads none. A manager leads one team: the
 * first start naming a team not its own founds it, and a start naming another
 * after that is refused, with the id the manager leads, since one mis-copied
 * id would otherwise found a second team for good. Only a manager or the main
 * chat founds a team or adds a manager to one: the session it goes under must
 * have the manager's role, or be the main chat (`isMainChat`: started by no
 * session, no role, in no team; `managerInATeam` asks the rows above, so a
 * helper inside a team is not taken for one). A role named by the start is
 * kept as written, in an arc or not; else, in an arc, it is the position's or
 * `worker`.
 */
export function decideArcStartTeam(params: {
  team?: string;
  role?: string;
  position?: Pick<ArcTeamFields, "arcTeam" | "role" | "arcTeamsLed">;
  manager?: Pick<ArcTeamFields, "arcTeam" | "role" | "arcTeamsLed" | "spawnedBy" | "parentSessionKey">;
  /** Whether the session it goes under is in a team, by its own row or the rows above; asked only when the start founds a team or adds a manager. */
  managerInATeam?: () => boolean;
}): { ok: true; value: ArcStartPlacement & { founds: boolean } } | Refusal {
  const { manager, position } = params;
  const led = manager?.arcTeamsLed?.[0];
  const team = params.team ?? position?.arcTeam ?? led ?? manager?.arcTeam;
  const founds = team !== undefined && team !== manager?.arcTeam && team !== led;
  if (founds && led) {
    const own = manager?.arcTeam ? `, or its own division ${manager.arcTeam}` : "";
    return {
      ok: false,
      message: `The session this one goes under leads ${led}, and a session leads one division, so ${team} cannot be founded under it. Leave arcDivision out to join ${led}, or name ${led}${own}. No session was created.`,
    };
  }
  const role = params.role ?? position?.role ?? (team ? "worker" : undefined);
  // Only a manager or the main chat founds a team or adds a manager to one:
  // a worker that could start a manager would found teams through it.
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
