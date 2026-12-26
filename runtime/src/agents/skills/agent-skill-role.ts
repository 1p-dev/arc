/**
 * Agent role resolution for skill routing.
 *
 * Maps agentId -> one of "main" | "worker" | "coordinator" | "sandbox" | null.
 * Used by skills-sync to pick the right role-specific skills directory
 * (`skills-<role>/` under the config home) when building the search index and
 * resolving skills_load targets.
 *
 * Reads the config through the shared projection cache in
 * `../policy/agent-entry-cache.ts`, which owns the config-source key, the
 * per-registry slot and the last-good-answer policy. The root config's mtime
 * alone cannot see a files-only agent write, so a newly created agent kept
 * resolving to the wrong skills tree until a restart; the source key covers
 * that. A config this reader cannot parse now keeps the previous roles rather
 * than demoting every agent to "worker" until the next good read.
 */

import { type AgentEntryCache, createAgentEntryCache } from "../policy/agent-entry-cache.js";
import { resolveAgentLocalResourcePrincipal } from "../policy/local-resource-principal.js";

export type AgentSkillRole = "main" | "worker" | "coordinator" | "sandbox";

/** Every role, one `skills-<role>` tree each under the config home. */
export const AGENT_SKILL_ROLES: readonly AgentSkillRole[] = ["main", "worker", "coordinator", "sandbox"];

type SkillRoleSets = { mainIds: Set<string>; coordinatorIds: Set<string> };

// Built on first use, never at module scope: see the note in
// `../policy/agent-entry-cache.ts` on the import cycle this module sits in.
let skillRolesCache: AgentEntryCache<SkillRoleSets> | null = null;

function skillRoles(): AgentEntryCache<SkillRoleSets> {
  skillRolesCache ??= createAgentEntryCache<SkillRoleSets>({
    stateKey: Symbol.for("player-one.agents.skill-role-cache"),
    empty: () => ({ mainIds: new Set<string>(), coordinatorIds: new Set<string>() }),
    project: (entries) => {
      const mainIds = new Set<string>();
      const coordinatorIds = new Set<string>();
      for (const entry of entries) {
        if (typeof entry.id !== "string") {
          continue;
        }
        if (entry.default === true) {
          mainIds.add(entry.id);
        }
        // Coordinator identified by the well-known id or the messaging tool
        // profile (legacy heuristic consistent with agent-provision.ts).
        if (entry.id === "coordinator" || (entry.tools as { profile?: unknown } | undefined)?.profile === "messaging") {
          coordinatorIds.add(entry.id);
        }
      }
      return { mainIds, coordinatorIds };
    },
  });
  return skillRolesCache;
}

/**
 * Resolve an agent's role for skill routing. Returns one of the four
 * categories or null if the agent id is empty / unknown.
 *
 * Priority: sandbox > main > coordinator > worker. A sandboxed agent is
 * always "sandbox" regardless of other flags; this matters because we
 * never layer main/worker skills onto a sandboxed agent.
 */
export function resolveAgentSkillRole(agentId: string): AgentSkillRole | null {
  if (!agentId) {
    return null;
  }
  // One question, three answers. An agent with no principal here has no role
  // here either: it is not built from this instance's skills and never loads
  // them, and null rather than "worker" because a worker role would have
  // skills-sync build it a local skills tree.
  const principal = resolveAgentLocalResourcePrincipal(agentId);
  if (principal === "none") {
    return null;
  }
  if (principal === "sandboxed") {
    return "sandbox";
  }
  const roles = skillRoles().value();
  if (roles.mainIds.has(agentId)) {
    return "main";
  }
  if (roles.coordinatorIds.has(agentId)) {
    return "coordinator";
  }
  // Everything else with a non-empty id is a worker.
  return "worker";
}

/**
 * Force a cache drop. Correctness does not rest on it -- the key moves on its
 * own for every config change (see `configSourceCacheKey`) -- so this is for
 * tests that write a fixture and want the next read to be unambiguous.
 */
export function invalidateAgentRoleCache(): void {
  skillRoles().invalidate();
}
