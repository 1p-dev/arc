/**
 * Tiered tool visibility -- the plugin's thin caller.
 *
 * The DECISION (which tools are force-loaded, hinted or discoverable, and the
 * allow-list order the prompt-prefix cache depends on) is owned by the gateway:
 * `easyclaw/src/agents/tools/policy/visibility.ts`, reached through the
 * `easy/plugin-sdk/tool-policy` seam. This file gathers the inputs the
 * plugin still holds (the effective prompt-config tools, the stored-policy
 * allowlist, the session's loaded tools, the tool registry, speak-back mode)
 * and defers.
 *
 * The session store accessors for `SessionEntry.loadedTools` are the gateway's
 * too since chunk 07 stage two (`agents/tools/policy/session-loaded-tools.ts`),
 * reached through `easy/plugin-sdk/easy-tool-visibility`; only the gathering
 * below is still here.
 */

import {
  resolveToolVisibilityFromInputs,
  type ResolvedToolVisibility,
  type ToolVisibilityTurnInputs,
} from "easy/plugin-sdk/tool-policy";
import { getEffectiveToolsConfig } from "easy/plugin-sdk/easy-prompt-config";
import type { PromptConfig } from "easy/plugin-sdk/easy-prompt-config";
import { listTools } from "easy/plugin-sdk/easy-tool-registry";
import { shouldUseSpeakBackMode, SPEAK_BACK_TOOL } from "easy/plugin-sdk/easy-voice";
import {
  getLoadedTools,
  readAgentToolAllowlistSync,
  readAgentToolPolicySync,
} from "easy/plugin-sdk/easy-tool-visibility";

// The visibility floor predicates and the resolved shape are the gateway's;
// re-exported so existing importers (the seam and floor tests included) keep
// their import path until chunk 07 stage two moves them too.
export {
  requiresToolLoader,
  requiresOperatorNotifyTool,
  requiresTeammateTool,
  type ResolvedToolVisibility,
} from "easy/plugin-sdk/tool-policy";

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Gather the plugin-held visibility inputs for the gateway's per-turn allow
 * decider (`resolveTurnAllowList`). The tools phase of the prompt-builder
 * hook hands this over as `toolVisibilityInputs`; the DECISION happens in
 * the gateway at the attempt site. Serialisable (arrays, never Sets).
 * The jail floor (`sandboxFloor`) is the hook's to add: it reads the
 * persisted sandbox allowlist through plugin config paths.
 */
export function gatherToolVisibilityTurnInputs(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
): ToolVisibilityTurnInputs {
  const allowlist = readAgentToolAllowlistSync(agentId);
  return {
    agentId,
    isSandbox,
    effective: getEffectiveToolsConfig(config, agentId, isSandbox),
    allowlist: allowlist === null ? null : [...allowlist],
    toolPolicy: readAgentToolPolicySync(agentId),
    loadedTools: getLoadedTools(agentId, sessionKey),
    registryToolNames: listTools().map((tool) => tool.name),
    modeForcedTools: shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_TOOL] : [],
  };
}

/**
 * Resolve which tools go into each tier for a given agent and config.
 *
 * Gathers the plugin-held inputs and defers the decision (ordering included)
 * to the gateway resolver -- see the module header.
 */
export function resolveToolVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
): ResolvedToolVisibility {
  return resolveToolVisibilityFromInputs({
    agentId,
    isSandbox,
    effective: getEffectiveToolsConfig(config, agentId, isSandbox),
    allowlist: readAgentToolAllowlistSync(agentId),
    toolPolicy: readAgentToolPolicySync(agentId),
    loadedTools: getLoadedTools(agentId, sessionKey),
    registryTools: listTools(),
    modeForcedTools: shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_TOOL] : [],
  });
}
