/**
 * Core tool names belong to the core (#74). A plugin tool that takes a core
 * tool's name is refused, wherever the two meet: inside resolvePluginTools
 * the core factories claim their names first, and for the tools built outside
 * it (the coding tools read, exec, process..., the channel tools and the
 * renamed `oc_*` tools) the full list is filtered here before any policy runs.
 * Without this the turn filter's last-wins map kept the plugin's copy, and
 * the jail ceiling, which admits by name, let it reach a sandboxed agent.
 *
 * An operator package's claim on a name a core tool turns out to hold is
 * withdrawn by the next filter a run applies
 * (operator-extensions/tool-names.ts), whether or not the package's copy was
 * built beside it.
 */

import { isKnownCoreToolId } from "../agents/tool-catalog.js";
import { normalizeToolName } from "../agents/tool-policy-shared.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isCoreToolFactoryName } from "./core-registrations.js";
import { getPluginToolMeta } from "./tool-provenance.js";

/** The provenance id resolvePluginTools gives the runtime's own tool factories. */
export const CORE_TOOLS_PROVENANCE_ID = "player-one-core";

const log = createSubsystemLogger("plugins");
const reported = new Set<string>();

function pluginIdOf(tool: AnyAgentTool): string | undefined {
  const pluginId = getPluginToolMeta(tool)?.pluginId;
  return pluginId === CORE_TOOLS_PROVENANCE_ID ? undefined : pluginId;
}

/**
 * Drop every plugin tool whose name (or policy spelling/alias, such as `bash`
 * for `exec`, `judge` for `decide`, `host_site` for `hosting`, or `oc_read`
 * for `read`) a core tool holds. Logged once per plugin and name.
 */
export function dropPluginToolsShadowingCore(tools: AnyAgentTool[]): AnyAgentTool[] {
  const coreNames = new Set(
    tools
      .filter((tool) => pluginIdOf(tool) === undefined)
      .map((tool) => normalizeToolName(tool.name))
      .filter(Boolean),
  );
  return tools.filter((tool) => {
    const pluginId = pluginIdOf(tool);
    if (pluginId === undefined) {
      return true;
    }
    const normalized = normalizeToolName(tool.name);
    const shadowsCore =
      Boolean(normalized) &&
      (coreNames.has(normalized) ||
        isKnownCoreToolId(normalized) ||
        isCoreToolFactoryName(normalized) ||
        isCoreToolFactoryName(`oc_${normalized}`));
    if (!shadowsCore) {
      return true;
    }
    const key = `${pluginId}:${tool.name}`;
    if (!reported.has(key)) {
      reported.add(key);
      log.error(`plugin tool name conflict (${pluginId}): ${tool.name} is a core tool; the plugin's copy is refused`);
    }
    return false;
  });
}
