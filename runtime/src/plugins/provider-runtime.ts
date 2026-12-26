import type { AuthProfileCredential, ResolvedOAuthCredential } from "../agents/auth-profiles/types.js";
import { normalizeProviderId } from "../agents/provider-id.js";
import { filterSameOriginWireBaseUrls } from "../agents/providers/router-origin-guard.js";
import type {
  EnrichedRouterModel,
  ProviderAssignRouterAccountPrefixesContext,
  ProviderDescribeUpstreamsContext,
  ProviderEnrichDiscoveredModelsContext,
  ProviderProbeRouterCapabilitiesContext,
  ProviderReadRouterManagementContext,
  RouterAccountNamingWrite,
  RouterCapabilityReport,
  RouterManagementRead,
  RouterUpstream,
} from "../agents/providers/router-provider.types.js";
import { setVirtualAccountAdapterLoader } from "../agents/providers/virtual-account-adapter.js";
import type { AgentUseProviderFacts } from "../canon/agent-use.js";
import { isMachineSignInProvider } from "../canon/machine-sign-in.js";
import { isOptionalAddonId } from "../canon/optional-addons.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import type { ModelApi } from "../config/types.models.js";
import { BUNDLED_PLUGIN_METADATA } from "./bundled-plugin-metadata.js";
import { normalizePluginId, normalizePluginsConfig, resolveEffectiveEnableState } from "./config-state.js";
import { loadPluginManifestRegistry } from "./manifest-registry.js";
import {
  type MessagesForwardPluginScope,
  type ProviderRouterCapability,
  type ProviderSignInCapability,
  type RouterPluginScope,
  type SignInPluginScope,
  resolveActiveAttachmentCompositions,
  resolveAllHarnessSignInPluginScope,
  resolveAllMessagesForwardPluginScope,
  resolveAllResponsesForwardPluginScope,
  resolveAllSignInPluginScope,
  resolveBundledUsagePluginIdsForProvider,
  resolveCatalogueHookPluginIds,
  resolveCliProjectionHarnessForProviderFromManifests,
  resolveCliProjectionPluginScope,
  resolveConnectChecksPluginScope,
  resolveHarnessSignInPluginScope,
  resolveMessagesForwardPluginScope,
  resolveMissingAuthMessagePluginScope,
  resolveOperatorSignInPluginScope,
  resolveOwningPluginScopeForProvider,
  resolveProviderAgentUseFromManifests,
  resolveProviderUsagePluginScope,
  resolveResponsesForwardPluginScope,
  resolveRouterPluginScopeForCapability,
  resolveSignInPluginScopeForCapability,
} from "./providers.js";
import { resolvePluginProviders } from "./providers.runtime.js";
import { resolvePluginCacheInputs } from "./roots.js";
import type {
  ProviderAccountIdentityResult,
  ProviderAccountLimit,
  ProviderAccountLimitContext,
  ProviderCliProjection,
  ProviderHarnessSignIn,
  ProviderPlacementProfile,
  ProviderPlacementProfileContext,
  ProviderAuthDoctorHintContext,
  ProviderAugmentModelCatalogContext,
  ProviderBuildMissingAuthMessageContext,
  ProviderBuiltInModelSuppressionContext,
  ProviderConnectionWriteValidationInput,
  ProviderCredentialValidationInput,
  ProviderCredentialValidationResult,
  ProviderDefaultThinkingPolicyContext,
  ProviderDeviceSignIn,
  ProviderFetchAccountIdentityContext,
  ProviderFetchUsageSnapshotContext,
  ProviderModernModelPolicyContext,
  ProviderPrepareExtraParamsContext,
  ProviderPrepareDynamicModelContext,
  ProviderPrepareRuntimeAuthContext,
  ProviderResolveUsageAuthContext,
  ProviderMessagesForward,
  ProviderMessagesForwardRoute,
  ProviderResponsesForward,
  ProviderPlugin,
  ProviderResolveDynamicModelContext,
  ProviderRuntimeModel,
  ProviderThinkingPolicyContext,
  ProviderWebOAuth,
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

/**
 * Providers an optional add-on attaches to, read from its committed metadata entry whether or not its folder is here.
 * On a full tree the add-on's own manifest makes the attachment, so its base provider is force-included below while
 * plugins are switched off. A public tree has no add-on folder, and without this the base would lose that, so a direct
 * request with plugins off would differ between the two trees.
 */
let optionalAddonAttachmentTargets: ReadonlySet<string> | undefined;
function isOptionalAddonAttachmentTarget(provider: string): boolean {
  optionalAddonAttachmentTargets ??= new Set(
    BUNDLED_PLUGIN_METADATA.filter((entry) => isOptionalAddonId(entry.manifest.id)).flatMap((entry) =>
      (entry.manifest.providerAttachments ?? []).map((target) => normalizeProviderId(target)),
    ),
  );
  return optionalAddonAttachmentTargets.has(normalizeProviderId(provider));
}

export function resolveProviderRuntimePlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  const owningScope = resolveOwningPluginScopeForProvider({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (owningScope && owningScope.pluginIds.length > 0) {
    // When an active operator attachment targets a bundled base provider and
    // tenant plugins are disabled (`plugins.enabled: false`, entry disabled, or
    // denied), force-include the bundled base alongside the operator attachment
    // so composition succeeds instead of orphaning the attachment. An optional add-on's attachment counts even when
    // its folder is absent, so the base keeps the same requests on a public tree.
    if (
      (owningScope.hasOperatorAttachment || isOptionalAddonAttachmentTarget(params.provider)) &&
      owningScope.bundledIds.length > 0
    ) {
      const blockedBundled = owningScope.bundledIds.filter((id) => isBundledPluginBlockedByConfig(params.config, id));
      if (blockedBundled.length > 0) {
        const forced = resolveBundledProviderPluginsForceEnabled({
          bundledPluginIds: owningScope.bundledIds,
          operatorPluginIds: owningScope.operatorIds,
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
        });
        const match = forced.find((plugin) => matchesProviderId(plugin, params.provider));
        if (match) {
          return match;
        }
      }
    }
    return resolveProviderPluginsForHooks({
      ...params,
      onlyPluginIds: owningScope.pluginIds,
    }).find((plugin) => matchesProviderId(plugin, params.provider));
  }
  // Named multi-instance router connections (`providers.db` row with `id !== type`)
  // delegate strictly to a bundled or operator router plugin matching the stored
  // `type`, failing closed when no stored row or trusted router capability exists.
  const delegatedScope =
    typeof resolveRouterPluginScopeForCapability === "function"
      ? resolveRouterPluginScopeForCapability({
          provider: params.provider,
          capability: "wireBaseUrls",
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
        })
      : undefined;
  const trustedDelegatedIds = delegatedScope
    ? [...new Set([...(delegatedScope.operatorIds ?? []), ...delegatedScope.bundledIds])].toSorted((a, b) =>
        a.localeCompare(b),
      )
    : [];
  if (!delegatedScope?.effectiveProvider || !delegatedScope.bundledOnly || trustedDelegatedIds.length === 0) {
    return undefined;
  }
  const effectiveProvider = delegatedScope.effectiveProvider;
  const trustedSet = new Set(trustedDelegatedIds);
  const loaded = resolveProviderPluginsForHooks({
    ...params,
    onlyPluginIds: trustedDelegatedIds,
  });
  return orderByProviderPrecedence(loaded, delegatedScope.operatorIds, delegatedScope.bundledIds).find(
    (plugin) => trustedSet.has(plugin.pluginId ?? plugin.id) && matchesProviderId(plugin, effectiveProvider),
  );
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

function resolveBundledRouterStreamPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  if (typeof resolveRouterPluginScopeForCapability !== "function") {
    return undefined;
  }
  const effectiveConfig = resolveEffectivePluginConfig(params.config);
  if (effectiveConfig.plugins?.enabled !== false) {
    return undefined;
  }
  const scope = resolveRouterPluginScopeForCapability({
    provider: params.provider,
    capability: "wireBaseUrls",
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!scope || scope.bundledIds.length === 0) {
    return undefined;
  }
  const allowedBundled = scope.bundledIds.filter((id) => isBundledPluginDisabledGloballyOnly(effectiveConfig, id));
  if (allowedBundled.length === 0) {
    return undefined;
  }
  const forced = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: allowedBundled,
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const bundledSet = new Set(allowedBundled);
  const targetProvider = scope.effectiveProvider ?? params.provider;
  return preferBundled(forced, allowedBundled).find(
    (plugin) => bundledSet.has(plugin.pluginId ?? plugin.id) && matchesProviderId(plugin, targetProvider),
  );
}

export function wrapProviderStreamFn(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderWrapStreamFnContext;
}) {
  const plugin = resolveProviderRuntimePlugin(params) ?? resolveBundledRouterStreamPlugin(params);
  return plugin?.wrapStreamFn?.(params.context) ?? undefined;
}

/** What the provider gave the LLM endpoint to forward a Responses request to its upstream untouched, if anything. */
export function resolveProviderResponsesForward(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderResponsesForward | undefined {
  const ownScope = resolveResponsesForwardPluginScope({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!ownScope || ownScope.pluginIds.length === 0) {
    return undefined;
  }
  return resolveMessagesForwardPluginsForScope({
    scope: ownScope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  }).find((plugin) => matchesProviderId(plugin, params.provider))?.responsesForward;
}

/**
 * Single rule for bundled provider hooks that must keep working even when
 * plugins are switched off (`plugins.enabled: false`,
 * `plugins.entries.<id>.enabled: false`, or `plugins.deny` containing the
 * bundled id): usage fetchers (#574), `messagesForward` (A-1127-12-s2), and
 * sign-in/identity/refresh (A-1127-12-s1).
 *
 * Loads strictly `bundledPluginIds` (non-activating, `slots.memory: "none"`,
 * `bundledProviderAllowlistCompat: false`, `bundledProviderVitestCompat: false`),
 * cached in the caller's `(config, env)` hook bucket so repeated calls are O(1)
 * hits and unrelated or non-bundled plugins are never loaded.
 */
function resolveBundledProviderPluginsForceEnabled(params: {
  bundledPluginIds: readonly string[];
  operatorPluginIds?: readonly string[];
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin[] {
  const operatorIds = params.operatorPluginIds ?? [];
  if (params.bundledPluginIds.length === 0 && operatorIds.length === 0) {
    return [];
  }
  const env = params.env ?? process.env;
  const ids = [...new Set([...params.bundledPluginIds, ...operatorIds])].toSorted((left, right) =>
    left.localeCompare(right),
  );
  const cacheBucket = resolveHookProviderCacheBucket({
    config: params.config,
    env,
  });
  const cacheKey = `${buildHookProviderCacheKey({
    workspaceDir: params.workspaceDir,
    onlyPluginIds: ids,
    env,
  })}::bundled-force-enabled`;
  const cached = cacheBucket.get(cacheKey);
  if (cached) {
    return cached;
  }
  const existingEntries = params.config?.plugins?.entries;
  const forceConfig: PlayerOneConfig = {
    ...params.config,
    plugins: {
      ...params.config?.plugins,
      enabled: true,
      allow: ids,
      deny: [],
      entries: {
        ...existingEntries,
        ...Object.fromEntries(
          ids.map((id) => {
            const existing = existingEntries && Object.hasOwn(existingEntries, id) ? existingEntries[id] : undefined;
            return [
              id,
              {
                ...existing,
                enabled: true,
              },
            ];
          }),
        ),
      },
      slots: {
        ...params.config?.plugins?.slots,
        memory: "none",
      },
    },
  };
  const providers = resolvePluginProviders({
    config: forceConfig,
    workspaceDir: params.workspaceDir,
    env,
    onlyPluginIds: ids,
    activate: false,
    cache: false,
    bundledProviderAllowlistCompat: false,
    bundledProviderVitestCompat: false,
  });
  cacheBucket.set(cacheKey, providers);
  return providers;
}

function resolveEffectivePluginConfig(config: PlayerOneConfig | undefined): PlayerOneConfig {
  if (config !== undefined) {
    return config;
  }
  try {
    return loadConfig();
  } catch {
    return {};
  }
}

function isBundledPluginExplicitlyDisabledOrDenied(config: PlayerOneConfig | undefined, id: string): boolean {
  const plugins = config?.plugins;
  if (!plugins) {
    return false;
  }
  const normalizedTarget = normalizePluginId(id);
  if (Array.isArray(plugins.deny) && plugins.deny.some((denied) => normalizePluginId(denied) === normalizedTarget)) {
    return true;
  }
  for (const [rawKey, entry] of Object.entries(plugins.entries ?? {})) {
    if (normalizePluginId(rawKey) === normalizedTarget && entry?.enabled === false) {
      return true;
    }
  }
  return false;
}

function isBundledPluginDisabledGloballyOnly(config: PlayerOneConfig | undefined, id: string): boolean {
  return config?.plugins?.enabled === false && !isBundledPluginExplicitlyDisabledOrDenied(config, id);
}

function isBundledPluginBlockedByConfig(config: PlayerOneConfig | undefined, id: string): boolean {
  if (!config?.plugins) {
    return false;
  }
  if (config.plugins.enabled === false) {
    return true;
  }
  return isBundledPluginExplicitlyDisabledOrDenied(config, id);
}

function resolveMessagesForwardPluginsForScope(params: {
  scope: MessagesForwardPluginScope;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin[] {
  const { scope } = params;
  const operatorIds = scope.operatorIds ?? [];
  const operatorSet = new Set(operatorIds);
  const bundledSet = new Set(scope.bundledIds);
  const otherNonBundledIds = scope.pluginIds.filter((id) => !bundledSet.has(id) && !operatorSet.has(id));

  let enabledOtherIds: string[] = [];
  let effectiveOtherConfig: PlayerOneConfig | undefined = params.config;
  if (otherNonBundledIds.length > 0) {
    // Honor disabled non-bundled plugins even on config-less paths.
    const checked = resolveEnabledNonBundledSignInIds({
      nonBundledIds: otherNonBundledIds,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    });
    enabledOtherIds = checked.enabledIds;
    effectiveOtherConfig = checked.effectiveConfig;
  }

  const disabledGlobally = params.config?.plugins?.enabled === false;
  if (disabledGlobally && scope.bundledIds.length === 0 && operatorIds.length === 0) {
    return [];
  }
  const regularRequestedIds = disabledGlobally
    ? operatorIds
    : [...new Set([...scope.bundledIds, ...operatorIds, ...enabledOtherIds])].toSorted((a, b) => a.localeCompare(b));
  const loaded =
    regularRequestedIds.length > 0 && (!disabledGlobally || scope.bundledIds.length === 0)
      ? resolveProviderPluginsForHooks({
          config: otherNonBundledIds.length > 0 && !disabledGlobally ? effectiveOtherConfig : params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
          onlyPluginIds: regularRequestedIds,
        })
      : [];
  if (scope.bundledIds.length === 0) {
    return orderByProviderPrecedence(loaded, operatorIds, scope.bundledIds);
  }
  const loadedIds = new Set(loaded.map((plugin) => plugin.pluginId ?? plugin.id));
  const missingBundled = scope.bundledIds.filter(
    (id) => !loadedIds.has(id) && isBundledPluginBlockedByConfig(params.config, id),
  );
  if (missingBundled.length === 0) {
    return orderByProviderPrecedence(loaded, operatorIds, scope.bundledIds);
  }
  const forced = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: scope.bundledIds,
    operatorPluginIds: operatorIds,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const forcedProviderIds = new Set(forced.map((plugin) => normalizeProviderId(plugin.id)));
  const combined =
    loaded.length === 0
      ? forced
      : [...forced, ...loaded.filter((plugin) => !forcedProviderIds.has(normalizeProviderId(plugin.id)))];
  return orderByProviderPrecedence(combined, operatorIds, scope.bundledIds);
}

/**
 * Warm every plugin that declares `messagesForward` off the request path during
 * gateway boot so the first Claude `/proxy/anthropic` or chat turn never waits
 * on a synchronous plugin load. Safe when plugins are switched off: the unified
 * bundled force-enable cache is warmed too.
 */
export function warmProviderMessagesForwardPlugins(
  params: {
    config?: PlayerOneConfig;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  const scope = resolveAllMessagesForwardPluginScope(params);
  if (!scope || scope.pluginIds.length === 0) {
    return;
  }
  resolveMessagesForwardPluginsForScope({ ...params, scope });
  if (params.config !== undefined) {
    resolveMessagesForwardPluginsForScope({
      workspaceDir: params.workspaceDir,
      env: params.env,
      scope,
    });
  }
}

/**
 * What a provider gave the LLM endpoint / chat path to forward or shape an
 * Anthropic Messages request, if anything.
 *
 * Resolves first by owning provider id, then — for custom provider rows on the
 * `anthropic-messages` API (such as an operator's custom Claude row carrying a
 * Claude sign-in token) — by matching `isSignInCredential` / `forwards` across
 * the plugins that declare `messagesForward`.
 */
export function resolveProviderMessagesForward(params: {
  provider: string;
  api?: string;
  model?: ProviderRuntimeModel;
  route?: ProviderMessagesForwardRoute;
  credential?: unknown;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderMessagesForward | undefined {
  const ownScope = resolveMessagesForwardPluginScope({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (ownScope && ownScope.pluginIds.length > 0) {
    const own = resolveMessagesForwardPluginsForScope({
      scope: ownScope,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    }).find((plugin) => matchesProviderId(plugin, params.provider))?.messagesForward;
    if (own) {
      return own;
    }
  }

  const api = params.api ?? params.model?.api;
  if (api !== undefined && api !== "anthropic-messages") {
    return undefined;
  }
  if (api !== "anthropic-messages" && params.credential === undefined) {
    return undefined;
  }
  const allScope = resolveAllMessagesForwardPluginScope({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!allScope || allScope.pluginIds.length === 0) {
    return undefined;
  }
  // Cross-provider `anthropic-messages` probing (for custom provider rows that
  // do not own their own hook) is limited to trusted operator extensions and
  // bundled providers so an unrelated tenant plugin cannot inspect another
  // provider's credential or hijack forwarding.
  const trustedOperatorIds = allScope.operatorIds ?? [];
  const trustedIds = [...new Set([...trustedOperatorIds, ...allScope.bundledIds])].toSorted((a, b) =>
    a.localeCompare(b),
  );
  const probeScope: MessagesForwardPluginScope =
    trustedIds.length > 0
      ? {
          pluginIds: trustedIds,
          bundledIds: allScope.bundledIds,
          ...(trustedOperatorIds.length > 0 ? { operatorIds: trustedOperatorIds } : {}),
        }
      : allScope;
  const candidates = resolveMessagesForwardPluginsForScope({
    scope: probeScope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  })
    .map((plugin) => plugin.messagesForward)
    .filter((hook): hook is ProviderMessagesForward => hook !== undefined);

  if (params.credential !== undefined) {
    const byCredential = candidates.find((hook) => hook.isSignInCredential?.(params.credential) === true); // secret-scan-ok: hook matched by credential predicate, not a secret
    if (byCredential) {
      return byCredential;
    }
  }
  if (params.model) {
    const route = params.route ?? "messages";
    return candidates.find((hook) => hook.forwards({ model: params.model!, route }) === true);
  }
  if (params.credential === undefined && api === "anthropic-messages") {
    return candidates[0];
  }
  return undefined;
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

function resolveProviderUsagePlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  const scope = resolveProviderUsagePluginScope(params);
  if (scope && scope.pluginIds.length > 0) {
    const { plugins } = resolveSignInPluginsForScope({
      scope,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    });
    const matched = plugins.find((plugin) => matchesProviderId(plugin, params.provider));
    if (matched) {
      return matched;
    }
  }
  const active = resolveProviderRuntimePlugin(params);
  if (active) {
    return active;
  }
  const bundledPluginIds = resolveBundledUsagePluginIdsForProvider({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!bundledPluginIds || bundledPluginIds.length === 0) {
    return undefined;
  }
  return resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  }).find((plugin) => matchesProviderId(plugin, params.provider));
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

/**
 * A `"router-management"` usage read: the named bundled plugin's own `fetchUsageSnapshot`, loaded alone, never the
 * composed provider an operator attachment could override. `pluginId` comes from `resolveRouterManagementUsageOwner`,
 * so the management key in `context.token` reaches only that bundled plugin's usage hook.
 */
export async function resolveRouterManagementUsageSnapshotWithPlugin(params: {
  pluginId: string;
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderFetchUsageSnapshotContext;
}) {
  const plugin = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: [params.pluginId],
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  }).find((candidate) => candidate.pluginId === params.pluginId && matchesProviderId(candidate, params.provider));
  return await plugin?.fetchUsageSnapshot?.(params.context);
}

/**
 * The declaration read (router plan v2, B-2): the named bundled plugin's own `readRouterManagement`, loaded alone like
 * the `"router-management"` usage read above, so the management key in `context.token` reaches only that bundled
 * plugin, never an operator attachment's hooks. `pluginId` comes from `resolveRouterManagementUsageOwner`.
 */
export async function readRouterManagementWithPlugin(params: {
  pluginId: string;
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderReadRouterManagementContext;
}): Promise<RouterManagementRead | undefined> {
  const plugin = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: [params.pluginId],
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  }).find((candidate) => candidate.pluginId === params.pluginId && matchesProviderId(candidate, params.provider));
  return await plugin?.readRouterManagement?.(params.context);
}

/**
 * The naming write (A-1201-12): the named bundled plugin's own `assignRouterAccountPrefixes`, loaded alone exactly as
 * `readRouterManagementWithPlugin` is, so the management key reaches only that bundled plugin.
 */
export async function assignRouterAccountPrefixesWithPlugin(params: {
  pluginId: string;
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderAssignRouterAccountPrefixesContext;
}): Promise<RouterAccountNamingWrite | undefined> {
  const plugin = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: [params.pluginId],
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  }).find((candidate) => candidate.pluginId === params.pluginId && matchesProviderId(candidate, params.provider));
  return await plugin?.assignRouterAccountPrefixes?.(params.context);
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

/**
 * Filter non-bundled plugin ids in `scope` against the operator's plugin
 * enablement config (`plugins.enabled`, `plugins.entries.<id>.enabled`,
 * `plugins.deny`, `plugins.allow`) so a non-bundled plugin the operator
 * disabled is never loaded or used — even when callers invoke refresh or
 * sign-in without passing `config`.
 */
function resolveEnabledNonBundledSignInIds(params: {
  nonBundledIds: readonly string[];
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): { enabledIds: string[]; effectiveConfig: PlayerOneConfig } {
  const effectiveConfig = resolveEffectivePluginConfig(params.config);
  const pluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);
  const registry = loadPluginManifestRegistry({
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const byId = new Map(registry.plugins.filter((p) => p.origin !== "bundled").map((p) => [p.id, p]));
  const enabledIds = params.nonBundledIds.filter((id) => {
    const manifest = byId.get(id);
    if (manifest?.operatorExtension === true) {
      return true;
    }
    if (!pluginsConfig.enabled) {
      return false;
    }
    return resolveEffectiveEnableState({
      id,
      origin: manifest?.origin ?? "global",
      config: pluginsConfig,
      rootConfig: effectiveConfig,
      enabledByDefault: manifest?.enabledByDefault,
    }).enabled;
  });
  return { enabledIds, effectiveConfig };
}

/**
 * Resolve every provider plugin in `scope` for sign-in, device flow, account
 * identity, usage, or OAuth refresh. Operator extensions and bundled plugins
 * stay active even when `plugins.enabled: false`; non-bundled tenant plugins
 * always obey `config.plugins` (loaded from disk when `params.config` is
 * omitted) and disabled ones are never loaded.
 */
function resolveSignInPluginsForScope(params: {
  scope: SignInPluginScope;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): { plugins: ProviderPlugin[]; requestedIds: string[] } {
  const { scope } = params;
  const operatorIds = scope.operatorIds ?? [];
  const operatorSet = new Set(operatorIds);
  const bundledSet = new Set(scope.bundledIds);
  const nonBundledIds = scope.pluginIds.filter((id) => !bundledSet.has(id) && !operatorSet.has(id));

  let enabledNonBundledIds: string[] = [];
  let nonBundledConfig: PlayerOneConfig | undefined = params.config;
  if (nonBundledIds.length > 0) {
    const checked = resolveEnabledNonBundledSignInIds({
      nonBundledIds,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    });
    enabledNonBundledIds = checked.enabledIds;
    nonBundledConfig = checked.effectiveConfig;
  }

  const requestedIds = [...new Set([...scope.bundledIds, ...operatorIds, ...enabledNonBundledIds])].toSorted((a, b) =>
    a.localeCompare(b),
  );
  if (requestedIds.length === 0) {
    return { plugins: [], requestedIds: [] };
  }

  const disabledGlobally = params.config?.plugins?.enabled === false;
  const loaded =
    disabledGlobally && scope.bundledIds.length > 0
      ? []
      : resolveProviderPluginsForHooks({
          config: nonBundledIds.length > 0 && !disabledGlobally ? nonBundledConfig : params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
          onlyPluginIds: disabledGlobally ? operatorIds : requestedIds,
        });
  if (scope.bundledIds.length === 0) {
    return { plugins: orderByProviderPrecedence(loaded, operatorIds, scope.bundledIds), requestedIds };
  }
  const loadedIds = new Set(loaded.map((plugin) => plugin.pluginId ?? plugin.id));
  const missingBundled = scope.bundledIds.filter(
    (id) => !loadedIds.has(id) && isBundledPluginBlockedByConfig(params.config, id),
  );
  if (missingBundled.length === 0) {
    return { plugins: orderByProviderPrecedence(loaded, operatorIds, scope.bundledIds), requestedIds };
  }
  const forced = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: scope.bundledIds,
    operatorPluginIds: operatorIds,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const forcedProviderIds = new Set(forced.map((plugin) => normalizeProviderId(plugin.id)));
  const combined =
    loaded.length === 0
      ? forced
      : [...forced, ...loaded.filter((plugin) => !forcedProviderIds.has(normalizeProviderId(plugin.id)))];
  return {
    plugins: orderByProviderPrecedence(combined, operatorIds, scope.bundledIds),
    requestedIds,
  };
}

function resolveProviderRuntimePluginForSignInCapability(params: {
  provider: string;
  capability: ProviderSignInCapability;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): { requestedIds: string[]; plugin: ProviderPlugin | undefined } {
  const scope = resolveSignInPluginScopeForCapability(params);
  if (!scope || scope.pluginIds.length === 0) {
    return { requestedIds: [], plugin: undefined };
  }
  const { plugins, requestedIds } = resolveSignInPluginsForScope({
    scope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const plugin = plugins.find((candidate) => matchesProviderId(candidate, params.provider));
  return { requestedIds, plugin };
}

/**
 * Warm bundled `messagesForward` and `providerSignIn` plugins in one combined
 * batch before the gateway marks itself ready, seeding both the active config
 * bucket and the config-less bucket (plus workspace-scoped and default-root
 * cache keys for bundled plugins). Doing both families in a single
 * `resolvePluginProviders` load avoids loading `extensions/anthropic` twice
 * and avoids running N separate plugin generations at boot.
 */
export function warmProviderBootPlugins(
  params: {
    config?: PlayerOneConfig;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  const env = params.env ?? process.env;
  const disabledGlobally = params.config?.plugins?.enabled === false;
  const mfScope = resolveAllMessagesForwardPluginScope({ ...params, env });
  const rfScope = resolveAllResponsesForwardPluginScope({ ...params, env });
  // When plugins are globally switched off (`plugins.enabled: false`), warm
  // `messagesForward`, `responsesForward`, and any trusted operator sign-in
  // extensions (including their attachment bundled bases) before `/readyz`;
  // unrelated bundled-only sign-in plugins still force-enable on demand.
  const signInScope = disabledGlobally
    ? resolveOperatorSignInPluginScope({ ...params, env })
    : resolveAllSignInPluginScope({ ...params, env });
  const attachmentCompositions = resolveActiveAttachmentCompositions({ ...params, env });

  const bundledSet = new Set<string>([
    ...(mfScope?.bundledIds ?? []),
    ...(rfScope?.bundledIds ?? []),
    ...(signInScope?.bundledIds ?? []),
  ]);
  const operatorSet = new Set<string>([
    ...(mfScope?.operatorIds ?? []),
    ...(rfScope?.operatorIds ?? []),
    ...(signInScope?.operatorIds ?? []),
  ]);
  const allBundledIds = [...bundledSet].toSorted((a, b) => a.localeCompare(b));
  const allOperatorIds = [...operatorSet].toSorted((a, b) => a.localeCompare(b));
  const rawNonBundledIds = [
    ...new Set([...(mfScope?.pluginIds ?? []), ...(rfScope?.pluginIds ?? []), ...(signInScope?.pluginIds ?? [])]),
  ]
    .filter((id) => !bundledSet.has(id) && !operatorSet.has(id))
    .toSorted((a, b) => a.localeCompare(b));

  let enabledNonBundledIds: string[] = [];
  let nonBundledConfig: PlayerOneConfig | undefined = params.config;
  if (rawNonBundledIds.length > 0) {
    const checked = resolveEnabledNonBundledSignInIds({
      nonBundledIds: rawNonBundledIds,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env,
    });
    enabledNonBundledIds = checked.enabledIds;
    nonBundledConfig = checked.effectiveConfig;
  }

  const blockedBundledSet = new Set(
    allBundledIds.filter((id) => disabledGlobally || isBundledPluginBlockedByConfig(params.config, id)),
  );
  // Keep every bundled base+attachment composition together in one load pass:
  // if either side is blocked/denied individually, force-load the whole bundled
  // composition together so composeEffectiveProviders never sees an uncomposed
  // base or an orphaned attachment.
  for (const comp of attachmentCompositions) {
    const compBundled = comp.pluginIds.filter((id) => bundledSet.has(id));
    if (compBundled.length > 1 && compBundled.some((id) => blockedBundledSet.has(id))) {
      for (const id of compBundled) {
        blockedBundledSet.add(id);
      }
    }
  }
  const activeBundledIds = disabledGlobally ? [] : allBundledIds.filter((id) => !blockedBundledSet.has(id));
  const blockedBundledIds = allBundledIds.filter((id) => blockedBundledSet.has(id));
  const activeIds = [
    ...new Set([
      ...activeBundledIds,
      ...(disabledGlobally && blockedBundledIds.length > 0 ? [] : allOperatorIds),
      ...enabledNonBundledIds,
    ]),
  ].toSorted((a, b) => a.localeCompare(b));

  const loadedActive =
    activeIds.length > 0
      ? resolveProviderPluginsForHooks({
          config: rawNonBundledIds.length > 0 && !disabledGlobally ? nonBundledConfig : params.config,
          workspaceDir: params.workspaceDir,
          env,
          onlyPluginIds: activeIds,
        })
      : [];
  const loadedBlocked =
    blockedBundledIds.length > 0
      ? resolveBundledProviderPluginsForceEnabled({
          bundledPluginIds: blockedBundledIds,
          operatorPluginIds: allOperatorIds,
          config: params.config,
          workspaceDir: params.workspaceDir,
          env,
        })
      : [];

  const byPluginId = new Map<string, ProviderPlugin[]>();
  const addByPluginId = (key: string, plugin: ProviderPlugin) => {
    const list = byPluginId.get(key);
    if (list) {
      if (!list.includes(plugin)) {
        list.push(plugin);
      }
    } else {
      byPluginId.set(key, [plugin]);
    }
  };
  for (const plugin of [...loadedActive, ...loadedBlocked]) {
    const ownerKey = plugin.pluginId ?? plugin.id;
    addByPluginId(ownerKey, plugin);
    const normalizedProvider = normalizeProviderId(plugin.id);
    for (const comp of attachmentCompositions) {
      if (comp.providerId === normalizedProvider) {
        for (const attachmentId of comp.attachmentPluginIds) {
          addByPluginId(attachmentId, plugin);
        }
      }
    }
  }
  const collect = (ids: readonly string[]): ProviderPlugin[] => {
    const seen = new Set<ProviderPlugin>();
    const out: ProviderPlugin[] = [];
    for (const id of ids) {
      for (const plugin of byPluginId.get(id) ?? []) {
        if (!seen.has(plugin)) {
          seen.add(plugin);
          out.push(plugin);
        }
      }
    }
    return out;
  };

  const workspaceDirs: Array<string | undefined> =
    params.workspaceDir !== undefined ? [params.workspaceDir, undefined] : [undefined];
  const cfgBucket = resolveHookProviderCacheBucket({ config: params.config, env });
  const noCfgBucket =
    params.config !== undefined ? resolveHookProviderCacheBucket({ config: undefined, env }) : undefined;

  const seed = (bucket: Map<string, ProviderPlugin[]>, key: string, value: ProviderPlugin[]) => {
    if (!bucket.has(key)) {
      bucket.set(key, value);
    }
  };

  const seedForwardScope = (wsDir: string | undefined, scope: MessagesForwardPluginScope | undefined) => {
    if (!scope || scope.pluginIds.length === 0) {
      return;
    }
    const scopeOperatorIds = scope.operatorIds ?? [];
    const scopeOnlyTrusted = scope.pluginIds.every((id) => bundledSet.has(id) || operatorSet.has(id));
    if (!disabledGlobally) {
      const scopeKey = buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: scope.pluginIds, env });
      const scopeRegular = collect(scope.pluginIds.filter((id) => activeIds.includes(id)));
      if (scopeOnlyTrusted || wsDir === params.workspaceDir) {
        seed(cfgBucket, scopeKey, scopeRegular);
      }
    }
    const scopeBlocked = scope.bundledIds
      .filter((id) => disabledGlobally || isBundledPluginBlockedByConfig(params.config, id))
      .toSorted((a, b) => a.localeCompare(b));
    if (scopeBlocked.length > 0) {
      const scopeForcedIds = [...new Set([...scope.bundledIds, ...scopeOperatorIds])].toSorted((a, b) =>
        a.localeCompare(b),
      );
      const scopeForcedKey = `${buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: scopeForcedIds, env })}::bundled-force-enabled`;
      seed(cfgBucket, scopeForcedKey, collect(scopeForcedIds));
    }
    if (noCfgBucket && scopeOnlyTrusted) {
      const scopeNoCfgKey = buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: scope.pluginIds, env });
      seed(noCfgBucket, scopeNoCfgKey, collect(scope.pluginIds));
    }
  };

  for (const wsDir of workspaceDirs) {
    for (const id of activeBundledIds) {
      const plugins = byPluginId.get(id) ?? [];
      const key = buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: [id], env });
      seed(cfgBucket, key, plugins);
      if (noCfgBucket) {
        seed(noCfgBucket, key, plugins);
      }
    }
    for (const id of blockedBundledIds) {
      const plugins = byPluginId.get(id) ?? [];
      const regularKey = buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: [id], env });
      const forcedKey = `${regularKey}::bundled-force-enabled`;
      seed(cfgBucket, forcedKey, plugins);
      if (noCfgBucket) {
        seed(noCfgBucket, regularKey, plugins);
      }
    }
    seedForwardScope(wsDir, mfScope);
    seedForwardScope(wsDir, rfScope);
    for (const id of allOperatorIds) {
      const plugins = byPluginId.get(id) ?? [];
      const key = buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: [id], env });
      seed(cfgBucket, key, plugins);
      if (noCfgBucket) {
        seed(noCfgBucket, key, plugins);
      }
    }
    for (const comp of attachmentCompositions) {
      if (comp.pluginIds.length < 2) {
        continue;
      }
      const composedPlugins = collect(comp.pluginIds);
      if (composedPlugins.length === 0) {
        continue;
      }
      const compositeKey = buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: comp.pluginIds, env });
      const compBundledIds = comp.pluginIds.filter((id) => bundledSet.has(id));
      const compOperatorIds = comp.pluginIds.filter((id) => operatorSet.has(id));
      const compBlocked = compBundledIds.filter(
        (id) => disabledGlobally || isBundledPluginBlockedByConfig(params.config, id),
      );
      if (compBlocked.length > 0) {
        const forcedIds = [...new Set([...compBundledIds, ...compOperatorIds])].toSorted((a, b) => a.localeCompare(b));
        const forcedKey = `${buildHookProviderCacheKey({ workspaceDir: wsDir, onlyPluginIds: forcedIds, env })}::bundled-force-enabled`;
        seed(cfgBucket, forcedKey, composedPlugins);
      } else {
        seed(cfgBucket, compositeKey, composedPlugins);
      }
      if (noCfgBucket) {
        seed(noCfgBucket, compositeKey, composedPlugins);
      }
    }
  }
  for (const id of enabledNonBundledIds) {
    const key = buildHookProviderCacheKey({
      workspaceDir: params.workspaceDir,
      onlyPluginIds: [id],
      env,
    });
    seed(cfgBucket, key, byPluginId.get(id) ?? []);
  }
}

function normalizeCliProjections(projection: ProviderPlugin["cliProjection"]): readonly ProviderCliProjection[] {
  if (!projection) {
    return [];
  }
  return Array.isArray(projection) ? projection : [projection as ProviderCliProjection];
}

function orderByProviderPrecedence<T extends { pluginId?: string; id: string }>(
  plugins: readonly T[],
  operatorIds: readonly string[] | undefined,
  bundledIds: readonly string[],
): T[] {
  const operator = new Set(operatorIds ?? []);
  const bundled = new Set(bundledIds);
  const operatorPlugins: T[] = [];
  const bundledPlugins: T[] = [];
  const otherPlugins: T[] = [];
  for (const plugin of plugins) {
    const key = plugin.pluginId ?? plugin.id;
    if (operator.has(key)) {
      operatorPlugins.push(plugin);
    } else if (bundled.has(key)) {
      bundledPlugins.push(plugin);
    } else {
      otherPlugins.push(plugin);
    }
  }
  return [...operatorPlugins, ...bundledPlugins, ...otherPlugins];
}

function preferBundled<T extends { pluginId?: string; id: string }>(
  plugins: readonly T[],
  bundledIds: readonly string[],
): T[] {
  return orderByProviderPrecedence(plugins, undefined, bundledIds);
}

/**
 * Resolve the extension-registered `harnessSignIn` hook for `harness`.
 * Manifest-scoped: bundled plugins without `providerSignIn[*].harnessSignIn === harness`
 * are never loaded; operator extensions and bundled plugins win for harnesses they own
 * and stay active under `plugins.enabled: false`; disabled non-bundled plugins are never loaded.
 */
export function resolveProviderHarnessSignInWithPlugin(params: {
  harness: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): { provider: string; harnessSignIn: ProviderHarnessSignIn } | undefined {
  const target = params.harness.trim().toLowerCase();
  if (!target) {
    return undefined;
  }
  const scope = resolveHarnessSignInPluginScope({ ...params, harness: target });
  if (!scope || scope.pluginIds.length === 0) {
    return undefined;
  }
  const { plugins } = resolveSignInPluginsForScope({
    scope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  for (const plugin of orderByProviderPrecedence(plugins, scope.operatorIds, scope.bundledIds)) {
    const hook = plugin.harnessSignIn;
    if (hook && hook.harness.trim().toLowerCase() === target && isMachineSignInProvider(plugin.id)) {
      return { provider: plugin.id, harnessSignIn: hook };
    }
  }
  return undefined;
}

/**
 * Resolve every extension-registered `harnessSignIn` hook, deduplicated by
 * harness id (operator extensions and bundled extensions win for harnesses they own).
 */
export function resolveAllProviderHarnessSignInsWithPlugin(
  params: {
    config?: PlayerOneConfig;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Array<{ provider: string; harnessSignIn: ProviderHarnessSignIn }> {
  const scope = resolveAllHarnessSignInPluginScope(params);
  if (!scope || scope.pluginIds.length === 0) {
    return [];
  }
  const { plugins } = resolveSignInPluginsForScope({
    scope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const seen = new Set<string>();
  const resolved: Array<{ provider: string; harnessSignIn: ProviderHarnessSignIn }> = [];
  for (const plugin of orderByProviderPrecedence(plugins, scope.operatorIds, scope.bundledIds)) {
    const hook = plugin.harnessSignIn;
    const key = hook?.harness.trim().toLowerCase();
    if (!hook || !key || seen.has(key) || !isMachineSignInProvider(plugin.id)) {
      continue;
    }
    seen.add(key);
    resolved.push({ provider: plugin.id, harnessSignIn: hook });
  }
  return resolved;
}

/**
 * Resolve the extension-registered `cliProjection` hook for `harness`.
 * Operator packs targeting the owning provider and bundled providers win for
 * harnesses they own (e.g. `claude`, `codex`) and stay active under
 * `plugins.enabled: false`; disabled non-bundled plugins are never loaded.
 */
export function resolveProviderCliProjectionWithPlugin(params: {
  harness: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): { provider: string; projection: ProviderCliProjection } | undefined {
  const target = params.harness.trim().toLowerCase();
  if (!target) {
    return undefined;
  }
  const scope = resolveCliProjectionPluginScope({ ...params, harness: target });
  if (!scope || scope.pluginIds.length === 0) {
    return undefined;
  }
  const { plugins } = resolveSignInPluginsForScope({
    scope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  for (const plugin of orderByProviderPrecedence(plugins, scope.operatorIds, scope.bundledIds)) {
    const match = normalizeCliProjections(plugin.cliProjection).find(
      (entry) => entry.harness.trim().toLowerCase() === target,
    );
    if (match) {
      return { provider: plugin.id, projection: match };
    }
  }
  return undefined;
}

/**
 * Resolve the CLI projection harness id for `provider` (used after OAuth refresh).
 * Answered from manifests with zero JS load for bundled plugins (which win for
 * providers they own); enabled non-bundled plugins fall back to their registration.
 */
export function resolveProviderCliProjectionHarnessForProviderWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  const normalized = normalizeProviderId(params.provider);
  if (!normalized) {
    return undefined;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matching = registry.plugins.filter((plugin) =>
    plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalized),
  );
  if (matching.length === 0) {
    return undefined;
  }
  const fromManifest = resolveCliProjectionHarnessForProviderFromManifests(params);
  if (matching.some((plugin) => plugin.origin === "bundled")) {
    return fromManifest;
  }
  if (fromManifest) {
    return fromManifest;
  }
  const nonBundledIds = [
    ...new Set(matching.filter((plugin) => plugin.origin !== "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  const { enabledIds } = resolveEnabledNonBundledSignInIds({
    nonBundledIds,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (enabledIds.length === 0) {
    return undefined;
  }
  const { plugins } = resolveSignInPluginsForScope({
    scope: { pluginIds: enabledIds, bundledIds: [] },
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  for (const plugin of plugins) {
    if (!matchesProviderId(plugin, normalized)) {
      continue;
    }
    const first = normalizeCliProjections(plugin.cliProjection)[0]?.harness.trim().toLowerCase();
    if (first) {
      return first;
    }
  }
  return undefined;
}

/**
 * Resolve extension-supplied "Let my agents use it" switch defaults/notes for
 * `provider`. Answered from `providerAgentUse` manifests with zero JS load for
 * bundled providers (which win for providers they own); enabled non-bundled
 * providers fall back to their plugin's `agentUseSwitch ?? harnessSignIn.agentUseSwitch`.
 */
export function resolveProviderAgentUseSwitchWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): AgentUseProviderFacts | undefined {
  const normalized = normalizeProviderId(params.provider);
  if (!normalized) {
    return undefined;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matching = registry.plugins.filter((plugin) =>
    plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalized),
  );
  if (matching.length === 0) {
    return undefined;
  }
  const fromManifest = resolveProviderAgentUseFromManifests(params);
  if (matching.some((plugin) => plugin.origin === "bundled")) {
    return fromManifest;
  }
  if (fromManifest) {
    return fromManifest;
  }
  const nonBundledIds = [
    ...new Set(matching.filter((plugin) => plugin.origin !== "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  const { enabledIds } = resolveEnabledNonBundledSignInIds({
    nonBundledIds,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (enabledIds.length === 0) {
    return undefined;
  }
  const { plugins } = resolveSignInPluginsForScope({
    scope: { pluginIds: enabledIds, bundledIds: [] },
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  for (const plugin of plugins) {
    if (!matchesProviderId(plugin, normalized)) {
      continue;
    }
    const facts = plugin.agentUseSwitch ?? plugin.harnessSignIn?.agentUseSwitch;
    if (facts) {
      return facts;
    }
  }
  return undefined;
}

export function resolveProviderWebOAuthWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderWebOAuth | undefined {
  return resolveProviderRuntimePluginForSignInCapability({ ...params, capability: "webOAuth" }).plugin?.webOAuth;
}

export function resolveProviderDeviceSignInWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderDeviceSignIn | undefined {
  return resolveProviderRuntimePluginForSignInCapability({ ...params, capability: "deviceSignIn" }).plugin
    ?.deviceSignIn;
}

export async function fetchProviderAccountIdentityWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderFetchAccountIdentityContext;
}): Promise<ProviderAccountIdentityResult | undefined> {
  const { plugin } = resolveProviderRuntimePluginForSignInCapability({ ...params, capability: "accountIdentity" });
  return (await plugin?.fetchAccountIdentity?.(params.context)) ?? undefined;
}

/**
 * Whether `provider` supports `fetchAccountIdentity`.
 *
 * For bundled plugins, answered from `providerSignIn[provider].accountIdentity`
 * in `1p.plugin.json` so `onboard.status` backfill never cold-loads plugins
 * that do not implement account identity lookup. Non-bundled (external/override)
 * plugins fall back to checking the loaded plugin's hook directly (respecting
 * operator enablement config).
 */
export function providerSupportsAccountIdentityWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const normalized = normalizeProviderId(params.provider);
  if (!normalized) {
    return false;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const matching = registry.plugins.filter(
    (plugin) =>
      plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalized) ||
      ((plugin.operatorExtension === true || plugin.origin === "bundled") &&
        (plugin.providerAttachments ?? []).some((providerId) => normalizeProviderId(providerId) === normalized)),
  );
  if (matching.length === 0) {
    return false;
  }
  if (matching.every((plugin) => plugin.origin === "bundled" || plugin.operatorExtension === true)) {
    const scope = resolveSignInPluginScopeForCapability({ ...params, capability: "accountIdentity" });
    return Boolean(scope && scope.pluginIds.length > 0);
  }
  return Boolean(
    resolveProviderRuntimePluginForSignInCapability({ ...params, capability: "accountIdentity" }).plugin
      ?.fetchAccountIdentity,
  );
}

export async function refreshProviderOAuthCredentialWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ResolvedOAuthCredential;
  signal?: AbortSignal;
}) {
  const { requestedIds, plugin } = resolveProviderRuntimePluginForSignInCapability({
    ...params,
    capability: "refreshOAuth",
  });
  if (!plugin) {
    if (requestedIds.length > 0) {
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
  const scope = resolveMissingAuthMessagePluginScope({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!scope || scope.pluginIds.length === 0) {
    return undefined;
  }
  return (
    resolveMessagesForwardPluginsForScope({
      scope,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    })
      .find((plugin) => matchesProviderId(plugin, params.provider))
      ?.buildMissingAuthMessage?.(params.context) ?? undefined
  );
}

export function validateProviderConnectionWriteWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  write: ProviderConnectionWriteValidationInput;
}): string | undefined {
  const scope = resolveConnectChecksPluginScope({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!scope || scope.pluginIds.length === 0) {
    return undefined;
  }
  return (
    resolveMessagesForwardPluginsForScope({
      scope,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    })
      .find((plugin) => matchesProviderId(plugin, params.provider))
      ?.validateConnectionWrite?.(params.write) ?? undefined
  );
}

export async function validateProviderCredentialWithPlugin(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  input: ProviderCredentialValidationInput;
}): Promise<{ handled: boolean; result?: void | ProviderCredentialValidationResult }> {
  const scope = resolveConnectChecksPluginScope({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  if (!scope || scope.pluginIds.length === 0) {
    return { handled: false };
  }
  const hook = resolveMessagesForwardPluginsForScope({
    scope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  }).find((plugin) => matchesProviderId(plugin, params.provider))?.validateCredential;
  if (!hook) {
    return { handled: false };
  }
  const result = await hook(params.input);
  return { handled: true, result };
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

function resolveRouterPluginsForScope(params: {
  scope: RouterPluginScope;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin[] {
  const { scope } = params;
  const operatorIds = scope.operatorIds ?? [];
  const trustedIds = [...new Set([...operatorIds, ...scope.bundledIds])].toSorted((a, b) => a.localeCompare(b));
  const scopedPluginIds = scope.bundledOnly ? trustedIds : scope.pluginIds;
  if (scopedPluginIds.length === 0) {
    return [];
  }
  const effectiveConfig = resolveEffectivePluginConfig(params.config);
  const disabledGlobally = effectiveConfig.plugins?.enabled === false;
  if (disabledGlobally && scope.bundledIds.length === 0 && operatorIds.length === 0) {
    return [];
  }
  const regularRequestedIds = disabledGlobally ? operatorIds : scopedPluginIds;
  const loaded =
    regularRequestedIds.length > 0
      ? resolveProviderPluginsForHooks({
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
          onlyPluginIds: regularRequestedIds,
        })
      : [];
  if (scope.bundledIds.length === 0) {
    return orderByProviderPrecedence(loaded, operatorIds, scope.bundledIds);
  }
  const loadedIds = new Set(loaded.map((plugin) => plugin.pluginId ?? plugin.id));
  // Bundled router hooks stay active under global `plugins.enabled: false`,
  // without widening activation or overriding an explicit `plugins.deny` or
  // `plugins.entries.<id>.enabled: false`.
  const missingBundled = scope.bundledIds.filter(
    (id) => !loadedIds.has(id) && isBundledPluginDisabledGloballyOnly(effectiveConfig, id),
  );
  if (missingBundled.length === 0) {
    return orderByProviderPrecedence(loaded, operatorIds, scope.bundledIds);
  }
  const forced = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: missingBundled,
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const combined = loaded.length === 0 ? forced : [...loaded, ...forced];
  return orderByProviderPrecedence(combined, operatorIds, scope.bundledIds);
}

function resolveRouterProviderPlugin(params: {
  provider: string;
  capability: ProviderRouterCapability;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  const scope = resolveRouterPluginScopeForCapability(params);
  if (!scope || scope.pluginIds.length === 0) {
    return undefined;
  }
  const plugins = resolveRouterPluginsForScope({
    scope,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const trustedSet = new Set([...(scope.operatorIds ?? []), ...scope.bundledIds]);
  const targetProvider = scope.effectiveProvider ?? params.provider;
  return orderByProviderPrecedence(plugins, scope.operatorIds, scope.bundledIds).find((plugin) => {
    if (!matchesProviderId(plugin, targetProvider)) {
      return false;
    }
    if (scope.bundledOnly && !trustedSet.has(plugin.pluginId ?? plugin.id)) {
      return false;
    }
    return true;
  });
}

export function resolveProviderWireBaseUrls(params: {
  provider: string;
  baseUrl: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): Partial<Record<ModelApi, string>> | undefined {
  const plugin = resolveRouterProviderPlugin({ ...params, capability: "wireBaseUrls" });
  const raw = plugin?.wireBaseUrls?.(params.baseUrl);
  return filterSameOriginWireBaseUrls(params.baseUrl, raw);
}

export function enrichProviderDiscoveredModels(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderEnrichDiscoveredModelsContext;
}): EnrichedRouterModel[] | undefined {
  const plugin = resolveRouterProviderPlugin({ ...params, capability: "enrichDiscoveredModels" });
  return plugin?.enrichDiscoveredModels?.(params.context) ?? undefined;
}

/**
 * The router's own declaration of what is behind it (`describeUpstreams`), raw:
 * callers sanitise it through `sanitizeRouterUpstreams` before anyone reads it.
 */
export function describeProviderRouterUpstreams(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderDescribeUpstreamsContext;
}): RouterUpstream[] | undefined {
  const plugin = resolveRouterProviderPlugin({ ...params, capability: "describeUpstreams" });
  return plugin?.describeUpstreams?.(params.context) ?? undefined;
}

export async function probeProviderRouterCapabilities(params: {
  provider: string;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderProbeRouterCapabilitiesContext;
}): Promise<RouterCapabilityReport | undefined> {
  const plugin = resolveRouterProviderPlugin({ ...params, capability: "probeRouterCapabilities" });
  if (!plugin?.probeRouterCapabilities) {
    return undefined;
  }
  const safeWireBaseUrls = filterSameOriginWireBaseUrls(params.context.baseUrl, params.context.wireBaseUrls);
  return (
    (await plugin.probeRouterCapabilities({
      ...params.context,
      ...(safeWireBaseUrls ? { wireBaseUrls: safeWireBaseUrls } : { wireBaseUrls: undefined }),
    })) ?? undefined
  );
}

let loadingVirtualAccountAdapter = false;
setVirtualAccountAdapterLoader((adapterId, config) => {
  if (loadingVirtualAccountAdapter) {
    return;
  }
  loadingVirtualAccountAdapter = true;
  try {
    resolveProviderRuntimePlugin({
      provider: adapterId,
      config: config as PlayerOneConfig | undefined,
    });
  } finally {
    loadingVirtualAccountAdapter = false;
  }
});
