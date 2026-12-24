// The id an archive's agent takes on this instance when the archive spells it
// in a form this instance does not write (`Writer` for `writer`).

import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";

/** Whether the agent applier writes this id: only one in its canonical form. */
export function isWritableAgentId(id: string): boolean {
  return id === normalizeAgentId(id);
}

/**
 * The canonical target of each archived agent whose id differs from it only in
 * case, keyed `agent:<source id>`. An id with any other character is not
 * mapped, because replacing characters could turn it into another agent's id,
 * and neither is one whose canonical form another agent of the archive has.
 */
export function canonicalAgentTargets(entities: ReadonlyArray<{ type: string; id: string }>): Record<string, string> {
  const agentIds = entities.filter((entity) => entity.type === "agent").map((entity) => entity.id);
  const taken = new Set(agentIds);
  const targets: Record<string, string> = {};
  for (const id of agentIds) {
    if (isWritableAgentId(id) || id !== id.trim() || !isValidAgentId(id)) {
      continue;
    }
    const canonical = normalizeAgentId(id);
    if (!taken.has(canonical)) {
      taken.add(canonical);
      targets[`agent:${id}`] = canonical;
    }
  }
  return targets;
}
