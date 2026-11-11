import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
/**
 * Per-agent tool configuration persistence.
 *
 * Stores each agent's group assignment and per-agent allow/deny overrides
 * in `plugin-state.json` under `toolConfig[agentId]`. We never write this
 * to 1p.json -- the runtime's strict schema rejects unknown keys.
 *
 * The resolved tool config (profile/alsoAllow/deny) is written to
 * 1p.json by the provisioning sweep; this file only holds the
 * inputs (group + operator overrides). Those inputs are the operator's,
 * and nothing here throws them away -- see TOOL_CONFIG_VERSION for what a
 * version bump does and does not do.
 *
 * Load-once pattern: `loadToolConfigCache()` reads plugin-state.json at
 * plugin init. `getAgentToolConfig()` is synchronous and returns the
 * cached entry. `setAgentToolConfig()` updates both cache and disk, and
 * writes nothing when the file already holds the entry it would store.
 *
 * The file is shared with four other sections, and every read and write of it
 * goes through its one owner (`agent-record/plugin-state-file.ts`).
 */
import { textFromUnknown } from "../../../shared/unknown-text.js";
import {
  type PluginState,
  readPluginStateFileSync,
  updatePluginStateFile,
  updatePluginStateFileSync,
} from "../../agent-record/plugin-state-file.js";
import { ENGRAM_AGENT_ID } from "../../policy/system-agents.js";
import { isKnownGroup, type ToolGroup } from "../policy/agent-groups.js";
import {
  normaliseStaleToolName,
  RENAMED_TOOL_ALIASES,
  STORED_POLICY_LISTS,
  type StoredPolicyList,
} from "../policy/stale-tool-name.js";

/**
 * Per-agent tool overrides live in plugin-state.json, which the config audit
 * does not cover, so a write here left no trace anywhere. Until it is audited
 * properly, every write says so on the log at info: who was changed and how
 * big the two override lists ended up.
 */
const log = createSubsystemLogger("agent-tool-config");

/** Stored per-agent tool configuration. Group is required; overrides default to []. */
export type AgentToolConfig = {
  group: ToolGroup;
  alsoAllow: string[];
  deny: string[];
  /** Unix millis of last operator edit. */
  updatedAt?: number;
};

type ToolConfigMap = Record<string, AgentToolConfig>;

/** This section's key in plugin-state.json. */
export const TOOL_CONFIG_STATE_KEY = "toolConfig";

