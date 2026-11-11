/**
 * Which agents are certainly gone, for the one-time clears of what deleted
 * agents left behind: in plugin-state.json
 * (`2026-11-11-stranded-plugin-state-entries.ts`) and in exec-approvals.json
 * (`2026-11-11-stranded-exec-approvals.ts`). One rule, so the two never call
 * different agents gone.
 *
 * An id is certainly gone when it is not registered, is not the default agent,
 * is not a built-in or system agent, and has no `agents/<id>/agent.json` on
 * disk, in its own spelling or the one turns carry. The default agent and the
 * built-in and system agents are kept whether registered or not: core
 * provisioning, which runs after the migrations, registers one that is
 * missing. The file is looked for as each id is cleared, not before: a
 * registration that fails its schema is missing from the list for one boot
 * while its file is there, and one another process has just written (the
 * CLI's `agents add`) is in no list read before it.
 *
 * Nobody can be called gone while the registrations cannot be read, or read
 * as no agent at all, which no instance holding entries can truly be. The
 * answer is then why to wait, and the clear is a later boot's.
 */

import fs from "node:fs";
import { listRegisteredAgentIds } from "../agents/agent-profiles/guess.js";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { isRequiredSystemAgentId } from "../agents/policy/system-agents.js";
import { CORE_AGENTS } from "../agents/registry/agent-entry-canon.js";
import { agentFilePath } from "../config/agent-files.js";
import { loadConfig } from "../config/config.js";
import { normalizeAgentId } from "../routing/session-key.js";

export type KeptAgentsDeps = {
  /** Every registered agent's id, or null while the registrations cannot be read. */
  registeredAgentIds?: () => string[] | null;
  /** The agent the instance answers as when none is named; kept whether or not it is registered. */
  defaultAgentId?: () => string;
  /** Whether `agents/<id>/agent.json` is on disk. */
  hasAgentFile?: (agentId: string) => boolean;
};

export type KeptAgents = { registered: Set<string>; hasAgentFile: (agentId: string) => boolean };

/** Who is kept, or why that cannot be said on this boot. */
export function readKeptAgents(deps: KeptAgentsDeps = {}): KeptAgents | { wait: string } {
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

export function isCertainlyGoneAgent(agentId: string, kept: KeptAgents): boolean {
  const id = normalizeAgentId(agentId);
  return !kept.registered.has(id) && !isBuiltInAgentId(id) && !kept.hasAgentFile(agentId) && !kept.hasAgentFile(id);
}
