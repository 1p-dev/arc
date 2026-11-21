/**
 * The seeded harness agents this instance has (`seeded.ts`): each whose row
 * of `agent_harness` names its harness. An ordinary agent that holds one of
 * the ids (somebody's own `claude`, made before harness agents) is not one,
 * and neither is a seed not seeded yet. Read by the project store for a new
 * project's members and by the one-time step that puts them in every project
 * (`projects.ts`).
 */

import { SEEDED_HARNESS_AGENTS } from "./seeded.js";
import { getAgentHarness } from "./store.js";

export function seededHarnessAgentIdsHere(): string[] {
  return SEEDED_HARNESS_AGENTS.filter((seed) => getAgentHarness(seed.agentId)?.harness === seed.harness).map(
    (seed) => seed.agentId,
  );
}
