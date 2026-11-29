import { normalizeProviderId } from "../agents/provider-id.js";
import { getProvider } from "../agents/providers/store.js";
import type { AgentUseProviderFacts } from "../canon/agent-use.js";
import { setMachineSignInProviderResolver, setRoutableProviderGuard } from "../canon/machine-sign-in.js";
import { curatedProviderFileId } from "../catalog/curated-models.js";
import { curatedProviderRoutingKinds } from "../catalog/provider-offers.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { ownsConnectableProviderType } from "./catalogue-hook-providers.js";
import {
  hasExplicitPluginConfig,
  normalizePluginsConfig,
  type NormalizedPluginsConfig,
  resolveEffectiveEnableState,
} from "./config-state.js";
import type { PluginLoadOptions } from "./loader.js";
import {
  loadPluginManifestRegistry,
  type PluginManifestRecord,
  type PluginManifestRegistry,
} from "./manifest-registry.js";
import type { PluginOrigin, ProviderSignInCapabilities, ProviderUsageMetadata } from "./types.js";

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

export type ProviderSignInCapability = "webOAuth" | "deviceSignIn" | "accountIdentity" | "refreshOAuth";

export type SignInPluginScope = {
  pluginIds: string[];
  bundledIds: string[];
};

function normalizeHarnessKey(value: string | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function pluginHasEagerSignInCapability(caps: ProviderSignInCapabilities | undefined): boolean {
  if (!caps) {
    return false;
  }
  return Boolean(
    caps.webOAuth ||
    caps.deviceSignIn ||
    caps.accountIdentity ||
    caps.refreshOAuth ||
    (caps.cliProjection && caps.cliProjection.length > 0),
  );
}

function buildSignInPluginScope(
  matched: ReadonlyArray<{ id: string; origin: PluginOrigin }>,
): SignInPluginScope | undefined {
  if (matched.length === 0) {
    return undefined;
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  return { pluginIds, bundledIds };
}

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
  return buildSignInPluginScope(matched);
}

/**
 * Every bundled plugin declaring an eager `providerSignIn` capability
 * (`webOAuth`, `deviceSignIn`, `accountIdentity`, `refreshOAuth`, or
 * `cliProjection`), plus any non-bundled provider plugins, used for boot warmup.
 *
 * Bundled plugins that declare ONLY `harnessSignIn` (such as `google-antigravity`)
 * are deliberately excluded so a boot with no account for that harness never
 * loads its JS.
 */
export function resolveAllSignInPluginScope(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): SignInPluginScope | undefined {
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter(
    (plugin) =>
      (plugin.origin === "bundled" &&
        Boolean(plugin.providerSignIn) &&
        Object.values(plugin.providerSignIn ?? {}).some((caps) => pluginHasEagerSignInCapability(caps))) ||
      (plugin.origin !== "bundled" && plugin.providers.length > 0),
  );
  return buildSignInPluginScope(matched);
}

function resolveEffectiveManifestConfig(config?: PluginLoadOptions["config"]): PlayerOneConfig {
  if (config !== undefined) {
    return config;
  }
  try {
    return loadConfig();
  } catch {
    return {};
  }
}

function isPluginIncludedForManifestRead(
  plugin: PluginManifestRecord,
  effectiveConfig: PlayerOneConfig,
  normalizedPluginsConfig: NormalizedPluginsConfig,
): boolean {
  if (plugin.origin === "bundled") {
    return true;
  }
  if (!normalizedPluginsConfig.enabled) {
    return false;
  }
  return resolveEffectiveEnableState({
    id: plugin.id,
    origin: plugin.origin,
    config: normalizedPluginsConfig,
    rootConfig: effectiveConfig,
  }).enabled;
}

function pluginDeclaresRoutableProvider(plugin: PluginManifestRecord, normalizedProvider: string): boolean {
  if (!plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedProvider)) {
    return false;
  }
  let signInCaps: ProviderSignInCapabilities | undefined;
  for (const [providerId, caps] of Object.entries(plugin.providerSignIn ?? {})) {
    if (normalizeProviderId(providerId) === normalizedProvider) {
      signInCaps = caps;
      break;
    }
  }
  const hasHarnessSignIn = Boolean(normalizeHarnessKey(signInCaps?.harnessSignIn));
  const hasOtherSignInCap = Boolean(
    signInCaps?.webOAuth ||
    signInCaps?.deviceSignIn ||
    signInCaps?.accountIdentity ||
    signInCaps?.refreshOAuth ||
    (signInCaps?.cliProjection && signInCaps.cliProjection.length > 0),
  );
  const hasAuthMethods = (plugin.providerAuthChoices ?? []).some(
    (choice) => normalizeProviderId(choice.provider) === normalizedProvider,
  );
  const hasEnvVars = Object.entries(plugin.providerAuthEnvVars ?? {}).some(
    ([providerId, vars]) => normalizeProviderId(providerId) === normalizedProvider && vars.length > 0,
  );
  const hasUsage = Object.keys(plugin.providerUsage ?? {}).some(
    (providerId) => normalizeProviderId(providerId) === normalizedProvider,
  );
  return (
    !hasHarnessSignIn ||
    hasOtherSignInCap ||
    hasAuthMethods ||
    hasEnvVars ||
    hasUsage ||
    Boolean(plugin.providerMessagesForward)
  );
}

