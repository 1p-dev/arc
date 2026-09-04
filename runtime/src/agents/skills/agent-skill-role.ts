/**
 * Agent role resolution for skill routing.
 *
 * Maps agentId -> one of "main" | "worker" | "coordinator" | "sandbox" | null.
 * Used by skills-sync to pick the right role-specific skills directory
 * (`skills-<role>/` under the config home) when building the search index and
 * resolving skills_load targets.
 *
 * Reads the config file with caching so per-turn lookups are cheap. The key is
 * `configSourceCacheKey()`, the same one the sandbox-flag cache uses: the root
 * config's mtime alone cannot see a files-only agent write, so a newly created
 * agent kept resolving to the wrong skills tree until a restart. The cache is
 * its own, separate from the sandbox flag's. It sits on a `Symbol.for` slot for
 * the same reason the sandbox flag's does -- the plugin loader evaluates this
 * module a second time in its own registry, and one `invalidateAgentRoleCache()`
 * has to clear the cache both graphs read.
 */

import * as fs from "node:fs";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { configSourceCacheKey } from "../../config/config-source-key.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isAgentSandboxed } from "../sandbox/sandboxed-agents.js";

export type AgentSkillRole = "main" | "worker" | "coordinator" | "sandbox";

interface AgentEntry {
  id?: string;
  default?: unknown;
  tools?: { profile?: unknown };
}

interface CacheState {
  key: string;
  mainIds: Set<string>;
  coordinatorIds: Set<string>;
}

const AGENT_SKILL_ROLE_STATE_KEY = Symbol.for("easy.agents.skill-role-cache");

const state = resolveGlobalSingleton<{ cache: CacheState | null }>(AGENT_SKILL_ROLE_STATE_KEY, () => ({ cache: null }));

function readAndCache(): CacheState {
  const configPath = resolveEasyConfigPath();
  const key = configSourceCacheKey(configPath);
  if (key === null) {
    return { key: "", mainIds: new Set(), coordinatorIds: new Set() };
  }
  if (state.cache && state.cache.key === key) return state.cache;

  let config: { agents?: { list?: AgentEntry[] } } = {};
  try {
    config = composeAgentsIntoConfig(JSON.parse(fs.readFileSync(configPath, "utf-8")));
  } catch {
    return { key, mainIds: new Set(), coordinatorIds: new Set() };
  }

  const mainIds = new Set<string>();
  const coordinatorIds = new Set<string>();
  const list = Array.isArray(config.agents?.list) ? config.agents!.list : [];
  for (const entry of list) {
    if (typeof entry.id !== "string") continue;
    if (entry.default === true) mainIds.add(entry.id);
    // Coordinator identified by the well-known id or the messaging tool profile
    // (legacy heuristic consistent with agent-provision.ts).
    if (entry.id === "coordinator" || entry.tools?.profile === "messaging") {
      coordinatorIds.add(entry.id);
    }
  }
  state.cache = { key, mainIds, coordinatorIds };
  return state.cache;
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
  if (!agentId) return null;
  if (isAgentSandboxed(agentId)) return "sandbox";
  const cache = readAndCache();
  if (cache.mainIds.has(agentId)) return "main";
  if (cache.coordinatorIds.has(agentId)) return "coordinator";
  // Everything else with a non-empty id is a worker.
  return "worker";
}

/**
 * Force a cache drop. Correctness does not rest on it -- the key moves on its
 * own for every config change (see `configSourceCacheKey`) -- so this is for
 * tests that write a fixture and want the next read to be unambiguous.
 */
export function invalidateAgentRoleCache(): void {
  state.cache = null;
}
