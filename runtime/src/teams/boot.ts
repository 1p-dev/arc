/**
 * The teams step of the boot (gateway/player-one-boot.ts), after core agents
 * are provisioned and their project links reconciled:
 *
 * 0. the retired reporting lines are cleared (`clearRetiredReportingLines`):
 *    a pending restore, applied before the gateway starts, may have brought
 *    an older image's lines back, and an image a tenant rolls back to would
 *    refuse writes over one naming a member that has left;
 * 1. the memberships of agents that are gone are removed (`forget.ts`): agent
 *    deletion removes them at once through `removeAgentRecord`, so this
 *    catches what an older image or a hand edit left behind;
 * 2. a team in no project is linked to the Default Project, as every other
 *    entity falls back. A full restore brings teams without their project
 *    links (the project graph does not carry `team` in this version), so this
 *    is where a restored team with no link on the target lands.
 *
 * Each step runs whatever the others did, and each step's failure is kept: a
 * throw from any reaches the boot, which logs it and goes on, and when more
 * than one throws the boot gets them all. A team is advisory, and nothing on
 * the way up depends on one.
 */

import { getTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import { sweepTeamMembershipsOfUnregisteredAgents, type TeamMembershipSweepResult } from "./forget.js";
import { reconcileTeamProjectLinks } from "./project-links.js";
import { clearRetiredReportingLines } from "./store.js";

export type TeamsBootResult = TeamMembershipSweepResult & { projectLinksAdded: number; reportingLinesCleared: number };

export type TeamsBootDeps = {
  clearLines: () => Promise<number>;
  sweep: () => Promise<TeamMembershipSweepResult>;
  reconcileLinks: () => number;
  log: () => TaggedLogger;
};

const LIVE_BOOT: TeamsBootDeps = {
  clearLines: clearRetiredReportingLines,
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
  const failures: Array<{ what: string; error: Error }> = [];
  let reportingLinesCleared = 0;
  try {
    reportingLinesCleared = await deps.clearLines();
  } catch (error) {
    failures.push({ what: "clearing the retired reporting lines", error: asError(error) });
  }
  let sweep: TeamMembershipSweepResult | undefined;
  try {
    sweep = await deps.sweep();
  } catch (error) {
    failures.push({ what: "team membership sweep", error: asError(error) });
  }
  let projectLinksAdded = 0;
  try {
    projectLinksAdded = deps.reconcileLinks();
  } catch (error) {
    failures.push({ what: "linking teams in no project", error: asError(error) });
  }
  if (reportingLinesCleared > 0) {
    log.info(
      { evt: "team-reporting-lines-cleared", cleared: reportingLinesCleared },
      "cleared the retired reporting lines of team members",
    );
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
  if (failures.length > 1) {
    throw new AggregateError(
      failures.map((failure) => failure.error),
      failures.map((failure) => `${failure.what} failed: ${failure.error.message}`).join("; and "),
    );
  }
  const [failure] = failures;
  if (failure) {
    throw failure.error;
  }
  if (!sweep) {
    throw new Error("team membership sweep returned nothing");
  }
  return { ...sweep, projectLinksAdded, reportingLinesCleared };
}
