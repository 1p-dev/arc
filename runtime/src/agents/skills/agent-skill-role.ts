/**
 * Agent role resolution for skill routing.
 *
 * Maps agentId -> one of "main" | "worker" | "coordinator" | "sandbox" | null.
 * Used by skills-sync to pick the right role-specific skills directory
 * (`skills-<role>/` under the config home) when building the search index and
 * resolving skills_load targets.
 *
 * Reads the config file with mtime caching so per-turn lookups are cheap. The
 * cache is its own, separate from the sandbox flag's: a writer that changes an
 * agent's sandbox block drops both. It sits on a `Symbol.for` slot for the same
 * reason the sandbox flag's does -- the plugin loader evaluates this module a
 * second time in its own registry, and one `invalidateAgentRoleCache()` has to
 * clear the cache both graphs read.
 */

import * as fs from "node:fs";
import { resolveEasyConfigPath } from "../../canon/paths.js";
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
  mtimeMs: number;
  mainIds: Set<string>;
  coordinatorIds: Set<string>;
}

const AGENT_SKILL_ROLE_STATE_KEY = Symbol.for("easy.agents.skill-role-cache");

const state = resolveGlobalSingleton<{ cache: CacheState | null }>(
  AGENT_SKILL_ROLE_STATE_KEY,
  () => ({ cache: null }),
);

function readAndCache(): CacheState {
  const configPath = resolveEasyConfigPath();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(configPath);
  } catch {
    return { mtimeMs: 0, mainIds: new Set(), coordinatorIds: new Set() };
  }
  if (state.cache && state.cache.mtimeMs === stat.mtimeMs) return state.cache;

  let config: { agents?: { list?: AgentEntry[] } } = {};
  try {
    config = composeAgentsIntoConfig(JSON.parse(fs.readFileSync(configPath, "utf-8")));
  } catch {
    return { mtimeMs: stat.mtimeMs, mainIds: new Set(), coordinatorIds: new Set() };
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
  state.cache = { mtimeMs: stat.mtimeMs, mainIds, coordinatorIds };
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

/** Force a cache drop (used after a config write we initiated). */
export function invalidateAgentRoleCache(): void {
  state.cache = null;
}
