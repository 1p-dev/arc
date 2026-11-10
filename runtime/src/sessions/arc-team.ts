import type { SessionEntry } from "../config/sessions/types.js";
import { resolveLineageChain } from "./session-lineage.js";

/**
 * Arc's teams (private-repo/1p/plans/arc/sections/02-the-tree.md, "Teams").
 * A team is a manager and everything below it, and each management level
 * founds one. Its id is a short slug the manager that founds it makes; the
 * system only keeps it. A session's team and role are named once, by
 * `teammate` start, and kept on its own row (`arcTeam`, `arcRole`); a session
 * that starts another into a team not its own leads that team
 * (`arcTeamsLed`), so a manager's sub-teams are known without anyone typing
 * them (Frank, 2026-11-10).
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

type Parsed<T> = { ok: true; value: T | undefined } | { ok: false; message: string };

/** `team` as `teammate` start takes it: absent, or a slug. */
export function parseArcTeamId(raw: unknown): Parsed<string> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  const value = typeof raw === "string" ? raw.trim() : "";
  return TEAM_ID.test(value)
    ? { ok: true, value }
    : {
        ok: false,
        message:
          'team must be a short id such as "team-a1b2": 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or a digit.',
      };
}

/** `role` as `teammate` start takes it: absent, "manager" or "worker". */
export function parseArcRole(raw: unknown): Parsed<ArcRole> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  return typeof raw === "string" && (ARC_ROLES as readonly string[]).includes(raw)
    ? { ok: true, value: raw as ArcRole }
    : { ok: false, message: 'role must be "manager" or "worker" (a specialist is a worker).' };
}

/** `team` and `role` from a `teammate` call: only `start` takes them, since only `start` creates a session. */
export function parseArcStart(
  action: string,
  args: Record<string, unknown>,
): { ok: true; value: { team?: string; role?: ArcRole } } | { ok: false; message: string } {
  if (action !== "start") {
    return args.team === undefined && args.role === undefined
      ? { ok: true, value: {} }
      : {
          ok: false,
          message: `${action} does not accept team or role. They are named by action=start, for the session it creates, and kept for its life.`,
        };
  }
  const team = parseArcTeamId(args.team);
  if (!team.ok) {
    return team;
  }
  const role = parseArcRole(args.role);
  if (!role.ok) {
    return role;
  }
  return {
    ok: true,
    value: { ...(team.value ? { team: team.value } : {}), ...(role.value ? { role: role.value } : {}) },
  };
}

/**
 * The team and role a new session takes: what the start named; else, for a
 * replacement, its position's (the ended session whose label it takes); else
 * the team of the manager it is placed under, and worker.
 */
export function decideArcStartTeam(params: {
  team?: string;
  role?: ArcRole;
  position?: Pick<ArcTeamFields, "arcTeam" | "arcRole">;
  managerTeam?: string;
}): { team?: string; role: ArcRole } {
  const team = params.team ?? params.position?.arcTeam ?? params.managerTeam;
  return { ...(team ? { team } : {}), role: params.role ?? params.position?.arcRole ?? "worker" };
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
 * chain walk: `resolveLineageChain`). Null when the store has no such row.
 */
export function readArcTeamPlace(sessionKey: string, read: ArcTeamEntryReader): ArcTeamPlace | null {
  const own = read(sessionKey);
  if (!own) {
    return null;
  }
  const teamsAbove: string[] = [];
  resolveLineageChain({
    sessionKey,
    trustStamps: false,
    read: (key) => {
      if (key === sessionKey) {
        return own;
      }
      const row = read(key);
      if (row?.arcTeam) {
        teamsAbove.push(row.arcTeam);
      }
      return row;
    },
  });
  const label = own.label?.trim();
  const parentTeam = teamsAbove.find((team) => team !== own.arcTeam);
  return {
    sessionKey,
    ...(label ? { label } : {}),
    ...(own.arcRole ? { role: own.arcRole } : {}),
    ...(own.arcTeam ? { team: own.arcTeam } : {}),
    teamsLed: own.arcTeamsLed ?? [],
    teamsAbove,
    ...(parentTeam ? { parentTeam } : {}),
  };
}

/**
 * The set of team ids a journal entry by this session belongs to: its own
 * team, every team it leads, and the team of every session above it. Reading
 * by one id then gives that team and every team below it.
 */
export function arcTeamSetOf(place: ArcTeamPlace): string[] {
  return [...new Set([...(place.team ? [place.team] : []), ...place.teamsLed, ...place.teamsAbove])];
}
