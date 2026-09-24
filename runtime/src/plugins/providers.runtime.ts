import { createSubsystemLogger } from "../logging/subsystem.js";
import { withBundledPluginAllowlistCompat, withBundledPluginEnablementCompat } from "./bundled-compat.js";
import { loadEasyPlugins, type PluginLoadOptions } from "./loader.js";
import { createPluginLoaderLogger } from "./logger.js";
import { resolveBundledProviderCompatPluginIds, withBundledProviderVitestCompat } from "./providers.js";
import type { ProviderPlugin } from "./types.js";

const log = createSubsystemLogger("plugins");

export function resolvePluginProviders(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  /** Use an explicit env when plugin roots should resolve independently from process.env. */
  env?: PluginLoadOptions["env"];
  bundledProviderAllowlistCompat?: boolean;
  bundledProviderVitestCompat?: boolean;
  onlyPluginIds?: string[];
  activate?: boolean;
  cache?: boolean;
}): ProviderPlugin[] {
  const env = params.env ?? process.env;
  // The compat config names EVERY bundled provider plugin, whatever the scope,
  // and the scope is applied by the loader as a view (#824). A config built
  // from the scoped ids alone was a different plugin generation for every
  // distinct scope, so a plugin registered once per scope it appeared in: the
  // per-provider runtime hooks, a scoped catalogue build and the full list
  // each built their own. One config means one generation, and a scoped call
  // registers only the scoped plugins that generation has not registered yet.
  const bundledProviderCompatPluginIds =
    params.bundledProviderAllowlistCompat || params.bundledProviderVitestCompat
      ? resolveBundledProviderCompatPluginIds({
          config: params.config,
          workspaceDir: params.workspaceDir,
          env,
        })
      : [];
  const maybeAllowlistCompat = params.bundledProviderAllowlistCompat
    ? withBundledPluginAllowlistCompat({
        config: params.config,
        pluginIds: bundledProviderCompatPluginIds,
      })
    : params.config;
  const maybeVitestCompat = params.bundledProviderVitestCompat
    ? withBundledProviderVitestCompat({
        config: maybeAllowlistCompat,
        pluginIds: bundledProviderCompatPluginIds,
        env: params.env,
      })
    : maybeAllowlistCompat;
  const config =
    params.bundledProviderAllowlistCompat || params.bundledProviderVitestCompat
      ? withBundledPluginEnablementCompat({
          config: maybeVitestCompat,
          pluginIds: bundledProviderCompatPluginIds,
        })
      : maybeVitestCompat;
  const activate = params.activate ?? false;
  const registry = loadEasyPlugins({
    config,
    workspaceDir: params.workspaceDir,
    env,
    onlyPluginIds: params.onlyPluginIds,
    cache: params.cache ?? false,
    activate,
    // Provider enumeration is read-only and runs on the per-turn model-resolution hot
    // path (built-in-model suppression + discovery). Serve non-activating loads from the
    // provider-snapshot cache so they stop re-running the full per-plugin register() loop.
    cacheProviderSnapshot: !activate,
    logger: createPluginLoaderLogger(log),
  });

  return registry.providers.map((entry) => ({
    ...entry.provider,
    pluginId: entry.pluginId,
  }));
}
