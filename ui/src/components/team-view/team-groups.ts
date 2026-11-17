import { isManagerRole, roleLabel } from "@/pages/teams/team-members";

/** What the grouping reads of a member: who it is, its role and its place in the team. */
export type Groupable = { agentId: string; role: string; position: number };

/** The workers of one role, in the team's order. */
export type RoleGroup<M extends Groupable> = {
  /** The role as `roleLabel` writes it ("Worker", "Specialist", or another role as typed): the group's name and key. */
  label: string;
  members: M[];
};

/** A team as the view draws it: its managers above the dividing line, its workers below it in groups by role. */
export type TeamGroups<M extends Groupable> = {
  managers: M[];
  groups: RoleGroup<M>[];
};

/**
 * Which roles come first among the workers, in this order; every other role follows alphabetically. The one place
 * to change it (Frank's first answer, 2026-11-17: Worker, then Specialist, then the rest alphabetically).
 */
export const FIRST_GROUPS = ["Worker", "Specialist"] as const;

/** The group an empty role falls in: the runtime reads it as a worker. */
const EMPTY_ROLE_GROUP = "Worker";

const ALPHABETICAL = new Intl.Collator("en-GB", { sensitivity: "base" });

/** The team's own order: `position`, then agent id. */
function inTeamOrder<M extends Groupable>(a: M, b: M): number {
  return a.position - b.position || a.agentId.localeCompare(b.agentId);
}

/** The name of the group a worker belongs to: its role as written, an empty role being the default, a worker. */
export function groupLabel(role: string): string {
  return role.trim() ? roleLabel(role) : EMPTY_ROLE_GROUP;
}

/** Group order: the named roles first, then the rest alphabetically (ties broken by the exact text, so it is stable). */
function compareGroups(a: string, b: string): number {
  const rank = (label: string) => {
    const at = FIRST_GROUPS.indexOf(label as (typeof FIRST_GROUPS)[number]);
    return at === -1 ? FIRST_GROUPS.length : at;
  };
  return rank(a) - rank(b) || ALPHABETICAL.compare(a, b) || a.localeCompare(b);
}

/**
 * A team's members as the team view draws them (private-repo/1p/plans/teams/PLAN.md, "Showing a team"). A team
 * has no reporting lines: a member is a manager when its role is `manager` and a worker otherwise, so the managers
 * come first and every worker goes in the group of its role. A team needs no manager: with none, `managers` is empty
 * and the view draws no dividing line. Each list is in the team's order.
 */
export function groupTeam<M extends Groupable>(members: readonly M[]): TeamGroups<M> {
  const ordered = [...members].sort(inTeamOrder);
  const byLabel = new Map<string, M[]>();
  const managers: M[] = [];
  for (const member of ordered) {
    if (isManagerRole(member.role)) {
      managers.push(member);
      continue;
    }
    const label = groupLabel(member.role);
    byLabel.set(label, [...(byLabel.get(label) ?? []), member]);
  }
  const groups = [...byLabel.entries()]
    .sort(([a], [b]) => compareGroups(a, b))
    .map(([label, inGroup]) => ({ label, members: inGroup }));
  return { managers, groups };
}
