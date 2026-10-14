/**
 * Per-agent ownership persistence.
 *
 * `ownerAgentId` declares which agent is authorised to mutate another agent's
 * configuration (tools, skills, prompt, shared workspaces). In v1 every
 * sandboxed agent is owned by `"main"`, and an agent with no recorded owner is
 * treated as owned by `"main"` too, which is how the main agent keeps editing
 * ordinary agents. The field is not in the config file -- the strict schema
 * rejects unknown keys -- so it lives in `plugin-state.json` under
 * `ownerAgent[agentId]`.
 *
 * Load-once cache, refreshed by every writer here; the sync getter serves the
 * provisioning sweep and the RPC handlers. The state file is shared with the
 * agent title, preloadSkills, tool-config and usage caches, each of which
 * read-modify-writes the whole document; chunk 13 gives it one owner.
 *
 * The cache is on a `Symbol.for` slot, not a module variable. The plugin loader
 * evaluates this module a second time in a registry of its own, and this cache
 * has no mtime gate to save it: it is loaded once and then refreshed only by
 * the writers in this file. Two copies would mean a `setAgentOwner` in one
 * graph leaving the other answering `assertOwnerOrThrow` from the ownership map
 * as it stood at boot -- a stale answer to "may this agent edit that one".
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { playerOneStatePath } from "../../canon/paths.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { PLUGIN_STATE_BASENAME } from "../registry/preload-skills.js";

type OwnerMap = Record<string, string>;

const AGENT_OWNERSHIP_STATE_KEY = Symbol.for("player-one.agents.sandbox.ownership-cache");

const state = resolveGlobalSingleton<{ cache: OwnerMap | null }>(AGENT_OWNERSHIP_STATE_KEY, () => ({
  cache: null,
}));

function pluginStatePath(): string {
  return playerOneStatePath(PLUGIN_STATE_BASENAME);
}

function readPluginStateSync(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(pluginStatePath(), "utf-8"));
  } catch {
    return {};
  }
}

async function readPluginState(): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fsp.readFile(pluginStatePath(), "utf-8"));
  } catch {
    return {};
  }
}

async function writePluginState(state: Record<string, unknown>): Promise<void> {
  await fsp.writeFile(pluginStatePath(), JSON.stringify(state, null, 2) + "\n", "utf-8");
}

function parseOwnerMap(raw: unknown): OwnerMap {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const out: OwnerMap = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && value.length > 0) {
      out[agentId] = value;
    }
  }
  return out;
}

/** Load the ownership cache from plugin-state.json. Safe to call repeatedly. */
export function loadAgentOwnershipCache(): void {
  const stored = readPluginStateSync();
  state.cache = parseOwnerMap(stored.ownerAgent);
}

/** Get the owner agent for a given agent id, or null if none recorded. */
export function getAgentOwner(agentId: string): string | null {
  if (state.cache === null) {
    loadAgentOwnershipCache();
  }
  return state.cache?.[agentId] ?? null;
}

/** Snapshot of all owner assignments (for debug / audit). */
export function getAllAgentOwners(): OwnerMap {
  if (state.cache === null) {
    loadAgentOwnershipCache();
  }
  return { ...state.cache };
}

/**
 * Persist an ownership assignment. Overwrites an existing entry.
 * Returns the stored value.
 */
export async function setAgentOwner(agentId: string, ownerAgentId: string): Promise<string> {
  if (!agentId || !ownerAgentId) {
    throw new Error("agentId and ownerAgentId are required");
  }
  const stored = await readPluginState();
  const map = parseOwnerMap(stored.ownerAgent);
  map[agentId] = ownerAgentId;
  stored.ownerAgent = map;
  await writePluginState(stored);
  state.cache = map;
  return ownerAgentId;
}

/** Remove an ownership assignment. */
export async function deleteAgentOwner(agentId: string): Promise<void> {
  const stored = await readPluginState();
  const map = parseOwnerMap(stored.ownerAgent);
  if (!(agentId in map)) {
    return;
  }
  delete map[agentId];
  stored.ownerAgent = map;
  await writePluginState(stored);
  state.cache = map;
}

/**
 * Guard helper: throws if `callerAgentId` is not the owner of `targetAgentId`.
 * Returns silently on success. Use in any RPC that mutates a sandboxed agent.
 *
 * The owner of owner-less agents (main, workers, etc.) is treated as "main"
 * by convention so the main agent can always edit non-sandboxed agents.
 */
export function assertOwnerOrThrow(callerAgentId: string, targetAgentId: string): void {
  const owner = getAgentOwner(targetAgentId) ?? "main";
  if (callerAgentId !== owner) {
    throw new Error(`not_owner: agent '${callerAgentId}' cannot edit '${targetAgentId}' (owner is '${owner}')`);
  }
}
