import type { AnyAgentTool } from "../agents/tools/common.js";
import type { PluginInstanceIdentity } from "./plugin-instance.js";

export type PluginToolMeta = {
  pluginId: string;
  pluginInstance?: PluginInstanceIdentity;
  optional: boolean;
  /** Built from an operator package's registration (plugins/operator-extensions/tools.ts). */
  operatorExtension?: true;
};

const pluginToolMeta = new WeakMap<AnyAgentTool, PluginToolMeta>();

export function getPluginToolMeta(tool: AnyAgentTool): PluginToolMeta | undefined {
  return pluginToolMeta.get(tool);
}

export function setPluginToolMeta(tool: AnyAgentTool, meta: PluginToolMeta): void {
  pluginToolMeta.set(tool, meta);
}

/**
 * Carry resolver-issued provenance across a core-owned tool transformation.
 * Deliberately uses object identity only: tool names never confer ownership.
 */
export function inheritPluginToolMeta<T extends object>(source: object, target: T): T {
  const meta = pluginToolMeta.get(source as AnyAgentTool);
  if (meta) {
    pluginToolMeta.set(target as AnyAgentTool, meta);
  }
  return target;
}