// ONE cache per process: the plugin loader evaluates this module a second
// time behind the seam, and a module-scoped `let` would let a write through
// one copy leave the other serving the config it loaded at boot
// (plugin-graph-singleton.test.ts proves the two graphs share this).
const cacheState = resolveGlobalSingleton<{ cache: ToolConfigMap | null }>(
  Symbol.for("player-one.tool-registry.agent-tool-config"),
  () => ({ cache: null }),
);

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
 * Current tool-config schema version. Bump when a tool joins a group
 * template and existing installs have to re-resolve to receive it. The
 * version is stored on disk in plugin-state.json's `toolConfigVersion`
 * field.
 *
 * A bump does NOT cost the operator their overrides. Until 2026-09-14 the
 * migration wiped the whole `toolConfig` map, so every stored `alsoAllow`
 * and `deny` on every agent died on the first boot of a release that moved
 * the number -- mai logged "migrated v13 -> v14: cleared 2 per-agent
 * override(s)" on 0.3.233 and the operator's deny lists were gone. A deny
 * lives only in this file, so it vanished outright; an `alsoAllow` of a tool
 * the group template already granted came back with the template and looked
 * preserved, which is exactly the "deny discarded, alsoAllow persists"
 * shape reported in #729. The operator's ruling that day: a version bump
 * keeps every stored group, `alsoAllow` and `deny`.
 *
 * What the bump is actually for is the layer UNDERNEATH: `resolveAgentTools`
 * rebuilds `agents.list[].tools` from the current group template plus the
 * stored override on every provisioning sweep, so a tool added to a template
 * reaches an existing agent without touching the override at all.
 *
 * The one thing the migration may take out of a stored list is a name that
 * no longer exists -- a spelling a finished rename retired
 * (`RENAMED_TOOL_ALIASES`, the #658 vocabulary). Those entries match no tool,
 * so removing one changes no agent's access; what it stops is the
 * unknown-entry warning every agent construction emits for ever. Each drop
 * is logged by agent and name.
 *
 * Deliberately NOT classified against the live catalogue. `listTools()` at
 * the moment `loadToolConfigCache` runs is incomplete: the boot primes this
 * cache (player-one-registrations/install.ts) BEFORE `registerDynamicToolsOnBoot`,
 * and a tenant's dynamic tools are named in stored overrides
 * (`restoredFrom: "dynamic-tool"` in the #658 preview). Reading "absent from
 * the catalogue" as "stale" at that instant would delete exactly the grants
 * this change exists to protect.
 *
 * No step below changed the MEANING of a stored name, which is why none of
 * them is handled by name. The v1 -> v2 candidate was checked: dropping
 * `SUPPORT_DENY_TOOLS` removed a redundant deny list from the support
 * TEMPLATE (the support allow list contains a core tool, so it is exclusive
 * and the denies were belt-and-braces). A stored operator `deny` of any of
 * those names is still unioned into `denySet` by `resolveTools` and still
 * denies the same tool, so it is kept.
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
 *   the live run on tenant-1a2b3c4e skipped those steps because no tool existed.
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
 *   nested Player One CLI process.
 * v13 → v14 (2026-09-14): `channel_inbound` added to the main provisioning
 *   group. Without the bump the name reaches a stored policy that predates it,
 *   where it resolves to nothing and is reported as an unknown tool; the
 *   re-resolve is what puts the inbound routing surface and the email filter
 *   dry run in front of an agent that already exists.
 * v14 → v15 (2026-09-24): `permission_request` added to `TOOLS_ANY_ACTIVE`
 *   (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9). Agents no
 *   longer change permissions themselves; they ask, so every existing
 *   non-sandboxed agent needs the tool that asks.
 * v15 → v16 (2026-10-26): `share` added to `TOOLS_ANY_ACTIVE`
 *   (private-repo/1p/plans/shared-documents/ D28). An existing agent's stored policy
 *   predates the name, so the re-resolve is what hands it the tool its share
 *   chats need.
 * v16 → v17 (2026-11-10): `journal` added to `TOOLS_ANY_ACTIVE`
 *   (private-repo/1p/plans/arc/PLAN.md, "The journal"). Loadable only, through the
 *   `arc` toolset; the re-resolve lets an existing agent load it.
 * v17 → v18 (2026-11-10): `pins` added to `TOOLS_ANY_ACTIVE`: files, texts,
 *   skills and tools any session pins to itself or below it. Loadable only;
 *   the re-resolve lets an existing agent load it.
 */
/**
 * Exported so a test pins the CONTRACT (the migration stamps the current
 * version and keeps every stored override) rather than the digit. Five suites
 * carried the number as a literal, and the bump to 14 broke eighteen
 * assertions that were only ever restating the constant.
 */
export const TOOL_CONFIG_VERSION = 18;

/**
 * A name a migration is allowed to take out of a stored override, mapped to
 * the name the tool answers to now.
 *
 * One owner for the fact "this policy entry is the former spelling of a tool
 * that still exists": `policy/stale-tool-name.ts`, which is also what the
 * #658 preview and the `agent.tools.staleName.*` RPCs read. A name earns a
 * place there only when the rename is finished -- the old spelling registers
 * nothing, no shipped template emits it (`agent-tool-groups-retired-names.test.ts`
 * enforces that), and the new name registers the same capability -- which is
 * what makes an unattended removal safe.
 */
function retiredToolNames(): Map<string, string> {
  const retired = new Map<string, string>();
  for (const [formerName, liveName] of Object.entries(RENAMED_TOOL_ALIASES)) {
    retired.set(normaliseStaleToolName(formerName), liveName);
  }
  return retired;
}

/** One name a migration took out of one agent's stored override. */
type RetiredNameDrop = { agentId: string; name: string; list: StoredPolicyList; liveName: string };

/**
 * Carry the stored `toolConfig` map across a version bump.
 *
 * Everything survives: every agent key, every entry key this module does not
 * know about, and both override lists, in place. Only a retired spelling is
 * filtered out, and only from `alsoAllow` and `deny`.
 *
 * It works on the RAW object rather than on `parseToolConfigMap`'s output on
 * purpose. An entry this build cannot parse -- an unknown group, say -- is
 * ignored in memory, but it is still the operator's data and a newer build
 * may understand it; rewriting the file from the parsed map would delete it
 * from disk. Same rule as the wipe this replaces, only the other way round.
 */
function migrateStoredToolConfig(raw: unknown): { toolConfig: Record<string, unknown>; drops: RetiredNameDrop[] } {
  const drops: RetiredNameDrop[] = [];
  if (!raw || typeof raw !== "object") {
    return { toolConfig: {}, drops };
  }
  const retired = retiredToolNames();
  const out: Record<string, unknown> = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      out[agentId] = value;
      continue;
    }
    const entry: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const list of STORED_POLICY_LISTS) {
      const current = entry[list];
      if (!Array.isArray(current)) {
        continue;
      }
      const kept = current.filter((name) => {
        if (typeof name !== "string") {
          return true;
        }
        const liveName = retired.get(normaliseStaleToolName(name));
        if (!liveName) {
          return true;
        }
        drops.push({ agentId, name, list, liveName });
        return false;
      });
      if (kept.length !== current.length) {
        entry[list] = kept;
      }
    }
    out[agentId] = entry;
  }
  return { toolConfig: out, drops };
}

