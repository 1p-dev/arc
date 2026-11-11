/**
 * Clear, once, the entries in plugin-state.json that deleted agents left
 * behind.
 *
 * WHY. Until the one removal of an agent's stored record
 * (`agents/agent-record/remove.ts`, 2026-11-11) a delete took the agent's tool
 * override out of plugin-state.json and nothing else. The teardown looked for
 * the preload list in a file that had moved, and the owner, the title and the
 * usage count had no remover at all. An instance that has deleted agents holds
 * their entries still (50 on the dev host), and each is what the next agent of
 * that id would be given. Deletes from here on leave none; this takes out the
 * ones already there.
 *
 * WHAT IT REMOVES. The `ownerAgent`, `agentTitle`, `preloadSkills` and
 * `agentUsage` entries of an id that is CERTAINLY gone: not registered, and
 * with no `agents/<id>/agent.json` on disk. Both, because a registration that
 * fails its schema drops the agent from the list for one boot while its file
 * is still there, and that agent is not gone.
 *
 * WHAT IT DOES NOT. `toolConfig` entries, whoever they name. An agent missing
 * from the list for one boot would come back with its group's whole template,
 * its operator's deny list gone. A stored override is removed by a real delete
 * and by nothing that infers one. Nor the entries of the default agent, the
 * built-in agents and the system agents, registered or not: core provisioning,
 * which runs after this, registers one that is missing.
 *
 * WHEN IT WAITS. While plugin-state.json cannot be parsed, and, when the file
 * holds entries, while the registrations cannot be read (the rule the boot's
 * fill of agent_profiles has) or read as no agent at all, which no instance
 * holding entries can truly be. Each is a `deferral`: nothing is written, no
 * marker, and the next boot asks again. A file with no entry in the four
 * sections needs no registrations to be called done.
 *
 * ONE synchronous update of the file through its owner, inside the runner's
 * transaction, so the marker stands only when the write landed. It is safe to
 * run again: a second pass finds nothing and writes nothing. The owner takes no
 * file lock for a synchronous update, so a CLI write in the same instant could
 * put the entries back under a marker that then stands; that is a few entries
 * a later delete of the id still removes.
 */

import fs from "node:fs";
import { listRegisteredAgentIds } from "../agents/agent-profiles/guess.js";
import { PluginStateUnreadableError, updatePluginStateFileSync } from "../agents/agent-record/plugin-state-file.js";
import {
  adoptPluginStateSections,
  agentIdsInPluginState,
  DESCRIPTIVE_SECTIONS,
  forgetAgentsInPluginState,
} from "../agents/agent-record/plugin-state-sections.js";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { isRequiredSystemAgentId } from "../agents/policy/system-agents.js";
import { CORE_AGENTS } from "../agents/registry/agent-entry-canon.js";
import { agentFilePath } from "../config/agent-files.js";
import { loadConfig } from "../config/config.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { PlayerOneMigration } from "./types.js";

export const STRANDED_PLUGIN_STATE_ENTRIES_ID = "2026-11-11-stranded-plugin-state-entries";

/** The stable name of the line that says how many entries went. */
export const STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT = "plugin_state_stranded_entries_cleared";

export type StrandedPluginStateEntriesDeps = {
  /** Every registered agent's id, or null while the registrations cannot be read. */
  registeredAgentIds?: () => string[] | null;
  /** The agent the instance answers as when none is named; kept whether or not it is registered. */
  defaultAgentId?: () => string;
  /** Whether `agents/<id>/agent.json` is on disk. */
  hasAgentFile?: (agentId: string) => boolean;
};

type Kept = { registered: Set<string>; hasAgentFile: (agentId: string) => boolean };

