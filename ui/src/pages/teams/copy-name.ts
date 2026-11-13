import type { Team } from "@/gateway/teamsApi";
import { TEAM_LIMITS } from "./team-limits";

type Named = Pick<Team, "name" | "projectIds">;

/**
 * A team's name as a person reads it: trimmed, case and Unicode form folded,
 * as the runtime compares names when it refuses a copy a name a team in its
 * projects already has (`sameTeamName`, `runtime/src/teams/names.ts`).
 */
function folded(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

/** `base` and `suffix` within the name limit, the base cut short when they would pass it. */
function fitted(base: string, suffix: string): string {
  const room = TEAM_LIMITS.name - Array.from(suffix).length;
  const chars = Array.from(base);
  return `${chars.length > room ? chars.slice(0, room).join("").trimEnd() : base}${suffix}`;
}

/**
 * The name the Duplicate team sheet suggests: "<name> copy", or when a team
 * that shares a project with the source has that name, "<name> copy 2" and so
 * on. Only a suggestion: the runtime's refusal stays the authority, and the
 * sheet shows it under the field.
 */
export function suggestedCopyName(source: Named, teams: readonly Named[]): string {
  const rivals = teams.filter(
    (team) => source.projectIds.length === 0 || team.projectIds.some((id) => source.projectIds.includes(id)),
  );
  const taken = new Set([source, ...rivals].map((team) => folded(team.name)));
  const base = source.name.trim();
  for (let count = 1; ; count += 1) {
    const name = fitted(base, count === 1 ? " copy" : ` copy ${count}`);
    if (!taken.has(folded(name))) return name;
  }
}