function isProviderRoutableByCatalogueOrPlugin(params: {
  provider: string;
  registry?: PluginManifestRegistry;
  effectiveConfig?: PlayerOneConfig;
  normalizedPluginsConfig?: NormalizedPluginsConfig;
}): boolean {
  const normalized = normalizeProviderId(params.provider);
  if (!normalized) {
    return false;
  }
  if (curatedProviderRoutingKinds(normalized).length > 0) {
    return true;
  }
  const effectiveConfig = params.effectiveConfig ?? resolveEffectiveManifestConfig();
  const normalizedPluginsConfig = params.normalizedPluginsConfig ?? normalizePluginsConfig(effectiveConfig.plugins);
  const registry = params.registry ?? loadPluginManifestRegistry({ config: effectiveConfig });
  for (const plugin of registry.plugins) {
    if (!isPluginIncludedForManifestRead(plugin, effectiveConfig, normalizedPluginsConfig)) {
      continue;
    }
    if (pluginDeclaresRoutableProvider(plugin, normalized)) {
      return true;
    }
  }
  return false;
}

/**
 * Machine-held own-sign-in entries declared in bundled or enabled plugin manifests
 * (`providerSignIn[providerId].harnessSignIn`), answered without loading JS.
 * Disabled non-bundled plugins and any provider routable by the catalogue or a plugin are excluded.
 */
