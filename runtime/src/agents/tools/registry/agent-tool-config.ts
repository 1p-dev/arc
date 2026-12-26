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
 * A save or a clear changes its own agent's entry in the stored map and
 * nothing else: every other entry and the version are written back as they
 * were read (`setAgentToolConfig` says what depends on that).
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
import { isKnownGroup, readToolGroup, type ToolGroup } from "../policy/agent-groups.js";
import { currentToolGroupName } from "../policy/former-group-names.js";
import {
  normaliseStaleToolName,
  RENAMED_TOOL_ALIASES,
  STORED_POLICY_LISTS,
  type StoredPolicyList,
} from "../policy/stale-tool-name.js";
import { carryDynamicToolReachAcrossFormerGroups } from "./former-group-dynamic-tools.js";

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
  /**
   * The names in `deny` that were denied for this agent by choice although its
   * type denies them too (`agent-profiles/type-lists.ts`). `deny` alone cannot
   * tell the two apart, and a change of type takes only the type's away.
   * Absent when there are none.
   */
  operatorDeny?: string[];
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
const cacheState = resolveGlobalSingleton<{
  cache: ToolConfigMap | null;
  /** The last load ran the version migration and could not store it: the cache holds what no file does. */
  migrationNotStored?: boolean;
}>(Symbol.for("player-one.tool-registry.agent-tool-config"), () => ({ cache: null }));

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
    // A former group name is read as its group, so the entry keeps its lists:
    // dropped as unknown, an operator's deny list would be lost in silence.
    const group = readToolGroup(v.group);
    if (!group) {
      continue;
    }
    const operatorDeny = Array.isArray(v.operatorDeny) ? v.operatorDeny.filter((t) => typeof t === "string") : [];
    out[agentId] = {
      group,
      alsoAllow: Array.isArray(v.alsoAllow) ? v.alsoAllow.filter((t) => typeof t === "string") : [],
      deny: Array.isArray(v.deny) ? v.deny.filter((t) => typeof t === "string") : [],
      ...(operatorDeny.length > 0 && { operatorDeny }),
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
 * A bump does NOT cost the operator their overrides. Wiping the
 * `toolConfig` map would lose every stored `alsoAllow` and `deny`. A deny lives
 * only in this file, so it would vanish outright, while an `alsoAllow` of a tool
 * the group template already grants would come back with the template and look
 * preserved (#729). The operator's ruling: a version bump
 * keeps every stored group, `alsoAllow` and `deny`.
 *
 * What the bump is actually for is the layer UNDERNEATH: `resolveAgentTools`
 * rebuilds `agents.list[].tools` from the current group template plus the
 * stored override on every provisioning sweep, so a tool added to a template
 * reaches an existing agent without touching the override at all.
 *
 * The one name the migration rewrites in a stored list is a spelling a
 * finished rename retired (`RENAMED_TOOL_ALIASES`, the #658 vocabulary): it is
 * written as the tool's current name, so the entry keeps its meaning and the
 * unknown-entry warning every agent construction emitted for it stops. Until
 * 2026-11-17 the migration dropped the entry instead, which widened a deny: a
 * stored `deny: ["judge"]` denied `decide` until the next bump took it out,
 * and the group template granted `decide` again. Each rewrite is logged by
 * agent and name.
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
 * v18 → v19 (2026-11-11): the `coder` group is gone (agent profiles, phase 4).
 *   It was `worker` under a second name, so a stored `group: "coder"` becomes
 *   `worker` and both of its lists stay as they are. The read maps the name as
 *   well (`readToolGroup`), because an entry stored before this release is
 *   still read where this step has not rewritten it: by the load when the step
 *   could not be stored, and by a save or a clear after that. Dynamic tools are
 *   aimed at groups by name, so the same step keeps each one where it was
 *   (`former-group-dynamic-tools.ts`): a tool aimed at `coder` is aimed at the
 *   agents that were `coder` by id, and each of those agents gets the tools
 *   aimed at `worker` that it did not have added to its stored `deny`. That is
 *   the one thing this step adds to a stored list, and it takes no tool away.
 * v19 → v20 (2026-11-11): `teammate_send` added to the main, coordinator and
 *   worker groups, as every agent's messaging tool by default (Frank: "we can
 *   prefer teammate send for most cases"). The re-resolve lets an existing
 *   agent load it; which of the two a session takes is its own
 *   (team-chat/reply-tool.ts). No stored list changes: a coding agent's
 *   override already names it.
 * v20 → v21 (2026-11-11): `lock` added to `TOOLS_ANY_ACTIVE`
 *   (private-repo/1p/plans/arc/sections/06-approvals-secrets-and-locks.md). Loadable only,
 *   through the `arc` toolset; the re-resolve lets an existing agent load it.
 * v21 → v22 (2026-11-12): `machines` added to `TOOLS_ANY_ACTIVE`
 *   (private-repo/1p/plans/machines/PLAN.md). Loadable only, through the `machines` toolset;
 *   the re-resolve lets an existing agent load it.
 * v22 → v23 (2026-11-13): `compaction` added to `TOOLS_ANY_ACTIVE`
 *   (private-repo/1p/plans/session-compaction-strategies/sections/07-agents.md). Loadable only,
 *   by name or search; the re-resolve lets an existing agent load it.
 * v23 → v24 (2026-11-14): `tool_result_unmask` added to `TOOLS_ANY_ACTIVE`, the back-off from
 *   the tool-result mask (runtime/src/agents/tool-result-mask/). Loadable only, by the tools_load
 *   call a masked result names; the re-resolve lets an existing agent load it.
 * v24 → v25 (2026-11-15): `embeddings` added to `TOOLS_ANY_ACTIVE`
 *   (private-repo/1p/plans/semantic-chat-search/sections/01-the-embeddings-tool.md). Loadable only,
 *   by name or search; the re-resolve lets an existing agent load it.
 * v25 → v26 (2026-11-22): `instructions` added to `TOOLS_ANY_ACTIVE`: the shared instruction files,
 *   changed only on the operator's yes on a card (Frank, 22 Nov 2026), now that the file tools refuse
 *   them. Loadable only, by name or search; the re-resolve lets an existing agent load it.
 * v26 → v27 (2026-12-10): `sandbox_nudge` added to `TOOLS_ANY_ACTIVE` (T-1210): prompts a sandboxed
 *   agent to take one delivered turn in an existing peer chat from any owner-flagged turn. Loadable
 *   only, by name or search; the re-resolve lets existing active agents load it.
 * v27 → v28 (2026-12-10): `division_rename` added to `TOOLS_ANY_ACTIVE` (T-1210): sets or clears
 *   a division's stored display name on the arc map without changing its id. Loadable only, by
 *   name, search or the `arc` toolset; the re-resolve lets existing active agents load it.
 */
/**
 * Exported so a test pins the CONTRACT (the migration stamps the current
 * version and keeps every stored override) rather than the digit. Five suites
 * carried the number as a literal, and the bump to 14 broke eighteen
 * assertions that were only ever restating the constant.
 */
export const TOOL_CONFIG_VERSION = 28;

/**
 * A name a migration writes as another in a stored override, mapped to the
 * name the tool answers to now.
 *
 * One owner for the fact "this policy entry is the former spelling of a tool
 * that still exists": `policy/stale-tool-name.ts`, which is also what the
 * #658 preview and the `agent.tools.staleName.*` RPCs read. A name earns a
 * place there only when the rename is finished -- the old spelling registers
 * nothing, no shipped template emits it (`agent-tool-groups-retired-names.test.ts`
 * enforces that), and the new name registers the same capability -- which is
 * what makes an unattended rewrite safe.
 */
function retiredToolNames(): Map<string, string> {
  const retired = new Map<string, string>();
  for (const [formerName, liveName] of Object.entries(RENAMED_TOOL_ALIASES)) {
    retired.set(normaliseStaleToolName(formerName), liveName);
  }
  return retired;
}

/** One retired name a migration wrote as the tool's current name in one agent's stored override. */
type RetiredNameCarry = { agentId: string; name: string; list: StoredPolicyList; liveName: string };

/** One stored group name a migration wrote as the name its group has now. */
type FormerGroupRename = { agentId: string; formerGroup: string; group: string };

/** One dynamic tool a migration added to one agent's stored `deny`. */
type CarriedDeny = { agentId: string; name: string; group: string };

/** What `migrateStoredToolConfig` did to the stored map, for the log. */
type StoredToolConfigChanges = {
  retiredNames: RetiredNameCarry[];
  renames: FormerGroupRename[];
  carried: CarriedDeny[];
};

/**
 * Carry the stored `toolConfig` map across a version bump.
 *
 * Everything survives: every agent key, every entry key this module does not
 * know about, and both override lists, in place. Only a retired spelling is
 * rewritten, as the tool's current name, and only in `alsoAllow` and `deny`: a
 * deny of the old name still denies the tool, and an allow still grants it.
 * A former group name is written as the name its group has now
 * (`former-group-names.ts`), which resolves to the same tools. `denies` are
 * the dynamic tools the agent's new group would hand it and its former one did
 * not (`former-group-dynamic-tools.ts`); they join its `deny`.
 *
 * It works on the RAW object rather than on `parseToolConfigMap`'s output on
 * purpose. An entry this build cannot parse -- an unknown group, say -- is
 * ignored in memory, but it is still the operator's data and a newer build
 * may understand it; rewriting the file from the parsed map would delete it
 * from disk. Same rule as the wipe this replaces, only the other way round.
 */
function migrateStoredToolConfig(
  raw: unknown,
  denies: ReadonlyMap<string, readonly string[]>,
): { toolConfig: Record<string, unknown> } & StoredToolConfigChanges {
  const retiredNames: RetiredNameCarry[] = [];
  const renames: FormerGroupRename[] = [];
  const carried: CarriedDeny[] = [];
  if (!raw || typeof raw !== "object") {
    return { toolConfig: {}, retiredNames, renames, carried };
  }
  const retired = retiredToolNames();
  const out: Record<string, unknown> = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      out[agentId] = value;
      continue;
    }
    const entry: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    if (typeof entry.group === "string") {
      const group = currentToolGroupName(entry.group);
      if (group !== entry.group) {
        renames.push({ agentId, formerGroup: entry.group, group });
        entry.group = group;
      }
    }
    const denied = denies.get(agentId) ?? [];
    if (denied.length > 0) {
      const deny = [...(Array.isArray(entry.deny) ? entry.deny : []), ...denied];
      // Sorted like a save from the Tools tab leaves it, so the next save that
      // changes nothing still writes nothing.
      entry.deny = deny.every((name) => typeof name === "string") ? deny.toSorted() : deny;
      for (const name of denied) {
        carried.push({ agentId, name, group: textFromUnknown(entry.group) });
      }
    }
    for (const list of STORED_POLICY_LISTS) {
      const current = entry[list];
      if (!Array.isArray(current)) {
        continue;
      }
      let rewrote = false;
      const next = current.map((name) => {
        const liveName = typeof name === "string" ? retired.get(normaliseStaleToolName(name)) : undefined;
        if (!liveName) {
          return name;
        }
        retiredNames.push({ agentId, name, list, liveName });
        rewrote = true;
        return liveName;
      });
      if (rewrote) {
        // One entry per name, sorted like a save from the Tools tab leaves it.
        const unique = [...new Set(next)];
        entry[list] = unique.every((name) => typeof name === "string") ? unique.toSorted() : unique;
      }
    }
    // It repeats names of `deny`, so it follows the rewrite above, which has logged them.
    if (Array.isArray(entry.operatorDeny)) {
      let rewrote = false;
      const next = entry.operatorDeny.map((name) => {
        const liveName = typeof name === "string" ? retired.get(normaliseStaleToolName(name)) : undefined;
        if (!liveName) {
          return name;
        }
        rewrote = true;
        return liveName;
      });
      if (rewrote) {
        const unique = [...new Set(next)];
        entry.operatorDeny = unique.every((name) => typeof name === "string") ? unique.toSorted() : unique;
      }
    }
    out[agentId] = entry;
  }
  return { toolConfig: out, retiredNames, renames, carried };
}

/** A version migration as one update of the file worked it out. */
type ToolConfigMigration = StoredToolConfigChanges & {
  storedVersion: number;
  /** The migrated map as this build reads it. */
  map: ToolConfigMap;
  /** False when a dynamic tool could not be re-aimed: the file is then left as it was. */
  complete: boolean;
};

/**
 * Migrate the document it is handed, from what that document says and nothing
 * read earlier: the one change `loadToolConfigCache` makes to the file.
 *
 * The dynamic tools are carried first, from the stored map as it is BEFORE its
 * group names are rewritten: that map is the only record of who was in a group
 * that has gone. When they could not all be carried the document is left
 * untouched, former names and old version included, so the owner writes
 * nothing and the next boot does the whole step again.
 */
function migrateToolConfigIn(state: PluginState, storedVersion: number): ToolConfigMigration {
  const reach = carryDynamicToolReachAcrossFormerGroups(state[TOOL_CONFIG_STATE_KEY]);
  const { toolConfig, ...changes } = migrateStoredToolConfig(state[TOOL_CONFIG_STATE_KEY], reach.denies);
  if (reach.complete) {
    state[TOOL_CONFIG_STATE_KEY] = toolConfig;
    state.toolConfigVersion = TOOL_CONFIG_VERSION;
  }
  return { ...changes, storedVersion, map: parseToolConfigMap(toolConfig), complete: reach.complete };
}

function logStoredMigration(migration: ToolConfigMigration): void {
  console.log(
    `[agent-tool-config] migrated v${migration.storedVersion} -> v${TOOL_CONFIG_VERSION}: ` +
      `kept ${Object.keys(migration.map).length} per-agent override(s); ` +
      `rewrote ${migration.retiredNames.length} retired tool name(s) as the current name`,
  );
  for (const carry of migration.retiredNames) {
    log.info(
      `migrate: ${carry.agentId} -- "${carry.name}" in ${carry.list} is "${carry.liveName}" now ` +
        `(a retired spelling of the same tool; the entry keeps its meaning)`,
    );
  }
  for (const rename of migration.renames) {
    log.info(`migrate: ${rename.agentId} -- group "${rename.formerGroup}" is "${rename.group}" now (the same tools)`);
  }
  for (const deny of migration.carried) {
    log.info(
      `migrate: ${deny.agentId} -- "${deny.name}" added to deny (a dynamic tool aimed at "${deny.group}", ` +
        `which this agent did not have; nothing is taken away)`,
    );
  }
}

/**
 * Load the tool-config cache from plugin-state.json. Safe to call multiple
 * times -- subsequent calls reload from disk (useful after external edits).
 *
 * Runs the version migration when the stored `toolConfigVersion` is missing
 * or below TOOL_CONFIG_VERSION: every stored group, `alsoAllow` and `deny` is
 * kept, any retired tool spelling is written as the tool's current name and
 * logged by agent and name,
 * and the current version is stamped so the migration never runs again. A
 * store already at the current version is not touched, so a second load on a
 * migrated file writes nothing.
 *
 * The migration is one update of the file through its owner, synchronous
 * because this load is. Everything it changes it works out inside that update,
 * from the document the owner hands it: the stored version, the retired
 * spellings, the former group names and the dynamic tools re-aimed for them
 * (`former-group-dynamic-tools.ts`). So a file another writer migrated first
 * is left alone, and what another section stored a moment before is in the
 * document that is written back.
 *
 * Three cases stamp nothing, and the next load runs the whole migration again:
 *
 * - Dynamic tools aimed at a former group could not all be re-aimed. The
 *   update leaves the document as it was, so nothing is written; this process
 *   works from the migrated map, deny entries included.
 * - The file could not be written. The definitions are already re-aimed, which
 *   a second pass leaves alone; this process works from the same migrated map.
 * - The file is there and cannot be parsed. Its owner refuses the update
 *   before the migration runs, so the file is not written over, no dynamic
 *   tool definition is read or rewritten, and this process has no stored
 *   override until the file is repaired or removed: every agent resolves from
 *   its role's group, and a tool aimed at a former group reaches nobody.
 *
 * Until that load, a save or a clear changes its own agent's entry and leaves
 * the rest of the stored map and its version for the migration to read
 * (`setAgentToolConfig`), and this process keeps the migrated map
 * (`toolConfigAfterWrite`).
 */
export function loadToolConfigCache(): void {
  // Set inside the update, read after it: the write can fail once the
  // migration has run, and its map still holds for this process.
  const ran: { migration?: ToolConfigMigration } = {};
  try {
    cacheState.cache = updatePluginStateFileSync((state) => {
      const storedVersion = storedToolConfigVersion(state);
      if (storedVersion >= TOOL_CONFIG_VERSION) {
        return parseToolConfigMap(state[TOOL_CONFIG_STATE_KEY]);
      }
      ran.migration = migrateToolConfigIn(state, storedVersion);
      return ran.migration.map;
    });
  } catch (err) {
    console.warn(`[agent-tool-config] migration write failed: ${textFromUnknown(err)}`);
    cacheState.cache = ran.migration?.map ?? parseToolConfigMap(readPluginStateFileSync()[TOOL_CONFIG_STATE_KEY]);
    cacheState.migrationNotStored = ran.migration !== undefined;
    return;
  }
  cacheState.migrationNotStored = ran.migration !== undefined && !ran.migration.complete;
  if (ran.migration?.complete) {
    logStoredMigration(ran.migration);
  } else if (ran.migration) {
    log.warn(
      `migration v${ran.migration.storedVersion} -> v${TOOL_CONFIG_VERSION} not stored; the next boot runs it again`,
    );
  }
}

function storedToolConfigVersion(state: Record<string, unknown>): number {
  return typeof state.toolConfigVersion === "number" ? state.toolConfigVersion : 0;
}

/** The stored map as the file holds it: every entry, the ones this build cannot parse included. */
function storedToolConfig(state: PluginState): Record<string, unknown> {
  const stored = state[TOOL_CONFIG_STATE_KEY];
  // Checked on this line: a non-null, non-array object is a map of entries.
  return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
}

/**
 * The group name a save stores: the one it was given, with one exception.
 *
 * While the version migration is not stored, an entry under a former group
 * name is the only record that its agent was in that group, and the next
 * boot's migration reads it to aim the group's dynamic tools at the agent by id
 * (`former-group-dynamic-tools.ts`). A save that keeps the agent in the group
 * the former name became keeps that name on the entry, with the lists it was
 * given. A save that moves the agent to another group stores that group: the
 * agent has left the former one, as it would have before the name went.
 */
function groupNameToStore(state: PluginState, storedEntry: unknown, group: ToolGroup): string {
  if (storedToolConfigVersion(state) >= TOOL_CONFIG_VERSION) {
    return group;
  }
  const storedName =
    storedEntry && typeof storedEntry === "object" ? (storedEntry as Record<string, unknown>).group : undefined;
  return typeof storedName === "string" && currentToolGroupName(storedName) === group ? storedName : group;
}

/**
 * The map this process works from once `state` is written: the document as
 * this build reads it.
 *
 * One exception, while the version migration this process ran is not stored
 * (the cases are on `loadToolConfigCache`). The cache then holds the migrated
 * map, and the deny entries the migration carried for a former group's agents
 * are in no file. Taking the document would drop them, and hand each of those
 * agents every dynamic tool aimed at the group it is in now until the restart.
 * So every agent the document still has keeps the entry the cache holds for
 * it, except `changed`, the agent whose entry was just saved.
 */
function toolConfigAfterWrite(state: PluginState, changed?: string): ToolConfigMap {
  const map = parseToolConfigMap(state[TOOL_CONFIG_STATE_KEY]);
  const held = cacheState.cache;
  if (!held || !cacheState.migrationNotStored || storedToolConfigVersion(state) >= TOOL_CONFIG_VERSION) {
    return map;
  }
  for (const agentId of Object.keys(map)) {
    const kept = agentId === changed ? undefined : held[agentId];
    if (kept) {
      map[agentId] = kept;
    }
  }
  return map;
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
  cacheState.cache = toolConfigAfterWrite(state);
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
 *
 * Only this agent's entry changes in the stored map. Every other entry and the
 * version are written back as they were read, and never from the parsed map.
 * The version migration can fail to be stored (`loadToolConfigCache`), and the
 * file is then still as the release before left it: its entries under a former
 * group name are the only record of who was in that group. Written from the
 * parsed map they would say the current name, the next boot's migration would
 * find no member, and each of those agents would lose the dynamic tools aimed
 * at its former group and gain the ones aimed at its new one, for good. Left
 * as read, that boot runs the whole step from the record as it stood. It also
 * keeps an entry this build cannot parse, which is still the operator's data.
 *
 * The migration is not run here in place of that. It is the boot's, ahead of
 * the registrar's scan of the definitions it rewrites, and a save that waited
 * on it would be refused for as long as a definition could not be written,
 * which is no fault of the save.
 *
 * `operatorDeny` left out keeps the stored one, less the names no longer in
 * `deny`, so a caller that knows nothing of it cannot lose a denial; an empty
 * list clears it.
 */
export async function setAgentToolConfig(
  agentId: string,
  next: { group: ToolGroup; alsoAllow?: string[]; deny?: string[]; operatorDeny?: string[] },
): Promise<AgentToolConfig> {
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent");
  }
  if (!isKnownGroup(next.group)) {
    throw new Error(`unknown tool group: ${textFromUnknown(next.group)}`);
  }
  const deny = dedupeSort(next.deny ?? []);
  const saved = await updatePluginStateFile((state) => {
    const stored = storedToolConfig(state);
    const current = parseToolConfigMap({ [agentId]: stored[agentId] })[agentId];
    const operatorDeny = dedupeSort(next.operatorDeny ?? current?.operatorDeny ?? []).filter((name) =>
      deny.includes(name),
    );
    const entry: AgentToolConfig = {
      group: next.group,
      alsoAllow: dedupeSort(next.alsoAllow ?? []),
      deny,
      ...(operatorDeny.length > 0 && { operatorDeny }),
      updatedAt: Date.now(),
    };
    if (current && sameStoredConfig(current, entry)) {
      // Nothing to write; the cache takes the entry the file holds.
      return { map: toolConfigAfterWrite(state, agentId), entry: current, written: false };
    }
    const group = groupNameToStore(state, stored[agentId], entry.group);
    state[TOOL_CONFIG_STATE_KEY] = { ...stored, [agentId]: { ...entry, group } };
    return { map: toolConfigAfterWrite(state, agentId), entry, written: true };
  });
  cacheState.cache = saved.map;
  if (saved.written) {
    log.info(`set ${agentId} (allow ${saved.entry.alsoAllow.length}, deny ${saved.entry.deny.length})`);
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
    JSON.stringify(a.deny) === JSON.stringify(b.deny) &&
    JSON.stringify(a.operatorDeny ?? []) === JSON.stringify(b.operatorDeny ?? [])
  );
}

/**
 * Remove an agent's tool config (falls back to role default on next resolve).
 * Like a save, it takes this agent's entry out of the stored map and leaves
 * every other entry and the version as they were read.
 */
export async function deleteAgentToolConfig(agentId: string): Promise<void> {
  const cleared = await updatePluginStateFile((state) => {
    const stored = { ...storedToolConfig(state) };
    const removed = parseToolConfigMap({ [agentId]: stored[agentId] })[agentId];
    if (!removed) {
      return null;
    }
    delete stored[agentId];
    state[TOOL_CONFIG_STATE_KEY] = stored;
    return { map: toolConfigAfterWrite(state), removed };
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
