/**
 * The teams step of the boot (gateway/player-one-boot.ts), after core agents
 * are provisioned and their project links reconciled:
 *
 * 1. the memberships of agents that are gone are removed (`forget.ts`): agent
 *    deletion removes them at once through `removeAgentRecord`, so this
 *    catches what an older image or a hand edit left behind;
 * 2. a team in no project is linked to the Default Project, as every other
 *    entity falls back. A full restore brings teams without their project
 *    links (the project graph does not carry `team` in this version), so this
 *    is where a restored team with no link on the target lands.
 *
 * Each half runs whatever the other did, and each half's failure is kept: a
 * throw from either reaches the boot, which logs it and goes on, and when both
 * throw the boot gets both. A team is advisory, and nothing on the way up
 * depends on one.
 */

import { getTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import { sweepTeamMembershipsOfUnregisteredAgents, type TeamMembershipSweepResult } from "./forget.js";
import { reconcileTeamProjectLinks } from "./project-links.js";

export type TeamsBootResult = TeamMembershipSweepResult & { projectLinksAdded: number };

export type TeamsBootDeps = {
  sweep: () => Promise<TeamMembershipSweepResult>;
  reconcileLinks: () => number;
  log: () => TaggedLogger;
};

const LIVE_BOOT: TeamsBootDeps = {
  sweep: () => sweepTeamMembershipsOfUnregisteredAgents(),
  reconcileLinks: reconcileTeamProjectLinks,
  log: () => getTaggedLogger("teams"),
};

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export async function reconcileTeamsAtBoot(overrides: Partial<TeamsBootDeps> = {}): Promise<TeamsBootResult> {
  const deps = { ...LIVE_BOOT, ...overrides };
  const log = deps.log();
  let sweep: TeamMembershipSweepResult | undefined;
  let sweepError: Error | undefined;
  try {
    sweep = await deps.sweep();
  } catch (error) {
    sweepError = asError(error);
  }
  let projectLinksAdded = 0;
  let linksError: Error | undefined;
  try {
    projectLinksAdded = deps.reconcileLinks();
  } catch (error) {
    linksError = asError(error);
  }
  if (sweep && sweep.removedAgentIds.length > 0) {
    log.warn(
      {
        evt: "team-orphan-membership-purge",
        removed: sweep.removedAgentIds.length,
        agents: sweep.removedAgentIds.join(","),
        teams: sweep.teamIds.length,
      },
      "removed the team memberships of agents that were deleted",
    );
  }
  if (projectLinksAdded > 0) {
    log.info(
      { evt: "team-default-project-link", linked: projectLinksAdded },
      "linked teams that were in no project to the Default Project",
    );
  }
  if (sweepError && linksError) {
    throw new AggregateError(
      [sweepError, linksError],
      `team membership sweep failed: ${sweepError.message}; and linking teams in no project failed: ${linksError.message}`,
    );
  }
  const failure = sweepError ?? linksError;
  if (failure) {
    throw failure;
  }
  if (!sweep) {
    throw new Error("team membership sweep returned nothing");
  }
  return { ...sweep, projectLinksAdded };
}
