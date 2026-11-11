/**
 * The teams step of the boot (gateway/player-one-boot.ts), after core agents
 * are provisioned and their project links reconciled:
 *
 * 1. the memberships of agents that are no longer registered are removed
 *    (`forget.ts`), since an older image, a hand edit or a delete before the
 *    one door called `forgetAgentTeamMemberships` leaves them behind;
 * 2. a team in no project is linked to the Default Project, as every other
 *    entity falls back. A full restore brings teams without their project
 *    links (the project graph does not carry `team` in this version), so this
 *    is where a restored team lands.
 *
 * The links half runs even when the sweep throws; the throw then reaches the
 * boot, which logs it and goes on. A team is advisory, and nothing on the way
 * up depends on one.
 */

import { getTaggedLogger } from "../logging/tagged-log.js";
import { sweepTeamMembershipsOfUnregisteredAgents, type TeamMembershipSweepResult } from "./forget.js";
import { reconcileTeamProjectLinks } from "./project-links.js";

export type TeamsBootResult = TeamMembershipSweepResult & { projectLinksAdded: number };

export async function reconcileTeamsAtBoot(
  deps: {
    sweep: () => Promise<TeamMembershipSweepResult>;
    reconcileLinks: () => number;
  } = { sweep: () => sweepTeamMembershipsOfUnregisteredAgents(), reconcileLinks: reconcileTeamProjectLinks },
): Promise<TeamsBootResult> {
  const log = getTaggedLogger("teams");
  let sweep: TeamMembershipSweepResult | undefined;
  let sweepError: Error | undefined;
  try {
    sweep = await deps.sweep();
  } catch (error) {
    sweepError = error instanceof Error ? error : new Error(String(error));
  }
  const projectLinksAdded = deps.reconcileLinks();
  if (projectLinksAdded > 0) {
    log.info(
      { evt: "team-default-project-link", linked: projectLinksAdded },
      "linked teams that were in no project to the Default Project",
    );
  }
  if (!sweep) {
    throw sweepError ?? new Error("team membership sweep returned nothing");
  }
  if (sweep.removedAgentIds.length > 0) {
    log.warn(
      { evt: "team-orphan-membership-purge", removed: sweep.removedAgentIds.length, teams: sweep.teamIds.length },
      "removed team memberships of agents that are no longer registered",
    );
  }
  return { ...sweep, projectLinksAdded };
}