export function resolveMachineSignInEntriesFromManifests(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): Array<{ provider: string; harness: string; pluginId: string; origin: PluginOrigin }> {
  const effectiveConfig = resolveEffectiveManifestConfig(params.config);
  const normalizedPluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);
  const registry = loadPluginManifestRegistry({
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const entries: Array<{ provider: string; harness: string; pluginId: string; origin: PluginOrigin }> = [];
  const ordered = [
    ...registry.plugins.filter((plugin) => plugin.origin === "bundled"),
    ...registry.plugins.filter((plugin) => plugin.origin !== "bundled"),
  ];
  for (const plugin of ordered) {
    if (!plugin.providerSignIn || !isPluginIncludedForManifestRead(plugin, effectiveConfig, normalizedPluginsConfig)) {
      continue;
    }
    for (const [providerId, caps] of Object.entries(plugin.providerSignIn)) {
      const harness = normalizeHarnessKey(caps?.harnessSignIn);
      const provider = normalizeProviderId(providerId);
      if (
        !provider ||
        !harness ||
        isProviderRoutableByCatalogueOrPlugin({ provider, registry, effectiveConfig, normalizedPluginsConfig })
      ) {
        continue;
      }
      entries.push({ provider, harness, pluginId: plugin.id, origin: plugin.origin });
    }
  }
  return entries;
}

/** Plugins that may carry a `harnessSignIn` hook for `harness`. */
export function resolveHarnessSignInPluginScope(params: {
  harness: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): SignInPluginScope | undefined {
  const target = normalizeHarnessKey(params.harness);
  if (!target) {
    return undefined;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter((plugin) => {
    if (plugin.origin !== "bundled") {
      return plugin.providers.length > 0;
    }
    return Object.values(plugin.providerSignIn ?? {}).some(
      (caps) => normalizeHarnessKey(caps?.harnessSignIn) === target,
    );
  });
  return buildSignInPluginScope(matched);
}

/** Every plugin that may carry any `harnessSignIn` hook. */
export function resolveAllHarnessSignInPluginScope(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): SignInPluginScope | undefined {
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter((plugin) => {
    if (plugin.origin !== "bundled") {
      return plugin.providers.length > 0;
    }
    return Object.values(plugin.providerSignIn ?? {}).some((caps) => Boolean(normalizeHarnessKey(caps?.harnessSignIn)));
  });
  return buildSignInPluginScope(matched);
}

/** Plugins that may carry a `cliProjection` hook for `harness`. */
export function resolveCliProjectionPluginScope(params: {
  harness: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): SignInPluginScope | undefined {
  const target = normalizeHarnessKey(params.harness);
  if (!target) {
    return undefined;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matched = registry.plugins.filter((plugin) => {
    if (plugin.origin !== "bundled") {
      return plugin.providers.length > 0;
    }
    return Object.values(plugin.providerSignIn ?? {}).some((caps) =>
      (caps?.cliProjection ?? []).some((entry) => normalizeHarnessKey(entry) === target),
    );
  });
  return buildSignInPluginScope(matched);
}

/** Every CLI-projection harness id declared in bundled or enabled plugin manifests (zero JS load). */
export function resolveCliProjectionHarnessesFromManifests(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): string[] {
  const effectiveConfig = resolveEffectiveManifestConfig(params.config);
  const normalizedPluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);
  const registry = loadPluginManifestRegistry({
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const harnesses = new Set<string>();
  for (const plugin of registry.plugins) {
    if (!isPluginIncludedForManifestRead(plugin, effectiveConfig, normalizedPluginsConfig)) {
      continue;
    }
    for (const caps of Object.values(plugin.providerSignIn ?? {})) {
      for (const harness of caps?.cliProjection ?? []) {
        const normalized = normalizeHarnessKey(harness);
        if (normalized) {
          harnesses.add(normalized);
        }
      }
    }
  }
  return [...harnesses].toSorted((a, b) => a.localeCompare(b));
}

/** First CLI-projection harness id declared in bundled or enabled manifests for `provider`, if any (zero JS load). */
export function resolveCliProjectionHarnessForProviderFromManifests(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const effectiveConfig = resolveEffectiveManifestConfig(params.config);
  const normalizedPluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);
  const registry = loadPluginManifestRegistry({
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const ordered = [
    ...registry.plugins.filter((plugin) => plugin.origin === "bundled"),
    ...registry.plugins.filter((plugin) => plugin.origin !== "bundled"),
  ];
  for (const plugin of ordered) {
    if (!isPluginIncludedForManifestRead(plugin, effectiveConfig, normalizedPluginsConfig)) {
      continue;
    }
    for (const [providerId, caps] of Object.entries(plugin.providerSignIn ?? {})) {
      if (normalizeProviderId(providerId) === normalizedProvider && caps?.cliProjection?.length) {
        const first = normalizeHarnessKey(caps.cliProjection[0]);
        if (first) {
          return first;
        }
      }
    }
  }
  return undefined;
}

/** Static `providerAgentUse` switch metadata for `provider` from bundled or enabled plugin manifests (zero JS load). */
export function resolveProviderAgentUseFromManifests(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): AgentUseProviderFacts | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const effectiveConfig = resolveEffectiveManifestConfig(params.config);
  const normalizedPluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);
  const registry = loadPluginManifestRegistry({
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const ordered = [
    ...registry.plugins.filter((plugin) => plugin.origin === "bundled"),
    ...registry.plugins.filter((plugin) => plugin.origin !== "bundled"),
  ];
  for (const plugin of ordered) {
    if (
      !plugin.providerAgentUse ||
      !isPluginIncludedForManifestRead(plugin, effectiveConfig, normalizedPluginsConfig)
    ) {
      continue;
    }
    for (const [providerId, facts] of Object.entries(plugin.providerAgentUse)) {
      if (normalizeProviderId(providerId) === normalizedProvider) {
        return facts;
      }
    }
  }
  return undefined;
}

let resolvingMachineSignInProviders = false;
setRoutableProviderGuard((provider) => {
  const normalized = normalizeProviderId(provider);
  if (!normalized) {
    return false;
  }
  if (curatedProviderRoutingKinds(normalized).length > 0) {
    return true;
  }
  if (resolvingMachineSignInProviders) {
    return false;
  }
  resolvingMachineSignInProviders = true;
  try {
    return isProviderRoutableByCatalogueOrPlugin({ provider: normalized });
  } catch {
    return false;
  } finally {
    resolvingMachineSignInProviders = false;
  }
});

setMachineSignInProviderResolver(() => {
  if (resolvingMachineSignInProviders) {
    return [];
  }
  resolvingMachineSignInProviders = true;
  try {
    return resolveMachineSignInEntriesFromManifests();
  } catch {
    return [];
  } finally {
    resolvingMachineSignInProviders = false;
  }
});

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
export type ProviderRouterCapability = "wireBaseUrls" | "enrichDiscoveredModels" | "probeRouterCapabilities";

export type RouterPluginScope = {
  /** All plugin ids owning `provider` that may carry the requested router hook. */
  pluginIds: string[];
  /** Subset of `pluginIds` whose manifest origin is `"bundled"`. */
  bundledIds: string[];
  /**
   * True when `provider` is curated or owned by any bundled plugin, so core
   * forbids non-bundled plugins from hooking it.
   */
  bundledOnly: boolean;
  /**
   * Canonical bundled router provider id when an uncurated, unowned named
   * instance (`providers.db` row with `id !== type`) delegated through its
   * stored `type`. Undefined for direct provider matches.
   */
  effectiveProvider?: string;
};

function readStoredProviderTypeFailClosed(provider: string): string | undefined {
  try {
    const record = getProvider(provider);
    const rawType = typeof record?.type === "string" ? record.type.trim() : "";
    return rawType || undefined;
  } catch {
    return undefined;
  }
}

function pluginDeclaresRouterCapability(
  plugin: { providerRouter?: Record<string, Record<string, true | undefined>> },
  normalizedProvider: string,
  capability: ProviderRouterCapability,
): boolean {
  const map = plugin.providerRouter;
  if (!map) {
    return false;
  }
  for (const [providerId, caps] of Object.entries(map)) {
    if (normalizeProviderId(providerId) === normalizedProvider && caps?.[capability] === true) {
      return true;
    }
  }
  return false;
}

/**
 * Manifest-scoped lookup for router-provider hooks (`wireBaseUrls`,
 * `enrichDiscoveredModels`, `probeRouterCapabilities`):
 * - Curated providers and providers owned by any bundled plugin can ONLY be
 *   hooked by a bundled plugin declaring the matching `providerRouter` flag;
 *   non-bundled plugins are never allowed to claim them.
 * - Bundled plugins without the matching `providerRouter` flag are skipped
 *   without loading JS.
 * - Non-bundled plugins owning an uncurated, non-bundled provider stay eligible
 *   only when enabled in config.
 */
export function resolveRouterPluginScopeForCapability(params: {
  provider: string;
  capability: ProviderRouterCapability;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): RouterPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const isCurated =
    curatedProviderFileId(params.provider) !== undefined || curatedProviderFileId(normalizedProvider) !== undefined;
  const isBundledOwned = registry.plugins.some(
    (plugin) =>
      plugin.origin === "bundled" &&
      plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedProvider),
  );
  const bundledOnly = isCurated || isBundledOwned;
  const effectiveConfig = params.config !== undefined ? params.config : resolveEffectiveManifestConfig();
  const normalizedPluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);

  const matched = registry.plugins.filter((plugin) => {
    const ownsProvider = plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedProvider);
    if (!ownsProvider) {
      return false;
    }
    if (plugin.origin === "bundled") {
      return pluginDeclaresRouterCapability(plugin, normalizedProvider, params.capability);
    }
    if (bundledOnly) {
      return false;
    }
    return isPluginIncludedForManifestRead(plugin, effectiveConfig, normalizedPluginsConfig);
  });
  if (matched.length === 0) {
    // Named multi-instance router rows (e.g. a second router connection in
    // providers.db whose `id` differs from its `type`): fail closed unless
    // `provider` is neither curated nor owned by any bundled/manifest plugin
    // AND the stored `type` names a bundled plugin declaring `providerRouter`.
    if (bundledOnly) {
      return undefined;
    }
    const storedType = readStoredProviderTypeFailClosed(params.provider);
    if (!storedType) {
      return undefined;
    }
    const normalizedType = normalizeProviderId(storedType);
    if (!normalizedType || normalizedType === normalizedProvider) {
      return undefined;
    }
    const typeMatched = registry.plugins.filter(
      (plugin) =>
        plugin.origin === "bundled" &&
        plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedType) &&
        pluginDeclaresRouterCapability(plugin, normalizedType, params.capability),
    );
    if (typeMatched.length === 0) {
      return undefined;
    }
    const bundledTypeIds = [...new Set(typeMatched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
    return {
      pluginIds: bundledTypeIds,
      bundledIds: bundledTypeIds,
      bundledOnly: true,
      effectiveProvider: normalizedType,
    };
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  return { pluginIds, bundledIds, bundledOnly };
}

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
