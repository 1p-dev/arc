import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { easyStatePath } from "../../../canon/paths.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
/**
 * Per-agent tool configuration persistence.
 *
 * Stores each agent's group assignment and per-agent allow/deny overrides
 * in `plugin-state.json` under `toolConfig[agentId]`. We never write this
 * to openclaw.json -- the runtime's strict schema rejects unknown keys.
 *
 * The resolved tool config (profile/alsoAllow/deny) is written to
 * openclaw.json by the provisioning sweep; this file only holds the
 * inputs (group + operator overrides).
 *
 * Load-once pattern: `loadToolConfigCache()` reads plugin-state.json at
 * plugin init. `getAgentToolConfig()` is synchronous and returns the
 * cached entry. `setAgentToolConfig()` updates both cache and disk, and
 * writes nothing when the file already holds the entry it would store.
 */
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { ENGRAM_AGENT_ID } from "../../policy/system-agents.js";
import { PLUGIN_STATE_BASENAME } from "../../registry/preload-skills.js";
import { isKnownGroup, type ToolGroup } from "../policy/agent-groups.js";

/** Stored per-agent tool configuration. Group is required; overrides default to []. */
export type AgentToolConfig = {
  group: ToolGroup;
  alsoAllow: string[];
  deny: string[];
  /** Unix millis of last operator edit. */
  updatedAt?: number;
};

type ToolConfigMap = Record<string, AgentToolConfig>;

// ONE cache per process: the plugin loader evaluates this module a second
// time behind the seam, and a module-scoped `let` would let a write through
// one copy leave the other serving the config it loaded at boot
// (plugin-graph-singleton.test.ts proves the two graphs share this).
const cacheState = resolveGlobalSingleton<{ cache: ToolConfigMap | null }>(
  Symbol.for("easy.tool-registry.agent-tool-config"),
  () => ({ cache: null }),
);

function pluginStatePath(): string {
  return easyStatePath(PLUGIN_STATE_BASENAME);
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

function parseToolConfigMap(raw: unknown): ToolConfigMap {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const out: ToolConfigMap = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const v = value as Record<string, unknown>;
    const group = typeof v.group === "string" && isKnownGroup(v.group) ? v.group : null;
    if (!group) {
      continue;
    }
    out[agentId] = {
      group,
      alsoAllow: Array.isArray(v.alsoAllow) ? v.alsoAllow.filter((t) => typeof t === "string") : [],
      deny: Array.isArray(v.deny) ? v.deny.filter((t) => typeof t === "string") : [],
      ...(typeof v.updatedAt === "number" && { updatedAt: v.updatedAt }),
    };
  }
  return out;
}