/**
 * Load the tool-config cache from plugin-state.json. Safe to call multiple
 * times -- subsequent calls reload from disk (useful after external edits).
 *
 * Runs the version migration when the stored `toolConfigVersion` is missing
 * or below TOOL_CONFIG_VERSION: every stored group, `alsoAllow` and `deny` is
 * kept, any retired tool spelling is dropped and logged by agent and name,
 * and the current version is stamped so the migration never runs again. A
 * store already at the current version is not touched, so a second load on a
 * migrated file writes nothing.
 *
 * The migration is one update of the file through its owner, synchronous
 * because this load is: the stored version is read again inside it, so a file
 * another writer migrated first is left alone. A file that cannot be written,
 * or cannot be parsed and so is not written over, costs the stamp only: this
 * process answers from the map as it migrates in memory, and the next load
 * tries the write again.
 */
export function loadToolConfigCache(): void {
  try {
    const loaded = updatePluginStateFileSync((state) => {
      const storedVersion = storedToolConfigVersion(state);
      if (storedVersion >= TOOL_CONFIG_VERSION) {
        return { map: parseToolConfigMap(state.toolConfig) };
      }
      const { toolConfig, drops } = migrateStoredToolConfig(state.toolConfig);
      state.toolConfig = toolConfig;
      state.toolConfigVersion = TOOL_CONFIG_VERSION;
      return { map: parseToolConfigMap(toolConfig), migrated: { storedVersion, drops } };
    });
    cacheState.cache = loaded.map;
    if (loaded.migrated) {
      console.log(
        `[agent-tool-config] migrated v${loaded.migrated.storedVersion} -> v${TOOL_CONFIG_VERSION}: ` +
          `kept ${Object.keys(loaded.map).length} per-agent override(s); ` +
          `dropped ${loaded.migrated.drops.length} retired tool name(s)`,
      );
      for (const drop of loaded.migrated.drops) {
        console.log(
          `[agent-tool-config] migrate: ${drop.agentId} -- removed "${drop.name}" from ${drop.list} ` +
            `(retired spelling of "${drop.liveName}"; it matched no tool, so nothing is taken away)`,
        );
      }
    }
  } catch (err) {
    console.warn(`[agent-tool-config] migration write failed: ${textFromUnknown(err)}`);
    const state = readPluginStateFileSync();
    cacheState.cache = parseToolConfigMap(
      storedToolConfigVersion(state) < TOOL_CONFIG_VERSION
        ? migrateStoredToolConfig(state.toolConfig).toolConfig
        : state.toolConfig,
    );
  }
}

function storedToolConfigVersion(state: Record<string, unknown>): number {
  return typeof state.toolConfigVersion === "number" ? state.toolConfigVersion : 0;
}

/**
 * Bring the cache in line with a document its caller has just written through
 * the file's owner: the one removal of an agent's stored record, which takes
 * the agent out of every section in a single update. No migration here: the
 * boot primes this cache through `loadToolConfigCache` before anything can
 * delete an agent, and a process that never loaded it (the CLI) reads nothing
 * from it afterwards.
 */
export function adoptToolConfigFrom(state: PluginState): void {
  cacheState.cache = parseToolConfigMap(state[TOOL_CONFIG_STATE_KEY]);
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
 * plugin-state.json, as one locked update of the file.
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
  const saved = await updatePluginStateFile((state) => {
    const map = parseToolConfigMap(state.toolConfig);
    const current = map[agentId];
    if (current && sameStoredConfig(current, entry)) {
      // Nothing to write; the disk map is still the truth, so the cache takes it.
      return { map, entry: current, written: false };
    }
    map[agentId] = entry;
    state.toolConfig = map;
    return { map, entry, written: true };
  });
  cacheState.cache = saved.map;
  if (saved.written) {
    log.info(`set ${agentId} (allow ${entry.alsoAllow.length}, deny ${entry.deny.length})`);
  }
  return saved.entry;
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
  const cleared = await updatePluginStateFile((state) => {
    const map = parseToolConfigMap(state.toolConfig);
    if (!(agentId in map)) {
      return null;
    }
    const removed = map[agentId];
    delete map[agentId];
    state.toolConfig = map;
    return { map, removed };
  });
  if (!cleared) {
    return;
  }
  cacheState.cache = cleared.map;
  log.info(`cleared ${agentId} (allow ${cleared.removed.alsoAllow.length}, deny ${cleared.removed.deny.length})`);
}

function dedupeSort(xs: string[]): string[] {
  return Array.from(new Set(xs.filter((t) => typeof t === "string" && t.length > 0))).toSorted();
}
