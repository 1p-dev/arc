/**
 * Put the seeded harness agents an instance already has, `claude` and
 * `codex`, in every project it already has, once (`agents/agent-harness/projects.ts`).
 *
 * WHY. Frank, 21 Nov 2026: they join every project the way General does. From
 * this build a new project starts with them (`createProject`), and
 * a seeded agent first seeded joins every project there is (`seed.ts`). The
 * two an instance seeded before this build are in the Default Project alone,
 * so they do not show in any other.
 *
 * WHAT IT DOES. Each seeded agent that is the instance's seeded harness agent
 * (its `agent_harness` row names its harness) becomes an ordinary member, with
 * `use` access, of each project it is not in. One line says how many links
 * were made (`evt=seeded_harness_agents_in_projects`).
 *
 * WHAT IT DOES NOT. Join an ordinary agent that holds one of the ids (made
 * before this build), or a harness agent somebody made. Run again: a project
 * that removes one afterwards keeps it out. An instance whose seeded agents are
 * not seeded yet (one coming from a build without them) is marked at once:
 * they join every project as they are first seeded.
 */

import { joinEveryProject, projectsWithoutAgent } from "../agents/agent-harness/projects.js";
import { seededHarnessAgentIdsHere } from "../agents/agent-harness/seeded-here.js";
import type { PlayerOneMigration } from "./types.js";

export const SEEDED_HARNESS_AGENTS_IN_PROJECTS_ID = "2026-11-21-seeded-harness-agents-in-projects";

/** The stable name of the line that says how many project links were made. */
export const SEEDED_HARNESS_AGENTS_IN_PROJECTS_EVENT = "seeded_harness_agents_in_projects";

export const migration: PlayerOneMigration = {
  id: SEEDED_HARNESS_AGENTS_IN_PROJECTS_ID,
  introducedIn: "4.0.38",
  kind: "boot-once",
  run: ({ log }) => {
    const joined = seededHarnessAgentIdsHere().map((agentId) => `${agentId}=${joinEveryProject(agentId)}`);
    log.info(
      `evt=${SEEDED_HARNESS_AGENTS_IN_PROJECTS_EVENT} ${joined.join(" ") || "none"}: the seeded harness agents are in every project, as General is`,
    );
  },
  verify: () => seededHarnessAgentIdsHere().every((agentId) => projectsWithoutAgent(agentId).length === 0),
};
