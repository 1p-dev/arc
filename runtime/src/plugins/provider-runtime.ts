import type { AuthProfileCredential, ResolvedOAuthCredential } from "../agents/auth-profiles/types.js";
import { normalizeProviderId } from "../agents/provider-id.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  type MessagesForwardPluginScope,
  resolveAllMessagesForwardPluginScope,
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
  ProviderMessagesForwardRoute,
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
 * Single rule for bundled provider hooks that must keep working even when
 * plugins are switched off (`plugins.enabled: false`,
 * `plugins.entries.<id>.enabled: false`, or `plugins.deny` containing the
 * bundled id): today usage fetchers (#574) and `messagesForward` (A-1127-12-s2).
 *
 * Loads strictly `bundledPluginIds` (non-activating, `slots.memory: "none"`,
 * `bundledProviderAllowlistCompat: false`, `bundledProviderVitestCompat: false`),
 * cached in the caller's `(config, env)` hook bucket so repeated calls are O(1)
 * hits and unrelated or non-bundled plugins are never loaded.
 */
function resolveBundledProviderPluginsForceEnabled(params: {
  bundledPluginIds: readonly string[];
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin[] {
  if (params.bundledPluginIds.length === 0) {
    return [];
  }
  const env = params.env ?? process.env;
  const ids = [...new Set(params.bundledPluginIds)].toSorted((left, right) => left.localeCompare(right));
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
  const forceConfig: PlayerOneConfig = {
    ...params.config,
    plugins: {
      ...params.config?.plugins,
      enabled: true,
      allow: ids,
      deny: [],
      entries: {
        ...params.config?.plugins?.entries,
        ...Object.fromEntries(
          ids.map((id) => [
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

function isBundledPluginBlockedByConfig(config: PlayerOneConfig | undefined, id: string): boolean {
  const plugins = config?.plugins;
  if (!plugins) {
    return false;
  }
  if (plugins.enabled === false) {
    return true;
  }
  if (plugins.entries?.[id]?.enabled === false) {
    return true;
  }
  return Array.isArray(plugins.deny) && plugins.deny.includes(id);
}

function resolveMessagesForwardPluginsForScope(params: {
  scope: MessagesForwardPluginScope;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin[] {
  const { scope } = params;
  const disabledGlobally = params.config?.plugins?.enabled === false;
  if (disabledGlobally && scope.bundledIds.length === 0) {
    return [];
  }
  const loaded = disabledGlobally
    ? []
    : resolveProviderPluginsForHooks({
        config: params.config,
        workspaceDir: params.workspaceDir,
        env: params.env,
        onlyPluginIds: scope.pluginIds,
      });
  if (scope.bundledIds.length === 0) {
    return loaded;
  }
  const loadedIds = new Set(loaded.map((plugin) => plugin.pluginId ?? plugin.id));
  const missingBundled = scope.bundledIds.filter(
    (id) => !loadedIds.has(id) && isBundledPluginBlockedByConfig(params.config, id),
  );
  if (missingBundled.length === 0) {
    return loaded;
  }
  const forced = resolveBundledProviderPluginsForceEnabled({
    bundledPluginIds: missingBundled,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  return loaded.length === 0 ? forced : [...loaded, ...forced];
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
  const candidates = resolveMessagesForwardPluginsForScope({
    scope: allScope,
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
