import { isDeepStrictEqual } from "node:util";
import { agentFilesMode, type AgentFilesMode } from "../config/agent-files.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { listAgentTargetedBindings } from "../config/bindings.js";

type AgentEntry = NonNullable<NonNullable<OpenClawConfig["agents"]>["list"]>[number];

function findAgentEntry(config: OpenClawConfig | undefined, agentId: string): AgentEntry | undefined {
  return config?.agents?.list?.find((entry) => entry.id === agentId);
}

/**
 * Return true when a general config write would change Engram's reserved
 * agent entry or route a top-level channel binding to it. Model Router rules
 * live outside agents.list and bindings, so they remain the sole configurable
 * Engram setting.
 *
 * In file-backed modes, omitting agents.list (or Engram from it) leaves the
 * authoritative per-agent file untouched because the mirror is upsert-only.
 * Supplying an Engram entry does write through, so it must match the live
 * canonical entry exactly. Legacy array-only mode treats omission as deletion.
 */
export function changesReservedEngramAgent(params: {
  currentSource: OpenClawConfig;
  next: OpenClawConfig;
  currentRuntime?: OpenClawConfig;
  mode?: AgentFilesMode;
}): boolean {
  if (
    listAgentTargetedBindings(params.next.bindings).some(
      (binding) => normalizeAgentId(binding.agentId) === ENGRAM_AGENT_ID,
    )
  ) {
    return true;
  }
  const mode = params.mode ?? agentFilesMode();
  const nextEntry = findAgentEntry(params.next, ENGRAM_AGENT_ID);
  if (mode !== "off" && nextEntry === undefined) return false;

  const currentEntry =
    findAgentEntry(params.currentSource, ENGRAM_AGENT_ID) ??
    findAgentEntry(params.currentRuntime, ENGRAM_AGENT_ID);
  return !isDeepStrictEqual(nextEntry, currentEntry);
}
