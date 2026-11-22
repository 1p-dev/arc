import { z } from "zod";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { getDefaultConfig, getEffectiveToolsConfig, readPromptConfig } from "../../agents/prompt-config/config.js";
import { getLoadedTools, loadTools } from "../../agents/tools/policy/session-loaded-tools.js";
import { loadConfig } from "../../config/config.js";
import type { McpSessionToolDefinition } from "../tool-definition.js";

/**
 * Which of its agent's own Arc tools a harness session's MCP lists in `tools/list`: the same rule as an Arc agent's
 * tools array, read from the same places. Its agent's force-loaded tools (the harness profile's kernel,
 * `HARNESS_TOOL_KERNEL`, or the agent's own list when one is stored, `getEffectiveToolsConfig`) and the tools the
 * session has loaded (`SessionEntry.loadedTools`, `session-loaded-tools.ts`, which an Arc agent's `tools_load` writes
 * too). Every other tool its policy allows is still served: called by name, found with `tools_search`, loaded with
 * `tools_load` or called through `tools_call` (`session-tool-loading.ts`). Nothing here widens what is served; the
 * door decides that (`session-agent-tools.ts`), and this only picks which of those are listed.
 */

export type SessionListedToolsDeps = {
  /** The agent's force-loaded tools, as its tools array would carry them. */
  forceLoaded: (agentId: string) => Promise<readonly string[]>;
  /** The tools this session has loaded. */
  loaded: (agentId: string, sessionKey: string) => readonly string[];
  /** Adds tools to the session's loaded set; the names it added and those it already held. */
  load: (
    agentId: string,
    sessionKey: string,
    names: readonly string[],
  ) => Promise<{ added: string[]; alreadyPresent: string[] }>;
};

async function agentForceLoadedTools(agentId: string): Promise<readonly string[]> {
  const stored = await readPromptConfig(resolveAgentWorkspaceDir(loadConfig(), agentId)).catch(() => null);
  return getEffectiveToolsConfig(stored ?? getDefaultConfig("harness"), agentId).forceLoaded;
}

export const DEFAULT_SESSION_LISTED_TOOLS_DEPS: SessionListedToolsDeps = {
  forceLoaded: agentForceLoadedTools,
  loaded: getLoadedTools,
  load: loadTools,
};

/** The names of the agent tools this session lists: force-loaded or loaded, whichever its door serves. */
export async function sessionListedToolNames(
  agentId: string,
  sessionKey: string,
  deps: SessionListedToolsDeps = DEFAULT_SESSION_LISTED_TOOLS_DEPS,
): Promise<Set<string>> {
  const forceLoaded = await deps.forceLoaded(agentId).catch(() => []);
  return new Set([...forceLoaded, ...deps.loaded(agentId, sessionKey)]);
}

/**
 * A session tool's arguments as the JSON Schema `tools/list` shows for it, converted the way the MCP server converts
 * it (draft-7, the input side), so a tool found or loaded reads the same as a listed one. Undefined when it will not
 * convert; the tool is still callable.
 */
export function inputJsonSchemaOf(tool: McpSessionToolDefinition): Record<string, unknown> | undefined {
  try {
    return z.toJSONSchema(z.object(tool.inputSchema), { target: "draft-7", io: "input" }) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