/** Who is kept, or why that cannot be said on this boot. */
function whoIsKept(deps: StrandedPluginStateEntriesDeps): Kept | { wait: string } {
  const ids = (deps.registeredAgentIds ?? listRegisteredAgentIds)();
  if (ids === null) {
    return { wait: "the agent registrations could not be read" };
  }
  if (ids.length === 0) {
    return { wait: "the registrations read as no agent at all" };
  }
  const defaultAgentId = (deps.defaultAgentId ?? (() => resolveDefaultAgentId(loadConfig())))();
  return {
    registered: new Set([...ids, defaultAgentId].map((id) => normalizeAgentId(id))),
    hasAgentFile: deps.hasAgentFile ?? ((agentId) => fs.existsSync(agentFilePath(agentId))),
  };
}

function isBuiltInAgentId(agentId: string): boolean {
  return isRequiredSystemAgentId(agentId) || CORE_AGENTS.some((agent) => agent.id === agentId);
}

function isCertainlyGone(agentId: string, kept: Kept): boolean {
  const id = normalizeAgentId(agentId);
  return !kept.registered.has(id) && !isBuiltInAgentId(id) && !kept.hasAgentFile(agentId) && !kept.hasAgentFile(id);
}

function unreadableFileWait(error: unknown): { wait: string } {
  if (error instanceof PluginStateUnreadableError) {
    return { wait: "the plugin state file cannot be parsed" };
  }
  throw error;
}

/**
 * The ids the four sections name whose agent is certainly gone. The file is
 * read under the writers' rule (an update that changes nothing): one that
 * cannot be parsed is not an empty one.
 */
function strandedAgentIds(deps: StrandedPluginStateEntriesDeps): { stranded: string[] } | { wait: string } {
  let named: string[];
  try {
    named = updatePluginStateFileSync((state) => agentIdsInPluginState(state, DESCRIPTIVE_SECTIONS));
  } catch (error) {
    return unreadableFileWait(error);
  }
  if (named.length === 0) {
    return { stranded: [] };
  }
  const kept = whoIsKept(deps);
  return "wait" in kept ? kept : { stranded: named.filter((agentId) => isCertainlyGone(agentId, kept)) };
}

export function createStrandedPluginStateEntriesMigration(
  deps: StrandedPluginStateEntriesDeps = {},
): PlayerOneMigration {
  return {
    id: STRANDED_PLUGIN_STATE_ENTRIES_ID,
    introducedIn: "4.0.25",
    kind: "boot-once",
    run: ({ log }) => {
      const kept = whoIsKept(deps);
      if ("wait" in kept) {
        // `deferral` answered before this; a registry that went unreadable in
        // between is the next boot's to try, with no marker written.
        throw new Error(`not run: ${kept.wait}`);
      }
      const cleared = updatePluginStateFileSync((state) => {
        const gone = new Set(
          agentIdsInPluginState(state, DESCRIPTIVE_SECTIONS).filter((agentId) => isCertainlyGone(agentId, kept)),
        );
        return {
          agents: gone.size,
          removed: forgetAgentsInPluginState(state, DESCRIPTIVE_SECTIONS, (agentId) => gone.has(agentId)),
          state,
        };
      });
      adoptPluginStateSections(cleared.state, DESCRIPTIVE_SECTIONS);
      const entries = Object.values(cleared.removed).reduce((sum, count) => sum + count, 0);
      const bySection = DESCRIPTIVE_SECTIONS.map(({ key }) => `${key}=${cleared.removed[key] ?? 0}`).join(" ");
      log.info(
        `evt=${STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT} entries=${entries} agents=${cleared.agents} ${bySection}: ` +
          "entries of deleted agents left the plugin state file; stored tool overrides were not touched",
      );
    },
    verify: () => {
      const found = strandedAgentIds(deps);
      return "stranded" in found && found.stranded.length === 0;
    },
    deferral: () => {
      const found = strandedAgentIds(deps);
      return "wait" in found ? found.wait : undefined;
    },
  };
}

export const migration: PlayerOneMigration = createStrandedPluginStateEntriesMigration();
