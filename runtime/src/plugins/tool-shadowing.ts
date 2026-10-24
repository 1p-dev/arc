/**
 * Core tool names belong to the core (#74). A plugin tool that takes a core
 * tool's name is refused, wherever the two meet: inside resolvePluginTools
 * the core factories claim their names first, and for the tools built outside
 * it (the coding tools read, exec, process..., the channel tools and the
 * renamed `oc_*` tools) the full list is filtered here before any policy runs.
 * Without this the turn filter's last-wins map kept the plugin's copy, and
 * the jail ceiling, which admits by name, let it reach a sandboxed agent.
 *
 * An operator package's copy also loses its grant here. The grant is by name
 * (agents/tools/policy/operator-tool-grant.ts), and for main, whose profile
 * builds every core tool, the allowlist is the only gate: a claimed name that
 * turns out to be a core tool's would otherwise hand main that core tool. The
 * recorder refuses every core name it can see at boot; this is the backstop
 * for one built only in a run (a channel's tool, for example).
 */

import type { AnyAgentTool } from "../agents/tools/common.js";
import { refuseOperatorToolName } from "../agents/tools/policy/operator-tool-claims.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginToolMeta } from "./tool-provenance.js";

/** The provenance id resolvePluginTools gives the runtime's own tool factories. */
export const CORE_TOOLS_PROVENANCE_ID = "player-one-core";

const log = createSubsystemLogger("plugins");
const reported = new Set<string>();

function pluginIdOf(tool: AnyAgentTool): string | undefined {
  const pluginId = getPluginToolMeta(tool)?.pluginId;
  return pluginId === CORE_TOOLS_PROVENANCE_ID ? undefined : pluginId;
}

/** Drop every plugin tool whose name a core tool in the list holds. Logged once per plugin and name. */
export function dropPluginToolsShadowingCore(tools: AnyAgentTool[]): AnyAgentTool[] {
  const coreNames = new Set(tools.filter((tool) => pluginIdOf(tool) === undefined).map((tool) => tool.name));
  return tools.filter((tool) => {
    const pluginId = pluginIdOf(tool);
    if (pluginId === undefined || !coreNames.has(tool.name)) {
      return true;
    }
    if (getPluginToolMeta(tool)?.operatorExtension === true) {
      refuseOperatorToolName(tool.name);
    }
    const key = `${pluginId}:${tool.name}`;
    if (!reported.has(key)) {
      reported.add(key);
      log.error(`plugin tool name conflict (${pluginId}): ${tool.name} is a core tool; the plugin's copy is refused`);
    }
    return false;
  });
}
