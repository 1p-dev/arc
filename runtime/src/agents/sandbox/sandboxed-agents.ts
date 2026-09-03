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
 * mtime-cached so per-turn lookups are cheap. The cache invalidates when the
 * config file's mtime changes.
 *
 * The cache lives on a `Symbol.for` slot rather than in a module variable
 * because the plugin loader compiles `easy/plugin-sdk/easy-agents` in a
 * registry of its own: this module is evaluated twice, and two module-scoped
 * caches would mean `invalidateSandboxCache()` -- called by the writers after a
 * config change -- clearing only the copy the writer happens to hold. The other
 * copy would keep answering from a stale set until the config mtime moved on
 * its own, which is a stale answer to "is this agent jailed".
 */

import * as fs from "node:fs";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

interface CacheState {
  mtimeMs: number;
  sandboxedIds: Set<string>;
}

const SANDBOX_FLAG_STATE_KEY = Symbol.for("easy.agents.sandbox.flag-cache");

const state = resolveGlobalSingleton<{ cache: CacheState | null }>(SANDBOX_FLAG_STATE_KEY, () => ({
  cache: null,
}));

function readAndCache(): CacheState {
  const configPath = resolveEasyConfigPath();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(configPath);
  } catch {
    return { mtimeMs: 0, sandboxedIds: new Set() };
  }
  if (state.cache && state.cache.mtimeMs === stat.mtimeMs) {
    return state.cache;
  }

  let config: { agents?: { list?: Array<{ id?: string; sandbox?: unknown }> } } = {};
  try {
    config = composeAgentsIntoConfig(JSON.parse(fs.readFileSync(configPath, "utf-8")));
  } catch {
    return { mtimeMs: stat.mtimeMs, sandboxedIds: new Set() };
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
  state.cache = { mtimeMs: stat.mtimeMs, sandboxedIds: ids };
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

/** Force a cache drop (used after a config write we initiated). */
export function invalidateSandboxCache(): void {
  state.cache = null;
}
