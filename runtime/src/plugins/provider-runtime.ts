import type { AuthProfileCredential, ResolvedOAuthCredential } from "../agents/auth-profiles/types.js";
import { normalizeProviderId } from "../agents/provider-id.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  resolveBundledUsagePluginIdsForProvider,
  resolveCatalogueHookPluginIds,
  resolveMessagesForwardPluginScope,
  resolveOwningPluginIdsForProvider,
} from "./providers.js";
import { resolvePluginProviders } from "./providers.runtime.js";
import { resolvePluginCacheInputs } from "./roots.js";
import type {
  ProviderAccountLimit,
  ProviderAccountLimitContext,
  ProviderPlacementProfile,
  ProviderPlacementProfileContext,
  ProviderAuthDoctorHintContext,
  ProviderAugmentModelCatalogContext,
  ProviderBuildMissingAuthMessageContext,
  ProviderBuiltInModelSuppressionContext,
  ProviderDefaultThinkingPolicyContext,
  ProviderFetchUsageSnapshotContext,
  ProviderModernModelPolicyContext,
  ProviderPrepareExtraParamsContext,
  ProviderPrepareDynamicModelContext,
  ProviderPrepareRuntimeAuthContext,
  ProviderResolveUsageAuthContext,
  ProviderMessagesForward,
  ProviderResponsesForward,
  ProviderPlugin,
  ProviderResolveDynamicModelContext,
  ProviderRuntimeModel,
  ProviderThinkingPolicyContext,
  ProviderWrapStreamFnContext,
} from "./types.js";

function matchesProviderId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  if (!normalized) {
    return false;
  }
  if (normalizeProviderId(provider.id) === normalized) {
    return true;
  }
  return (provider.aliases ?? []).some((alias) => normalizeProviderId(alias) === normalized);
}

let cachedHookProvidersWithoutConfig = new WeakMap<NodeJS.ProcessEnv, Map<string, ProviderPlugin[]>>();
let cachedHookProvidersByConfig = new WeakMap<
  PlayerOneConfig,
  WeakMap<NodeJS.ProcessEnv, Map<string, ProviderPlugin[]>>
>();
let cachedBundledMessagesForwardConfigs = new WeakMap<PlayerOneConfig, Map<string, PlayerOneConfig>>();

function resolveHookProviderCacheBucket(params: { config?: PlayerOneConfig; env: NodeJS.ProcessEnv }) {
  if (!params.config) {
    let bucket = cachedHookProvidersWithoutConfig.get(params.env);
    if (!bucket) {
      bucket = new Map<string, ProviderPlugin[]>();
      cachedHookProvidersWithoutConfig.set(params.env, bucket);
    }
    return bucket;
  }

  let envBuckets = cachedHookProvidersByConfig.get(params.config);
  if (!envBuckets) {
    envBuckets = new WeakMap<NodeJS.ProcessEnv, Map<string, ProviderPlugin[]>>();
    cachedHookProvidersByConfig.set(params.config, envBuckets);
  }
  let bucket = envBuckets.get(params.env);
  if (!bucket) {
    bucket = new Map<string, ProviderPlugin[]>();
    envBuckets.set(params.env, bucket);
  }
  return bucket;
}

