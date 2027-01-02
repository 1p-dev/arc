/**
 * Tiered tool visibility -- the per-turn gather.
 *
 * The DECISION (which tools are force-loaded, hinted or discoverable, and the
 * allow-list order the prompt-prefix cache depends on) is `visibility.ts` next
 * door. This module gathers the inputs a turn needs for it -- the effective
 * prompt-config tools, the stored-policy allowlist, the session's loaded
 * tools, the tool registry, speak-back mode -- and defers. The `tools` phase
 * of the `before_prompt_build` hook hands the gathered inputs over; the
 * `context` phase renders the hinted tier from the resolved result.
 *
 * Moved out of `plugin/src/tools-visibility.ts` by plugin-migration chunk 22
 * (chunk 07's "stage three"), body verbatim; the plugin's re-exports of the
 * floor predicates went with it, their importers reading `visibility.ts`.
 */

import type { PlayerOneConfig } from "../../../config/config.js";
import { shouldUseSpeakBackMode, SPEAK_BACK_TOOL } from "../../../voice/conversation-modes.js";
import { getEffectiveToolsConfig, type PromptConfig } from "../../prompt-config/config.js";
import { listTools } from "../registry/catalog.js";
import { readAgentToolAllowlistSync, readAgentToolPolicySync } from "./allowlist.js";
import { type AllowlistTurnContext, operatorLastGoodAllowlistOptions } from "./operator-last-good-turn.js";
import { getLoadedTools } from "./session-loaded-tools.js";
import { resolveSubagentToolDenial } from "./subagent-policy.js";
import type { ToolVisibilityTurnInputs } from "./turn-allow-list.js";
import { resolveToolVisibilityFromInputs, type ResolvedToolVisibility } from "./visibility.js";

function serializableSubagentToolPolicy(
  sessionKey: string,
  runtimeConfig?: PlayerOneConfig,
): { allow?: string[]; deny?: string[] } | undefined {
  const denial = resolveSubagentToolDenial(sessionKey, runtimeConfig);
  if (!denial) {
    return undefined;
  }
  const allow = denial.policy.allow?.length ? [...denial.policy.allow] : undefined;
  const deny = denial.policy.deny?.length ? [...denial.policy.deny] : undefined;
  if (!allow && !deny) {
    return undefined;
  }
  return { ...(allow ? { allow } : {}), ...(deny ? { deny } : {}) };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Gather the plugin-held visibility inputs for the runtime's per-turn allow
 * decider (`resolveTurnAllowList`). The tools phase of the prompt-builder
 * hook hands this over as `toolVisibilityInputs`; the DECISION happens in
 * the runtime at the attempt site. Serialisable (arrays, never Sets).
 * The jail floor (`sandboxFloor`) is the hook's to add: it reads the
 * persisted sandbox allowlist through plugin config paths.
 */
export function gatherToolVisibilityTurnInputs(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
  runtimeConfig?: PlayerOneConfig,
  allowlistTurn?: AllowlistTurnContext,
): ToolVisibilityTurnInputs {
  const allowlistOpts = operatorLastGoodAllowlistOptions(agentId, allowlistTurn);
  const allowlist = allowlistOpts
    ? readAgentToolAllowlistSync(agentId, allowlistOpts)
    : readAgentToolAllowlistSync(agentId);
  const subagentToolPolicy = serializableSubagentToolPolicy(sessionKey, runtimeConfig);
  return {
    agentId,
    isSandbox,
    effective: getEffectiveToolsConfig(config, agentId, isSandbox),
    allowlist: allowlist === null ? null : [...allowlist],
    toolPolicy: allowlistOpts ? readAgentToolPolicySync(agentId, allowlistOpts) : readAgentToolPolicySync(agentId),
    loadedTools: getLoadedTools(agentId, sessionKey),
    registryToolNames: listTools().map((tool) => tool.name),
    modeForcedTools: shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_TOOL] : [],
    ...(subagentToolPolicy ? { subagentToolPolicy } : {}),
  };
}

/**
 * Resolve which tools go into each tier for a given agent and config.
 *
 * Gathers the plugin-held inputs and defers the decision (ordering included)
 * to the runtime resolver -- see the module header.
 */
export function resolveToolVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
  runtimeConfig?: PlayerOneConfig,
  allowlistTurn?: AllowlistTurnContext,
): ResolvedToolVisibility {
  const allowlistOpts = operatorLastGoodAllowlistOptions(agentId, allowlistTurn);
  const subagentToolPolicy = serializableSubagentToolPolicy(sessionKey, runtimeConfig);
  return resolveToolVisibilityFromInputs({
    agentId,
    isSandbox,
    effective: getEffectiveToolsConfig(config, agentId, isSandbox),
    allowlist: allowlistOpts ? readAgentToolAllowlistSync(agentId, allowlistOpts) : readAgentToolAllowlistSync(agentId),
    toolPolicy: allowlistOpts ? readAgentToolPolicySync(agentId, allowlistOpts) : readAgentToolPolicySync(agentId),
    loadedTools: getLoadedTools(agentId, sessionKey),
    registryTools: listTools(),
    modeForcedTools: shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_TOOL] : [],
    ...(subagentToolPolicy ? { subagentToolPolicy } : {}),
  });
}
