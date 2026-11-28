import { normalizeProviderId } from "../agents/provider-id.js";
import { ownsConnectableProviderType } from "./catalogue-hook-providers.js";
import { hasExplicitPluginConfig } from "./config-state.js";
import { normalizePluginsConfig, resolveEffectiveEnableState } from "./config-state.js";
import type { PluginLoadOptions } from "./loader.js";
import { loadPluginManifestRegistry } from "./manifest-registry.js";
import type { ProviderSignInCapabilities, ProviderUsageMetadata } from "./types.js";

export function withBundledProviderVitestCompat(params: {
  config: PluginLoadOptions["config"];
  pluginIds: readonly string[];
  env?: PluginLoadOptions["env"];
}): PluginLoadOptions["config"] {
  const env = params.env ?? process.env;
  if (!env.VITEST || hasExplicitPluginConfig(params.config?.plugins) || params.pluginIds.length === 0) {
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

export function resolveBundledProviderCompatPluginIds(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  onlyPluginIds?: string[];
}): string[] {
  const onlyPluginIdSet = params.onlyPluginIds ? new Set(params.onlyPluginIds) : null;
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  return registry.plugins
    .filter(
      (plugin) =>
        plugin.origin === "bundled" &&
        plugin.providers.length > 0 &&
        (!onlyPluginIdSet || onlyPluginIdSet.has(plugin.id)),
    )
    .map((plugin) => plugin.id)
    .toSorted((left, right) => left.localeCompare(right));
}

export const __testing = {
  resolveBundledProviderCompatPluginIds,
  withBundledProviderVitestCompat,
} as const;

export function resolveOwningPluginIdsForProvider(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }

  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const pluginIds = registry.plugins
    .filter((plugin) => plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedProvider))
    .map((plugin) => plugin.id);

  return pluginIds.length > 0 ? pluginIds : undefined;
}

/**
 * Bundled plugins whose manifest declares usage metadata for `provider`, so
 * usage auth and snapshot reads keep working when plugins are switched off
 * (`plugins.enabled: false` or a bundled provider entry disabled) without
 * duplicating fetchers in core or cold-loading unrelated plugins.
 */
export function resolveBundledUsagePluginIdsForProvider(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }

  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const pluginIds = registry.plugins
    .filter(
      (plugin) =>
        plugin.origin === "bundled" &&
        Boolean(plugin.providerUsage) &&
        Object.keys(plugin.providerUsage ?? {}).some(
          (providerId) => normalizeProviderId(providerId) === normalizedProvider,
        ),
    )
    .map((plugin) => plugin.id);

  return pluginIds.length > 0 ? pluginIds : undefined;
}

export type ProviderSignInCapability = keyof ProviderSignInCapabilities;

export type SignInPluginScope = {
  pluginIds: string[];
  bundledIds: string[];
};

function pluginDeclaresSignInCapability(
  plugin: { providerSignIn?: Record<string, ProviderSignInCapabilities> },
  normalizedProvider: string,
  capability: ProviderSignInCapability,
): boolean {
  if (!plugin.providerSignIn) {
    return false;
  }
  for (const [providerId, caps] of Object.entries(plugin.providerSignIn)) {
    if (normalizeProviderId(providerId) === normalizedProvider && caps?.[capability] === true) {
      return true;
    }
  }
  return false;
}

/**
 * Plugins that may handle `capability` (`webOAuth`, `deviceSignIn`,
 * `accountIdentity`, `refreshOAuth`) for `provider`.
 *
 * Bundled plugins are gated by `providerSignIn` in `1p.plugin.json` so
 * unrelated bundled providers are never cold-loaded. Non-bundled plugins that
 * claim `provider` are always included because only their registration knows.
 */
export function resolveSignInPluginScopeForCapability(params: {
  provider: string;
  capability: ProviderSignInCapability;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): SignInPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter((plugin) => {
    const ownsProvider = plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedProvider);
    if (!ownsProvider) {
      return false;
    }
    if (plugin.origin !== "bundled") {
      return true;
    }
    return pluginDeclaresSignInCapability(plugin, normalizedProvider, params.capability);
  });
  if (matched.length === 0) {
    return undefined;
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  return { pluginIds, bundledIds };
}

/**
 * Every bundled plugin declaring any `providerSignIn` capability, plus any
 * non-bundled provider plugins, used for background warmup so the first
 * sign-in, account identity, or refresh call does not wait on loading an extension.
 */
