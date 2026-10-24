import { normalizeToolName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { isReservedToolName } from "../agents/tools/policy/tool-name-sentinels.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { applyTestPluginDefaults, normalizePluginsConfig } from "./config-state.js";
import { coreToolFactories } from "./core-registrations.js";
import { loadPlayerOnePlugins } from "./loader.js";
import { createPluginLoaderLogger } from "./logger.js";
import { mayBuildUnderName, operatorToolClaimant } from "./operator-extensions/tool-names.js";
import { getActivePluginRegistry, getActivePluginRegistryKey, getGatewayPluginToolRegistry } from "./runtime.js";
import { setPluginToolMeta } from "./tool-provenance.js";
import { CORE_TOOLS_PROVENANCE_ID } from "./tool-shadowing.js";
import type { PlayerOnePluginToolContext } from "./types.js";

export { getPluginToolMeta } from "./tool-provenance.js";

const log = createSubsystemLogger("plugins");

function normalizeAllowlist(list?: string[]) {
  return new Set((list ?? []).map(normalizeToolName).filter(Boolean));
}

function isOptionalToolAllowed(params: { toolName: string; pluginId: string; allowlist: Set<string> }): boolean {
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
  context: PlayerOnePluginToolContext;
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
  const gatewayRegistry = params.allowGatewaySubagentBinding ? getGatewayPluginToolRegistry() : null;
  const registry = gatewayRegistry
    ? gatewayRegistry
    : !params.allowGatewaySubagentBinding && getActivePluginRegistryKey() && activeRegistry
      ? activeRegistry
      : loadPlayerOnePlugins({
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

  // The runtime's own tool factories go FIRST, so the name check below keeps
  // the core tool and refuses a plugin tool that takes its name (#74). They
  // rode after the registry's while the team-orchestration plugin was being
  // folded in (ruling R1, chunk 23); that plugin is retired, and a plugin copy
  // winning a core name let it replace a tool a sandboxed agent's jail admits.
  // The core list is keyed by tool name at registration, so a second module
  // graph or a hot re-registration adds nothing to it (core-registrations.ts).
  const coreEntries = coreToolFactories().map((factory) => ({
    pluginId: CORE_TOOLS_PROVENANCE_ID,
    source: "core",
    names: [] as string[],
    optional: false,
    pluginInstance: undefined,
    factory,
  })) as unknown as typeof registry.tools;
  // Operator packages' tools come next, so a same-name conflict below keeps
  // the operator copy. A claimed name is refused to every other plugin even
  // when the claimant builds nothing in this run (operator-extensions/
  // tool-names.ts). A stable partition: within each tier the registration
  // order holds.
  const operatorEntries = registry.tools.filter((entry) => entry.operatorExtension === true);
  const otherEntries = registry.tools.filter((entry) => entry.operatorExtension !== true);
  const entries = [...coreEntries, ...operatorEntries, ...otherEntries];
  for (const [index, entry] of entries.entries()) {
    const isCore = index < coreEntries.length;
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
        log.debug(`plugin tool factory returned null (${entry.pluginId}): [${entry.names.join(", ")}]`);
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
      // A sentinel's name is no tool's: an allow list made of sentinels must
      // filter every tool out (agents/tools/policy/tool-name-sentinels.ts).
      if (isReservedToolName(tool.name)) {
        const message = `plugin tool name is reserved (${entry.pluginId}): ${tool.name}`;
        log.error(message);
        registry.diagnostics.push({ level: "error", pluginId: entry.pluginId, source: entry.source, message });
        continue;
      }
      // The grant follows an operator tool's name, so only its claimant may
      // build under it. A core factory keeps the name (#74); the run's filter
      // withdraws the claim (operator-extensions/tool-names.ts).
      if (!isCore && !mayBuildUnderName(tool.name, entry)) {
        const message = `plugin tool name conflict (${entry.pluginId}): ${tool.name} is operator package ${operatorToolClaimant(tool.name)}'s tool`;
        if (!params.suppressNameConflicts) {
          log.error(message);
          registry.diagnostics.push({ level: "error", pluginId: entry.pluginId, source: entry.source, message });
        }
        continue;
      }
      nameSet.add(tool.name);
      existing.add(tool.name);
      setPluginToolMeta(tool, {
        pluginId: entry.pluginId,
        pluginInstance: entry.pluginInstance,
        optional: entry.optional,
        ...(entry.operatorExtension === true ? { operatorExtension: true as const } : {}),
      });
      tools.push(tool);
    }
  }

  return tools;
}
