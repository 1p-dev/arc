import type { AnyAgentTool } from "../agents/tools/common.js";
import { getPluginToolMeta } from "../plugins/tool-provenance.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { TRUSTED_ENGRAM_PLUGIN_ID } from "./trusted-plugin.js";

/**
 * Gateway-owned security ceiling for the reserved Engram agent. This is
 * intentionally independent of plugin prompt and tool-policy hooks: a hook
 * failure must never widen the runtime surface.
 */
export const ENGRAM_NATIVE_TOOL_NAMES = [
  "context_search",
  "workspace_list_files",
  "workspace_search",
  "workspace_read_file",
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_move_file",
  "workspace_delete_file",
  "memory_system_sleep_checkpoint",
  "memory_system_sleep_complete",
] as const;

export const ENGRAM_COMPLETION_TOOL_NAME = "memory_system_sleep_complete";
export const ENGRAM_BASE_PROMPT_UNAVAILABLE_ERROR = "engram_base_prompt_unavailable";
export const ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR = "engram_embedded_runtime_required";
export const ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT =
  "Engram cannot start because its canonical base prompt was not supplied. Do not read or modify files. Call memory_system_sleep_complete now with the top-level error field set exactly to engram_base_prompt_unavailable.";

export function isEngramAgentId(agentId: string | undefined): boolean {
  return agentId === ENGRAM_AGENT_ID;
}

export function assertEngramEmbeddedRuntime(params: {
  agentId: string | undefined;
  runtime: "embedded" | "cli" | "acp";
}): void {
  if (!isEngramAgentId(params.agentId) || params.runtime === "embedded") return;
  throw new Error(`${ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR}:${params.runtime}`);
}

export function clampEngramTools<T extends { name: string }>(params: {
  agentId: string | undefined;
  tools: readonly T[];
  canonicalPromptAvailable: boolean;
}): T[] {
  if (!isEngramAgentId(params.agentId)) return [...params.tools];
  const allowedNames = params.canonicalPromptAvailable
    ? ENGRAM_NATIVE_TOOL_NAMES
    : [ENGRAM_COMPLETION_TOOL_NAME];
  const available = new Map(
    params.tools.flatMap((tool) =>
      getPluginToolMeta(tool as unknown as AnyAgentTool)?.pluginId === TRUSTED_ENGRAM_PLUGIN_ID
        ? [[tool.name, tool] as const]
        : [],
    ),
  );
  return allowedNames.flatMap((name) => {
    const tool = available.get(name);
    return tool ? [tool] : [];
  });
}

export function shouldAppendMidTurnPrompt(agentId: string | undefined): boolean {
  return !isEngramAgentId(agentId);
}
