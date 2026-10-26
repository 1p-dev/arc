/**
 * Which local agent may take a share (Q9): a local agent of this instance,
 * not imported from another instance, not jailed, and with its own workspace
 * where the share's copies live. Anything else is `agent_not_eligible`, at
 * create and at ask alike.
 */

import { isImportedAgentId } from "../agents/policy/imported-agents.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import type { ShareRefusal } from "./types.js";

export type ShareAgentDeps = {
  isImported: (agentId: string) => boolean;
  isJailed: (agentId: string) => boolean;
  workspaceIdOf: (agentId: string) => string | null;
};

const DEFAULT_DEPS: ShareAgentDeps = {
  isImported: isImportedAgentId,
  isJailed: isAgentJailed,
  workspaceIdOf: getAgentWorkspaceIdSync,
};

export function resolveShareAgent(
  agentId: string | null | undefined,
  deps: ShareAgentDeps = DEFAULT_DEPS,
): { ok: true; agentId: string; workspaceId: string } | ShareRefusal {
  const refused: ShareRefusal = {
    ok: false,
    code: "agent_not_eligible",
    message: "That agent cannot hold a share: it must be a local, unjailed agent with its own workspace.",
  };
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!id || deps.isImported(id) || deps.isJailed(id)) {
    return refused;
  }
  const workspaceId = deps.workspaceIdOf(id);
  return workspaceId ? { ok: true, agentId: id, workspaceId } : refused;
}