function buildHookProviderCacheKey(params: {
  workspaceDir?: string;
  onlyPluginIds?: string[];
  env?: NodeJS.ProcessEnv;
}) {
  const { roots } = resolvePluginCacheInputs({
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  return `${roots.workspace ?? ""}::${roots.global}::${roots.stock ?? ""}::${JSON.stringify(params.onlyPluginIds ?? [])}`;
}

export function clearProviderRuntimeHookCache(): void {
  cachedHookProvidersWithoutConfig = new WeakMap<NodeJS.ProcessEnv, Map<string, ProviderPlugin[]>>();
  cachedHookProvidersByConfig = new WeakMap<
    PlayerOneConfig,
    WeakMap<NodeJS.ProcessEnv, Map<string, ProviderPlugin[]>>
  >();
  cachedBundledMessagesForwardConfigs = new WeakMap<PlayerOneConfig, Map<string, PlayerOneConfig>>();
}

export function resetProviderRuntimeHookCacheForTest(): void {
  clearProviderRuntimeHookCache();
}

function resolveProviderPluginsForHooks(params: {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  onlyPluginIds?: string[];
}): ProviderPlugin[] {
  const env = params.env ?? process.env;
  const cacheBucket = resolveHookProviderCacheBucket({
    config: params.config,
    env,
  });
  const cacheKey = buildHookProviderCacheKey({
    workspaceDir: params.workspaceDir,
    onlyPluginIds: params.onlyPluginIds,
    env,
  });
  const cached = cacheBucket.get(cacheKey);
  if (cached) {
    return cached;
  }
  const resolved = resolvePluginProviders({
    ...params,
    env,
    activate: false,
    cache: false,
    bundledProviderAllowlistCompat: true,
    bundledProviderVitestCompat: true,
  });
  cacheBucket.set(cacheKey, resolved);
  return resolved;
}

function resolveProviderPluginsForCatalogHooks(params: {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin[] {
  // Only the plugins that can carry augmentModelCatalog or
  // suppressBuiltInModel: the bundled hook-only plugins and every plugin that
  // is not bundled (resolveCatalogueHookPluginIds). Unscoped, the first
  // catalogue build loaded every bundled provider plugin to ask them, one
  // synchronous stretch that held a 1-CPU tenant's boot for seconds (#824).
  // Cached per (config, env, workspace) like every hook lookup, and the scope
  // is worked out only on a miss: the catalogue asks once per row.
  const env = params.env ?? process.env;
  const cacheBucket = resolveHookProviderCacheBucket({ config: params.config, env });
  const cacheKey = `${buildHookProviderCacheKey({ workspaceDir: params.workspaceDir, env })}::catalogue-hooks`;
  const cached = cacheBucket.get(cacheKey);
  if (cached) {
    return cached;
  }
  const onlyPluginIds = resolveCatalogueHookPluginIds({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
  });
  // An empty scope would read as none, and load every plugin.
  const resolved = onlyPluginIds.length > 0 ? resolveProviderPluginsForHooks({ ...params, env, onlyPluginIds }) : [];
  cacheBucket.set(cacheKey, resolved);
  return resolved;
}

export function resolveProviderRuntimePlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  const owningPluginIds = resolveOwningPluginIdsForProvider({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!owningPluginIds || owningPluginIds.length === 0) {
    return undefined;
  }
  return resolveProviderPluginsForHooks({
    ...params,
    onlyPluginIds: owningPluginIds,
  }).find((plugin) => matchesProviderId(plugin, params.provider));
}

export function runProviderDynamicModel(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderResolveDynamicModelContext;
}): ProviderRuntimeModel | undefined {
  return resolveProviderRuntimePlugin(params)?.resolveDynamicModel?.(params.context) ?? undefined;
}

export async function prepareProviderDynamicModel(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderPrepareDynamicModelContext;
}): Promise<void> {
  await resolveProviderRuntimePlugin(params)?.prepareDynamicModel?.(params.context);
}

export function normalizeProviderResolvedModelWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: {
    config?: PlayerOneConfig;
    agentDir?: string;
    workspaceDir?: string;
    provider: string;
    modelId: string;
    model: ProviderRuntimeModel;
  };
}): ProviderRuntimeModel | undefined {
  return resolveProviderRuntimePlugin(params)?.normalizeResolvedModel?.(params.context) ?? undefined;
}

export function resolveProviderCapabilitiesWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}) {
  return resolveProviderRuntimePlugin(params)?.capabilities;
}

export function prepareProviderExtraParams(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderPrepareExtraParamsContext;
}) {
  return resolveProviderRuntimePlugin(params)?.prepareExtraParams?.(params.context) ?? undefined;
}

export function wrapProviderStreamFn(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderWrapStreamFnContext;
}) {
  return resolveProviderRuntimePlugin(params)?.wrapStreamFn?.(params.context) ?? undefined;
}