/**
 * Current tool-config schema version. Bump when the meaning of stored
 * per-agent overrides changes incompatibly (group rename, tool
 * categorisation rewrite, etc.). The version is stored on disk in
 * plugin-state.json's `toolConfigVersion` field.
 *
 * The migration in loadToolConfigCache wipes stale toolConfig entries
 * when the stored version is below this number, falling all agents back
 * to the pure group default on the next provisioning sweep. Operators
 * who want to keep custom per-agent allow/deny lists can re-add them
 * through the UI after the migration.
 *
 * v1 → v2 (2026-05-19): post-`TOOLS_ANY_ACTIVE` extraction + dropped
 *   `SUPPORT_DENY_TOOLS`. Old per-agent overrides referenced tools that
 *   are now in group defaults (duplicated) or referenced the now-gone
 *   support deny list (stale).
 * v2 → v3 (2026-06-23): `webhook` tool added to the main group
 *   (`TOOLS_OC_WEBHOOK` in `MAIN_EXTRA_TOOLS`, Plan 04). Existing installs
 *   carry a resolved config from before the tool existed, so re-resolve from
 *   group defaults to pick it up.
 * v3 → v4 (2026-07-01): `fold_relocate` added to `TOOLS_MEMORY_SYSTEMS` and
 *   `avatar_browse` added to `TOOLS_PROVISIONING` (both in `MAIN_EXTRA_TOOLS`).
 *   Existing installs carry a resolved config from before these tools were
 *   grouped, so re-resolve from group defaults to pick them up -- otherwise
 *   `tools_load` returns `unavailable_for_agent` and main must self-grant.
 * v4 → v5 (2026-07-02): `memory_system_rescan` + `memory_system_attach_fold`
 *   added to `TOOLS_MEMORY_SYSTEMS`. The 0.3.53 update note depends on both
 *   (registry title refresh + switching on search for never-wired memories);
 *   the live run on ai.host.example.com skipped those steps because no tool existed.
 * v5 → v6 (2026-07-11): `project_list` added to `TOOLS_ANY_ACTIVE` so agents
 *   can resolve an explicit `project_id` before using a creation tool.
 * v6 → v7 (2026-07-16): `oc_vault` added to every ordinary active role and
 *   `oc_vault_manage` added to the default owner role. Re-resolve stored
 *   policies so existing agents receive the new secure-item surface.
 * v7 → v8 (2026-07-19): operator-only Vault decisions moved behind the
 *   authenticated UI transport. Remove the stale agent management tool while
 *   retaining `oc_vault` for search, local sharing and access requests.
 * v8 → v9 (2026-07-20): `connections` added to `TOOLS_PROVISIONING` for the
 *   runtime-owned, tenant-specific OAuth setup flow. Re-resolve existing main
 *   agents so the Google Workspace skill can call it without self-granting.
 * v9 → v10 (2026-07-21): guarded `workspace_move_file` and
 *   `workspace_delete_file` added to the ordinary Workspace file surface so
 *   existing Engram and worker policies receive the new file operations.
 * v10 → v11 (2026-07-23): `timer` added to every agent except Engram and
 *   passthrough, including support and sandbox agents. Re-resolve stored
 *   policies so existing agents receive the current-chat callback surface.
 * v11 → v12 (2026-07-30): `fold_status` and guarded `fold_indexing` added to
 *   the Management group. Re-resolve main-agent policy so existing installs
 *   receive the first-class Fold runtime controls.
 * v12 → v13 (2026-08-09): `channel_pairing` added to the main provisioning
 *   group so channel setup can approve inbound DM pairing without invoking a
 *   nested Easy CLI process.
 * v13 → v14 (2026-09-14): `channel_inbound` added to the main provisioning
 *   group. Without the bump the name reaches a stored policy that predates it,
 *   where it resolves to nothing and is reported as an unknown tool; the
 *   re-resolve is what puts the inbound routing surface and the email filter
 *   dry run in front of an agent that already exists.
 */
/**
 * Exported so a test pins the CONTRACT (the migration writes the current
 * version, and a stored version below it wipes overrides) rather than the
 * digit. Five suites carried the number as a literal, and the bump to 14 broke
 * eighteen assertions that were only ever restating the constant.
 */
export const TOOL_CONFIG_VERSION = 14;

/**
 * Load the tool-config cache from plugin-state.json. Safe to call multiple
 * times -- subsequent calls reload from disk (useful after external edits).
 *
 * Runs the version migration on first call: if the stored
 * `toolConfigVersion` is missing or below TOOL_CONFIG_VERSION, the
 * `toolConfig` map is wiped (one-shot) so every agent picks up the
 * current group defaults on the next provisioning sweep. The version
 * is then bumped on disk so the migration never runs again.
 */
