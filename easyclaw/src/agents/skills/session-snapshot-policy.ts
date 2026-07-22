import { isEngramAgentId } from "../../engram/runtime-policy.js";

export type AgentSkillsSnapshotResolution<T> = {
  skillsSnapshot: T | undefined;
  needsPersistence: boolean;
};

/** Engram has a gateway-owned prompt and native tool surface, so it must not
 * discover, load, or persist workspace skills. Ordinary agents retain their
 * existing snapshot resolution path. */
export function resolveAgentSkillsSnapshotForRun<T>(params: {
  agentId: string | undefined;
  resolveOrdinarySnapshot: () => AgentSkillsSnapshotResolution<T>;
}): AgentSkillsSnapshotResolution<T> {
  if (isEngramAgentId(params.agentId)) {
    return { skillsSnapshot: undefined, needsPersistence: false };
  }
  return params.resolveOrdinarySnapshot();
}