export function resolveAllSignInPluginScope(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): SignInPluginScope | undefined {
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter(
    (plugin) =>
      (plugin.origin === "bundled" &&
        Boolean(plugin.providerSignIn) &&
        Object.keys(plugin.providerSignIn ?? {}).length > 0) ||
      (plugin.origin !== "bundled" && plugin.providers.length > 0),
  );
  if (matched.length === 0) {
    return undefined;
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  return { pluginIds, bundledIds };
}

/**
 * Static usage-meter metadata for a provider from plugin manifests alone, so
 * usage auth enumeration and cooldown meter selection never cold-load plugins.
 */
export function resolveProviderUsageMetadataFromManifests(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): ProviderUsageMetadata | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }

  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  for (const plugin of registry.plugins) {
    if (!plugin.providerUsage) {
      continue;
    }
    for (const [providerId, metadata] of Object.entries(plugin.providerUsage)) {
      if (normalizeProviderId(providerId) === normalizedProvider) {
        return metadata;
      }
    }
  }
  return undefined;
}

export type MessagesForwardPluginScope = {
  /** All plugin ids owning `provider` that may carry a `messagesForward` hook. */
  pluginIds: string[];
  /** Subset of `pluginIds` whose manifest origin is `"bundled"`. */
  bundledIds: string[];
};

/**
 * The plugins owning `provider` that may carry a `messagesForward` hook:
 * bundled plugins whose manifest declares `providerMessagesForward: true`
 * (pinned by `provider-manifest-parity.contract.test.ts`), plus every
 * non-bundled plugin owning `provider`. Bundled plugins without the hook are
 * skipped from manifests alone without loading JS.
 */
export function resolveMessagesForwardPluginScope(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): MessagesForwardPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }

  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter(
    (plugin) =>
      (plugin.origin !== "bundled" || plugin.providerMessagesForward === true) &&
      plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedProvider),
  );
  if (matched.length === 0) {
    return undefined;
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))];
  const bundledIds = [...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id))];
  return { pluginIds, bundledIds };
}

export function resolveMessagesForwardPluginIds(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] | undefined {
  return resolveMessagesForwardPluginScope(params)?.pluginIds;
}

/**
 * Every plugin that may carry a `messagesForward` hook: bundled plugins whose
 * manifest declares `providerMessagesForward: true`, plus non-bundled provider
 * plugins. Used for cross-provider credential-shape matching (e.g. a custom
 * `anthropic-messages` provider row carrying a Claude sign-in token) and for
 * gateway boot prewarming without loading unrelated bundled plugins.
 */
export function resolveAllMessagesForwardPluginScope(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): MessagesForwardPluginScope | undefined {
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter(
    (plugin) =>
      (plugin.origin === "bundled" && plugin.providerMessagesForward === true) ||
      (plugin.origin !== "bundled" && plugin.providers.length > 0),
  );
  if (matched.length === 0) {
    return undefined;
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((left, right) =>
    left.localeCompare(right),
  );
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((left, right) => left.localeCompare(right));
  return { pluginIds, bundledIds };
}

export function resolveNonBundledProviderPluginIds(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] {
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const normalizedConfig = normalizePluginsConfig(params.config?.plugins);
  return registry.plugins
    .filter(
      (plugin) =>
        plugin.origin !== "bundled" &&
        plugin.providers.length > 0 &&
        resolveEffectiveEnableState({
          id: plugin.id,
          origin: plugin.origin,
          config: normalizedConfig,
          rootConfig: params.config,
        }).enabled,
    )
    .map((plugin) => plugin.id)
    .toSorted((left, right) => left.localeCompare(right));
}

/**
 * The plugins whose catalogue-level hooks (`suppressBuiltInModel`,
 * `augmentModelCatalog`) can apply (#824): the bundled hook-only plugins, whose
 * declared providers are all catalogue-hook ids (player-one-models), and every plugin
 * that is not bundled. A bundled plugin that owns a provider type implements
 * neither hook (`catalogue-hook-owners.contract.test.ts`), so the catalogue
 * build no longer loads every bundled provider plugin to ask them.
 */
export function resolveCatalogueHookPluginIds(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] {
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  return registry.plugins
    .filter(
      (plugin) =>
        plugin.origin !== "bundled" || (plugin.providers.length > 0 && !ownsConnectableProviderType(plugin.providers)),
    )
    .map((plugin) => plugin.id)
    .toSorted((left, right) => left.localeCompare(right));
}
