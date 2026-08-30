import { coreToolFactories } from "./core-registrations.js";
import { normalizeToolName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { applyTestPluginDefaults, normalizePluginsConfig } from "./config-state.js";
import { loadOpenClawPlugins } from "./loader.js";
import { createPluginLoaderLogger } from "./logger.js";
import {
  getActivePluginRegistry,
  getActivePluginRegistryKey,
  getGatewayPluginToolRegistry,
} from "./runtime.js";
import { setPluginToolMeta } from "./tool-provenance.js";
import type { OpenClawPluginToolContext } from "./types.js";

export { getPluginToolMeta } from "./tool-provenance.js";

const log = createSubsystemLogger("plugins");

function normalizeAllowlist(list?: string[]) {
  return new Set((list ?? []).map(normalizeToolName).filter(Boolean));
}

function isOptionalToolAllowed(params: {
  toolName: string;
  pluginId: string;
  allowlist: Set<string>;
}): boolean {
  if (params.allowlist.size === 0) {
    return false;
  }
  const toolName = normalizeToolName(params.toolName);
  if (params.allowlist.has(toolName)) {
    return true;
  }
  const pluginKey = normalizeToolName(params.pluginId);
  if (params.allowlist.has(pluginKey)) {
    return true;
  }
  return params.allowlist.has("group:plugins");
}

export function resolvePluginTools(params: {
  context: OpenClawPluginToolContext;
  existingToolNames?: Set<string>;
  toolAllowlist?: string[];
  suppressNameConflicts?: boolean;
  allowGatewaySubagentBinding?: boolean;
  env?: NodeJS.ProcessEnv;
}): AnyAgentTool[] {
  // Fast path: when plugins are effectively disabled, avoid discovery/jiti entirely.
  // This matters a lot for unit tests and for tool construction hot paths.
  const env = params.env ?? process.env;
  const effectiveConfig = applyTestPluginDefaults(params.context.config ?? {}, env);
  const normalized = normalizePluginsConfig(effectiveConfig.plugins);
  if (!normalized.enabled) {
    return [];
  }

  const activeRegistry = getActivePluginRegistry();
  const gatewayRegistry = params.allowGatewaySubagentBinding
    ? getGatewayPluginToolRegistry()
    : null;
  const registry = gatewayRegistry
    ? gatewayRegistry
    : !params.allowGatewaySubagentBinding && getActivePluginRegistryKey() && activeRegistry
      ? activeRegistry
      : loadOpenClawPlugins({
          config: effectiveConfig,
          workspaceDir: params.context.workspaceDir,
          runtimeOptions: params.allowGatewaySubagentBinding
            ? {
                allowGatewaySubagentBinding: true,
                allowGatewaySessionInputBinding: true,
                allowGatewayConnectionsBinding: true,
              }
            : undefined,
          env,
          logger: createPluginLoaderLogger(log),
        });

  const tools: AnyAgentTool[] = [];
  const existing = params.existingToolNames ?? new Set<string>();
  const existingNormalized = new Set(Array.from(existing, (tool) => normalizeToolName(tool)));
  const allowlist = normalizeAllowlist(params.toolAllowlist);
  const blockedPlugins = new Set<string>();

  // The gateway's own tool factories ride AFTER the registry's (ruling R1,
  // chunk 23). Tools are not name-keyed at registration, so the cutover that
  // filled this list deleted the plugin's registrations in the same commit;
  // the append itself makes no collision rule.
  const coreEntries = coreToolFactories().map((factory) => ({
    pluginId: "easy-core",
    source: "core",
    names: [] as string[],
    optional: false,
    pluginInstance: undefined,
    factory,
  })) as unknown as typeof registry.tools;
  for (const entry of [...registry.tools, ...coreEntries]) {
    if (blockedPlugins.has(entry.pluginId)) {
      continue;
    }
    const pluginIdKey = normalizeToolName(entry.pluginId);
    if (existingNormalized.has(pluginIdKey)) {
      const message = `plugin id conflicts with core tool name (${entry.pluginId})`;
      if (!params.suppressNameConflicts) {
        log.error(message);
        registry.diagnostics.push({
          level: "error",
          pluginId: entry.pluginId,
          source: entry.source,
          message,
        });
      }
      blockedPlugins.add(entry.pluginId);
      continue;
    }
    let resolved: AnyAgentTool | AnyAgentTool[] | null | undefined = null;
    try {
      resolved = entry.factory(params.context);
    } catch (err) {
      log.error(`plugin tool failed (${entry.pluginId}): ${String(err)}`);
      continue;
    }
    if (!resolved) {
      if (entry.names.length > 0) {
        log.debug(
          `plugin tool factory returned null (${entry.pluginId}): [${entry.names.join(", ")}]`,
        );
      }
      continue;
    }
    const listRaw = Array.isArray(resolved) ? resolved : [resolved];
    const list = entry.optional
      ? listRaw.filter((tool) =>
          isOptionalToolAllowed({
            toolName: tool.name,
            pluginId: entry.pluginId,
            allowlist,
          }),
        )
      : listRaw;
    if (list.length === 0) {
      continue;
    }
    const nameSet = new Set<string>();
    for (const tool of list) {
      if (nameSet.has(tool.name) || existing.has(tool.name)) {
        const message = `plugin tool name conflict (${entry.pluginId}): ${tool.name}`;
        if (!params.suppressNameConflicts) {
          log.error(message);
          registry.diagnostics.push({
            level: "error",
            pluginId: entry.pluginId,
            source: entry.source,
            message,
          });
        }
        continue;
      }
      nameSet.add(tool.name);
      existing.add(tool.name);
      setPluginToolMeta(tool, {
        pluginId: entry.pluginId,
        pluginInstance: entry.pluginInstance,
        optional: entry.optional,
      });
      tools.push(tool);
    }
  }

  return tools;
}