export function loadToolConfigCache(): void {
  const state = readPluginStateSync();
  const storedVersion = typeof state.toolConfigVersion === "number" ? state.toolConfigVersion : 0;
  if (storedVersion < TOOL_CONFIG_VERSION) {
    const previousCount = Object.keys(parseToolConfigMap(state.toolConfig)).length;
    state.toolConfig = {};
    state.toolConfigVersion = TOOL_CONFIG_VERSION;
    try {
      fs.writeFileSync(pluginStatePath(), JSON.stringify(state, null, 2) + "\n", "utf-8");
      console.log(
        `[agent-tool-config] migrated v${storedVersion} -> v${TOOL_CONFIG_VERSION}: ` +
          `cleared ${previousCount} per-agent override(s); agents now resolve from pure group defaults`,
      );
    } catch (err) {
      console.warn(`[agent-tool-config] migration write failed: ${(err as Error).message}`);
    }
  }
  cacheState.cache = parseToolConfigMap(state.toolConfig);
}

/** Get the stored tool config for an agent, or null if none is set. */
export function getAgentToolConfig(agentId: string): AgentToolConfig | null {
  if (cacheState.cache === null) {
    loadToolConfigCache();
  }
  return cacheState.cache?.[agentId] ?? null;
}

/** Snapshot of all stored tool configs (for UI listing / debug). */
export function getAllAgentToolConfigs(): ToolConfigMap {
  if (cacheState.cache === null) {
    loadToolConfigCache();
  }
  return { ...cacheState.cache };
}

/**
 * Persist an agent's tool config. Updates both the in-memory cache and
 * plugin-state.json atomically-ish (read, mutate, write).
 *
 * A save that stores exactly what the file already holds writes nothing and
 * returns the stored entry: the only difference would be a fresh `updatedAt`,
 * so a no-op save from the operator's Tools tab would move the "last edit"
 * stamp and rewrite the file for nothing. Same rule as the boot sweep's
 * `sameResolvedConfig` skip and the no-op `config.patch` (2026-06-04):
 * acknowledge without writing.
 */
export async function setAgentToolConfig(
  agentId: string,
  next: { group: ToolGroup; alsoAllow?: string[]; deny?: string[] },
): Promise<AgentToolConfig> {
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent");
  }
  if (!isKnownGroup(next.group)) {
    throw new Error(`unknown tool group: ${textFromUnknown(next.group)}`);
  }
  const entry: AgentToolConfig = {
    group: next.group,
    alsoAllow: dedupeSort(next.alsoAllow ?? []),
    deny: dedupeSort(next.deny ?? []),
    updatedAt: Date.now(),
  };
  const state = await readPluginState();
  const map = parseToolConfigMap(state.toolConfig);
  const current = map[agentId];
  if (current && sameStoredConfig(current, entry)) {
    // Nothing to write; the disk map is still the truth, so the cache takes it.
    cacheState.cache = map;
    return current;
  }
  map[agentId] = entry;
  state.toolConfig = map;
  await writePluginState(state);
  cacheState.cache = map;
  return entry;
}

/**
 * Do two stored entries say the same thing? `updatedAt` is deliberately not
 * compared -- it is the stamp a write would refresh, not part of the config.
 * The lists are compared in order because both sides come out of
 * `dedupeSort()` on the way in, so an equal-set-but-unsorted entry left by an
 * older build is still normalised by the next save.
 */
function sameStoredConfig(a: AgentToolConfig, b: AgentToolConfig): boolean {
  return (
    a.group === b.group &&
    JSON.stringify(a.alsoAllow) === JSON.stringify(b.alsoAllow) &&
    JSON.stringify(a.deny) === JSON.stringify(b.deny)
  );
}

/** Remove an agent's tool config (falls back to role default on next resolve). */
export async function deleteAgentToolConfig(agentId: string): Promise<void> {
  const state = await readPluginState();
  const map = parseToolConfigMap(state.toolConfig);
  if (!(agentId in map)) {
    return;
  }
  delete map[agentId];
  state.toolConfig = map;
  await writePluginState(state);
  cacheState.cache = map;
}

function dedupeSort(xs: string[]): string[] {
  return Array.from(new Set(xs.filter((t) => typeof t === "string" && t.length > 0))).toSorted();
}
