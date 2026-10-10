import { withBundledPluginAllowlistCompat, withBundledPluginEnablementCompat } from "./bundled-compat.js";
import { resolveBundledWebSearchPluginIds } from "./bundled-web-search.js";
import {
  hasExplicitPluginConfig,
  normalizePluginsConfig,
  pluginGateCode,
  resolveEffectiveEnableState,
  type NormalizedPluginsConfig,
  type PluginGateCode,
} from "./config-state.js";
import type { PluginLoadOptions } from "./loader.js";
import type { PluginWebSearchProviderEntry } from "./types.js";

function resolveBundledWebSearchCompatPluginIds(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] {
  return resolveBundledWebSearchPluginIds({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
}

function withBundledWebSearchVitestCompat(params: {
  config: PluginLoadOptions["config"];
  pluginIds: readonly string[];
  env?: PluginLoadOptions["env"];
}): PluginLoadOptions["config"] {
  const env = params.env ?? process.env;
  const isVitest = Boolean(env.VITEST || process.env.VITEST);
  if (!isVitest || hasExplicitPluginConfig(params.config?.plugins) || params.pluginIds.length === 0) {
    return params.config;
  }

  return {
    ...params.config,
    plugins: {
      ...params.config?.plugins,
      enabled: true,
      allow: [...params.pluginIds],
      slots: {
        ...params.config?.plugins?.slots,
        memory: "none",
      },
    },
  };
}

function compareWebSearchProvidersAlphabetically(
  left: Pick<PluginWebSearchProviderEntry, "id" | "pluginId">,
  right: Pick<PluginWebSearchProviderEntry, "id" | "pluginId">,
): number {
  return left.id.localeCompare(right.id) || left.pluginId.localeCompare(right.pluginId);
}

export function sortWebSearchProviders(providers: PluginWebSearchProviderEntry[]): PluginWebSearchProviderEntry[] {
  return providers.toSorted(compareWebSearchProvidersAlphabetically);
}

export function sortWebSearchProvidersForAutoDetect(
  providers: PluginWebSearchProviderEntry[],
): PluginWebSearchProviderEntry[] {
  return providers.toSorted((left, right) => {
    const leftOrder = left.autoDetectOrder ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = right.autoDetectOrder ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) {
      return leftOrder - rightOrder;
    }
    return compareWebSearchProvidersAlphabetically(left, right);
  });
}

export function resolveBundledWebSearchResolutionConfig(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  bundledAllowlistCompat?: boolean;
}): {
  config: PluginLoadOptions["config"];
  normalized: NormalizedPluginsConfig;
} {
  const bundledCompatPluginIds = resolveBundledWebSearchCompatPluginIds({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const allowlistCompat = params.bundledAllowlistCompat
    ? withBundledPluginAllowlistCompat({
        config: params.config,
        pluginIds: bundledCompatPluginIds,
      })
    : params.config;
  const enablementCompat = withBundledPluginEnablementCompat({
    config: allowlistCompat,
    pluginIds: bundledCompatPluginIds,
  });
  const config = withBundledWebSearchVitestCompat({
    config: enablementCompat,
    pluginIds: bundledCompatPluginIds,
    env: params.env,
  });

  return {
    config,
    normalized: normalizePluginsConfig(config?.plugins),
  };
}

/** The setting that switches a plugin off, named for each gate a key cannot lift. */
const SWITCHED_OFF_BY: Partial<Record<PluginGateCode, (pluginId: string) => string>> = {
  plugins_disabled: () => "plugins.enabled is false",
  denylist: (pluginId) => `plugins.deny lists ${pluginId}`,
  disabled_in_config: (pluginId) => `plugins.entries.${pluginId}.enabled is false`,
};

/**
 * Why the bundled plugin behind a web-search provider is off, in the words of the
 * WEB_SEARCH_PROVIDER_INVALID_AUTODETECT warning a `tools.web.search.provider`
 * naming that provider raises, or undefined when the plugin is on. It reads the
 * plugin as `resolveBundledPluginWebSearchProviders` does with the same options,
 * so it answers for the provider list the warning was raised over.
 */
export function describeDisabledBundledWebSearchPlugin(params: {
  pluginId: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  bundledAllowlistCompat?: boolean;
}): string | undefined {
  const { config, normalized } = resolveBundledWebSearchResolutionConfig(params);
  const state = resolveEffectiveEnableState({
    id: params.pluginId,
    origin: "bundled",
    config: normalized,
    rootConfig: config,
    env: params.env,
  });
  if (state.enabled) {
    return undefined;
  }
  const gate = pluginGateCode(state.reason);
  const switchedOffBy = gate ? SWITCHED_OFF_BY[gate]?.(params.pluginId) : undefined;
  if (switchedOffBy) {
    return `the ${params.pluginId} plugin is switched off (${switchedOffBy})`;
  }
  return `the ${params.pluginId} plugin is disabled; set plugins.entries.${params.pluginId}.enabled or share its key`;
}
