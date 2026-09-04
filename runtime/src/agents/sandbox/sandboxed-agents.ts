/**
 * Sandbox-flag lookup for agents.
 *
 * Reads the config file and returns whether the target agent declares its OWN
 * active `sandbox` block. Deliberately not `resolveSandboxConfigForAgent`,
 * which merges the global sandbox defaults in: this answers "is this agent
 * jailed", not "what sandbox settings apply to it". Used by:
 *   - context_search (clamp to sandbox scope)
 *   - workspace_write_file (enforce protected paths)
 *   - the UI (lock icon)
 *
 * Cached so per-turn lookups are cheap. The key is `configSourceCacheKey()`,
 * which moves for a root-config edit, for an agent directory appearing or
 * disappearing, and for any config write this process commits. The root
 * config's mtime alone was NOT enough: under files-only agent storage a create
 * writes `<state>/agents/<id>/agent.json` and never touches openclaw.json, so a
 * freshly forged sandboxed agent read as not-sandboxed until a restart and its
 * first turn was built on the operator prompt. See config/config-source-key.ts.
 *
 * The cache lives on a `Symbol.for` slot rather than in a module variable
 * because the plugin loader compiles `easy/plugin-sdk/easy-agents` in a
 * registry of its own: this module is evaluated twice, and two module-scoped
 * caches would mean `invalidateSandboxCache()` clearing only the copy the
 * caller happens to hold, the other going on answering from a stale set.
 */

import * as fs from "node:fs";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { configSourceCacheKey } from "../../config/config-source-key.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

interface CacheState {
  key: string;
  sandboxedIds: Set<string>;
}

const SANDBOX_FLAG_STATE_KEY = Symbol.for("easy.agents.sandbox.flag-cache");

const state = resolveGlobalSingleton<{ cache: CacheState | null }>(SANDBOX_FLAG_STATE_KEY, () => ({
  cache: null,
}));

function readAndCache(): CacheState {
  const configPath = resolveEasyConfigPath();
  const key = configSourceCacheKey(configPath);
  if (key === null) {
    return { key: "", sandboxedIds: new Set() };
  }
  if (state.cache && state.cache.key === key) {
    return state.cache;
  }

  let config: { agents?: { list?: Array<{ id?: string; sandbox?: unknown }> } } = {};
  try {
    config = composeAgentsIntoConfig(JSON.parse(fs.readFileSync(configPath, "utf-8")));
  } catch {
    return { key, sandboxedIds: new Set() };
  }

  const ids = new Set<string>();
  const list = Array.isArray(config.agents?.list) ? config.agents.list : [];
  for (const entry of list) {
    if (typeof entry.id !== "string") {
      continue;
    }
    // A sandbox block is only meaningful when `mode` is an active isolation
    // mode. Easy uses `{mode: "off"}` as an explicit "this agent is NOT
    // sandboxed" marker -- the block is present but declares opt-out. Earlier
    // logic treated any truthy sandbox block as sandboxed, which classified
    // main on host.example.com (`sandbox: {mode: "off"}`) as sandboxed and rewrote its
    // tool config to the support group on every sweep, stripping exec.
    if (isActiveSandboxMode(entry.sandbox)) {
      ids.add(entry.id);
    }
  }
  state.cache = { key, sandboxedIds: ids };
  return state.cache;
}

/**
 * Inspect an agent entry's `sandbox` block and return true only when it
 * actually isolates the agent. `{mode: "off"}` is a valid not-sandboxed
 * marker. Anything else with a recognised isolation mode counts as
 * sandboxed. Exported so the provisioning sweep can classify entries it
 * already holds without paying the file-read cost of isAgentSandboxed().
 */
export function isActiveSandboxMode(sandbox: unknown): boolean {
  if (!sandbox || typeof sandbox !== "object") {
    return false;
  }
  const mode = (sandbox as { mode?: unknown }).mode;
  if (mode === undefined || mode === null) {
    // Legacy configs that set sandbox = {} with no mode. Historically these
    // were treated as active; keep that behaviour rather than flipping it
    // silently.
    return true;
  }
  if (typeof mode !== "string") {
    return false;
  }
  return mode !== "off" && mode !== "none" && mode !== "disabled";
}

/** Return true if the named agent declares an active `sandbox` block. */
export function isAgentSandboxed(agentId: string): boolean {
  if (!agentId) {
    return false;
  }
  return readAndCache().sandboxedIds.has(agentId);
}

/** Snapshot of all sandboxed agent ids. */
export function listSandboxedAgents(): string[] {
  return Array.from(readAndCache().sandboxedIds).toSorted();
}

/**
 * Force a cache drop. Correctness does not rest on it -- the key moves on its
 * own for every config change (see `configSourceCacheKey`) -- so this is for
 * tests that write a fixture and want the next read to be unambiguous.
 */
export function invalidateSandboxCache(): void {
  state.cache = null;
}