/** What the provider gave the LLM endpoint to forward a Responses request to its upstream untouched, if anything. */
export function resolveProviderResponsesForward(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderResponsesForward | undefined {
  return resolveProviderRuntimePlugin(params)?.responsesForward;
}

/**
 * Built-in provider wire shaping moved into bundled extensions (for example
 * `extensions/anthropic/messages-forward.ts`) must keep working even on
 * installs with `plugins.enabled: false` or `plugins.entries.<id>.enabled: false`.
 *
 * When the caller's config would block a bundled `messagesForward` plugin, we
 * derive (and cache by WeakMap so repeated lookups hit `cachedHookProvidersByConfig`)
 * a scoped config that re-enables only those bundled ids; `onlyPluginIds` keeps
 * the load strictly confined to them. Non-bundled plugins continue to obey the
 * operator's plugin enablement settings.
 */
function resolveBundledMessagesForwardConfig(
  config: PlayerOneConfig | undefined,
  bundledIds: readonly string[],
): PlayerOneConfig | undefined {
  const plugins = config?.plugins;
  if (!config || !plugins || bundledIds.length === 0) {
    return config;
  }
  const bundledIdSet = new Set(bundledIds);
  const disabledGlobally = plugins.enabled === false;
  const disabledByEntry = bundledIds.some((id) => plugins.entries?.[id]?.enabled === false);
  const disabledByDeny = Array.isArray(plugins.deny) && plugins.deny.some((id) => bundledIdSet.has(id));
  if (!disabledGlobally && !disabledByEntry && !disabledByDeny) {
    return config;
  }
  const cacheKey = bundledIds.toSorted().join(",");
  let byScope = cachedBundledMessagesForwardConfigs.get(config);
  if (!byScope) {
    byScope = new Map<string, PlayerOneConfig>();
    cachedBundledMessagesForwardConfigs.set(config, byScope);
  }
  const cached = byScope.get(cacheKey);
  if (cached) {
    return cached;
  }
  const nextEntries = { ...plugins.entries };
  for (const id of bundledIds) {
    nextEntries[id] = { ...nextEntries[id], enabled: true };
  }
  const nextDeny = Array.isArray(plugins.deny) ? plugins.deny.filter((id) => !bundledIdSet.has(id)) : undefined;
  const nextAllow = disabledGlobally
    ? [...bundledIds]
    : Array.isArray(plugins.allow) && plugins.allow.length > 0
      ? [...new Set([...plugins.allow, ...bundledIds])]
      : plugins.allow;
  const derived: PlayerOneConfig = {
    ...config,
    plugins: {
      ...plugins,
      enabled: true,
      ...(nextDeny !== undefined ? { deny: nextDeny } : {}),
      ...(nextAllow !== undefined ? { allow: nextAllow } : {}),
      entries: nextEntries,
      ...(disabledGlobally
        ? {
            slots: {
              ...plugins.slots,
              memory: plugins.slots?.memory ?? "none",
            },
          }
        : {}),
    },
  };
  byScope.set(cacheKey, derived);
  return derived;
}

/** What the provider gave the LLM endpoint to forward or shape an Anthropic Messages request, if anything. */
export function resolveProviderMessagesForward(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderMessagesForward | undefined {
  const scope = resolveMessagesForwardPluginScope({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!scope || scope.pluginIds.length === 0) {
    return undefined;
  }
  const disabledGlobally = params.config?.plugins?.enabled === false;
  const onlyPluginIds = disabledGlobally ? scope.bundledIds : scope.pluginIds;
  if (onlyPluginIds.length === 0) {
    return undefined;
  }
  const config = resolveBundledMessagesForwardConfig(params.config, scope.bundledIds);
  return resolveProviderPluginsForHooks({
    ...params,
    config,
    onlyPluginIds,
  }).find((plugin) => matchesProviderId(plugin, params.provider))?.messagesForward;
}

/** Whether the row's own provider vouches that the LLM endpoint may carry its sign-in to the row's upstream. */
export function resolveProviderCarriesSignIn(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  model: ProviderRuntimeModel;
}): boolean {
  return resolveProviderRuntimePlugin(params)?.carriesSignIn?.(params.model) === true;
}

export async function prepareProviderRuntimeAuth(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderPrepareRuntimeAuthContext;
}) {
  return await resolveProviderRuntimePlugin(params)?.prepareRuntimeAuth?.(params.context);
}

function resolveBundledUsageFallbackPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  const env = params.env ?? process.env;
  const bundledPluginIds = resolveBundledUsagePluginIdsForProvider({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
  });
  if (!bundledPluginIds || bundledPluginIds.length === 0) {
    return undefined;
  }

  // Keep bundled provider usage working even when plugins are switched off
  // (`plugins.enabled: false` or an individual bundled provider entry disabled),
  // without activating the plugin or loading any unrelated plugins.
  const cacheBucket = resolveHookProviderCacheBucket({
    config: params.config,
    env,
  });
  const cacheKey = `${buildHookProviderCacheKey({
    workspaceDir: params.workspaceDir,
    onlyPluginIds: bundledPluginIds,
    env,
  })}::bundled-usage`;
  let providers = cacheBucket.get(cacheKey);
  if (!providers) {
    const usageFallbackConfig: PlayerOneConfig = {
      ...params.config,
      plugins: {
        ...params.config?.plugins,
        enabled: true,
        allow: bundledPluginIds,
        deny: [],
        entries: {
          ...params.config?.plugins?.entries,
          ...Object.fromEntries(
            bundledPluginIds.map((id) => [
              id,
              {
                ...params.config?.plugins?.entries?.[id],
                enabled: true,
              },
            ]),
          ),
        },
        slots: {
          ...params.config?.plugins?.slots,
          memory: "none",
        },
      },
    };
    providers = resolvePluginProviders({
      config: usageFallbackConfig,
      workspaceDir: params.workspaceDir,
      env,
      onlyPluginIds: bundledPluginIds,
      activate: false,
      cache: false,
      bundledProviderAllowlistCompat: false,
      bundledProviderVitestCompat: false,
    });
    cacheBucket.set(cacheKey, providers);
  }
  return providers.find((plugin) => matchesProviderId(plugin, params.provider));
}

function resolveProviderUsagePlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  return resolveProviderRuntimePlugin(params) ?? resolveBundledUsageFallbackPlugin(params);
}

export async function resolveProviderUsageAuthWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderResolveUsageAuthContext;
}) {
  return await resolveProviderUsagePlugin(params)?.resolveUsageAuth?.(params.context);
}

export async function resolveProviderUsageSnapshotWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderFetchUsageSnapshotContext;
}) {
  return await resolveProviderUsagePlugin(params)?.fetchUsageSnapshot?.(params.context);
}

export function formatProviderAuthProfileApiKeyWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: AuthProfileCredential;
}) {
  return resolveProviderRuntimePlugin(params)?.formatApiKey?.(params.context);
}

export async function refreshProviderOAuthCredentialWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ResolvedOAuthCredential;
  signal?: AbortSignal;
}) {
  const plugin = resolveProviderRuntimePlugin(params);
  if (!plugin) {
    const owningPluginIds = resolveOwningPluginIdsForProvider(params);
    if (owningPluginIds && owningPluginIds.length > 0) {
      throw new Error(`OAuth provider plugin for ${params.provider} could not be loaded`);
    }
    return undefined;
  }
  return await plugin.refreshOAuth?.(params.context, params.signal);
}

export async function buildProviderAuthDoctorHintWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderAuthDoctorHintContext;
}) {
  return await resolveProviderRuntimePlugin(params)?.buildAuthDoctorHint?.(params.context);
}

/** What the provider's own plugin reads off a refusal about the account that got it; nothing when it has no reading. */
export function readProviderAccountLimitWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderAccountLimitContext;
}): ProviderAccountLimit | undefined {
  return resolveProviderRuntimePlugin(params)?.readAccountLimit?.(params.context) ?? undefined;
}

/** What the provider's own plugin says one of its accounts' plans is worth to the placer; nothing when it has no reading. */
export function readProviderPlacementProfileWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderPlacementProfileContext;
}): ProviderPlacementProfile | undefined {
  return resolveProviderRuntimePlugin(params)?.placementProfile?.(params.context) ?? undefined;
}

/** The coding harnesses whose account pools the provider's plan accounts join by themselves (its plugin's `familyHarnesses`). */
export function readProviderFamilyHarnessesWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): readonly string[] {
  return resolveProviderRuntimePlugin(params)?.familyHarnesses ?? [];
}

export function resolveProviderBinaryThinking(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderThinkingPolicyContext;
}) {
  return resolveProviderRuntimePlugin(params)?.isBinaryThinking?.(params.context);
}

export function resolveProviderXHighThinking(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderThinkingPolicyContext;
}) {
  return resolveProviderRuntimePlugin(params)?.supportsXHighThinking?.(params.context);
}

export function resolveProviderDefaultThinkingLevel(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderDefaultThinkingPolicyContext;
}) {
  return resolveProviderRuntimePlugin(params)?.resolveDefaultThinkingLevel?.(params.context);
}

export function resolveProviderModernModelRef(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderModernModelPolicyContext;
}) {
  return resolveProviderRuntimePlugin(params)?.isModernModelRef?.(params.context);
}

export function buildProviderMissingAuthMessageWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderBuildMissingAuthMessageContext;
}) {
  return resolveProviderRuntimePlugin(params)?.buildMissingAuthMessage?.(params.context) ?? undefined;
}

export function resolveProviderBuiltInModelSuppression(params: {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderBuiltInModelSuppressionContext;
}) {
  for (const plugin of resolveProviderPluginsForCatalogHooks(params)) {
    const result = plugin.suppressBuiltInModel?.(params.context);
    if (result?.suppress) {
      return result;
    }
  }
  return undefined;
}

export async function augmentModelCatalogWithProviderPlugins(params: {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderAugmentModelCatalogContext;
}) {
  const supplemental = [] as ProviderAugmentModelCatalogContext["entries"];
  for (const plugin of resolveProviderPluginsForCatalogHooks(params)) {
    const next = await plugin.augmentModelCatalog?.(params.context);
    if (!next || next.length === 0) {
      continue;
    }
    supplemental.push(...next);
  }
  return supplemental;
}
