import { normalizeProviderId } from "../agents/provider-id.js";
import { getProvider, providersStoreAvailable, readProviders } from "../agents/providers/store.js";
import type { AgentUseProviderFacts } from "../canon/agent-use.js";
import {
  isBuiltInMachineSignInProvider,
  setMachineSignInProviderResolver,
  setRoutableProviderGuard,
} from "../canon/machine-sign-in.js";
import {
  isRuntimeNativeProvider,
  setProviderExtensionInstalledStateResolver,
  type ProviderExtensionInstalledCredType,
  type ProviderExtensionInstalledState,
} from "../canon/provider-extension-installed.js";
import { curatedCatalogueRevision, curatedProviderFileId } from "../catalog/curated-models.js";
import { curatedProviderRoutingKinds } from "../catalog/provider-offers.js";
import { getConfigCacheGeneration, getConfigSourcesGeneration } from "../config/config-source-key.js";
import { getRuntimeConfigSnapshot, loadConfig, type PlayerOneConfig } from "../config/config.js";
import { setUsageProviderResolver } from "../infra/provider-usage.shared.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { ownsConnectableProviderType } from "./catalogue-hook-providers.js";
import {
  hasExplicitPluginConfig,
  normalizePluginsConfig,
  type NormalizedPluginsConfig,
  resolveEffectiveEnableState,
} from "./config-state.js";
import type { PluginLoadOptions } from "./loader.js";
import {
  hasExtensionsDirReadError,
  loadPluginManifestRegistry,
  type PluginManifestRecord,
  type PluginManifestRegistry,
} from "./manifest-registry.js";
import type { OperatorExtensionSet } from "./operator-extensions/load.js";
import {
  ensureOperatorPluginRegistrations,
  filterManifestRecordByOperatorRegistration,
  getOperatorPluginRegistrationGeneration,
  getRecordedOperatorPluginRegistration,
  pluginDeclaresProviderManifestContributions,
} from "./operator-extensions/registration-state.js";
import { getOperatorExtensions } from "./operator-extensions/state.js";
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
        (plugin.providers.length > 0 || (plugin.providerAttachments?.length ?? 0) > 0) &&
        (!onlyPluginIdSet || onlyPluginIdSet.has(plugin.id)),
    )
    .map((plugin) => plugin.id)
    .toSorted((left, right) => left.localeCompare(right));
}

export const __testing = {
  resolveBundledProviderCompatPluginIds,
  withBundledProviderVitestCompat,
} as const;

function pluginOwnsProvider(plugin: PluginManifestRecord, normalizedProvider: string): boolean {
  return plugin.providers.some((providerId) => normalizeProviderId(providerId) === normalizedProvider);
}

function pluginAttachesProvider(plugin: PluginManifestRecord, normalizedProvider: string): boolean {
  return (
    (plugin.operatorExtension === true || plugin.origin === "bundled") &&
    (plugin.providerAttachments ?? []).some((providerId) => normalizeProviderId(providerId) === normalizedProvider)
  );
}

function pluginReplacesProvider(plugin: PluginManifestRecord, normalizedProvider: string): boolean {
  return (
    plugin.operatorExtension === true &&
    pluginOwnsProvider(plugin, normalizedProvider) &&
    (plugin.providerReplaces ?? []).some((providerId) => normalizeProviderId(providerId) === normalizedProvider)
  );
}

function pluginTargetsProvider(plugin: PluginManifestRecord, normalizedProvider: string): boolean {
  return pluginOwnsProvider(plugin, normalizedProvider) || pluginAttachesProvider(plugin, normalizedProvider);
}

function orderProviderManifestRecords(plugins: readonly PluginManifestRecord[]): PluginManifestRecord[] {
  const operator: PluginManifestRecord[] = [];
  const bundled: PluginManifestRecord[] = [];
  const other: PluginManifestRecord[] = [];
  for (const plugin of plugins) {
    if (plugin.operatorExtension === true) {
      operator.push(plugin);
    } else if (plugin.origin === "bundled") {
      bundled.push(plugin);
    } else {
      other.push(plugin);
    }
  }
  return [...operator, ...bundled, ...other];
}

function resolveEffectiveManifestConfig(config?: PluginLoadOptions["config"]): PlayerOneConfig {
  if (config !== undefined) {
    return config;
  }
  // Manifest selection reads `plugins` (and channel enablement), never `models.providers`.
  // Reading the pinned runtime config snapshot directly avoids running `applyProvidersOverlay`
  // (`readProviders()` SQLite query) on every cached `isProviderExtensionInstalled` lookup.
  const snapshot = typeof getRuntimeConfigSnapshot === "function" ? getRuntimeConfigSnapshot() : null;
  if (snapshot) {
    return snapshot;
  }
  try {
    return loadConfig();
  } catch {
    return {};
  }
}

export function isPluginIncludedForManifestRead(
  plugin: PluginManifestRecord,
  effectiveConfig: PlayerOneConfig,
  normalizedPluginsConfig: NormalizedPluginsConfig,
): boolean {
  if (plugin.operatorExtension === true) {
    return true;
  }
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
    enabledByDefault: plugin.enabledByDefault,
  }).enabled;
}

type ActiveProviderManifestSelection = {
  registry: PluginManifestRegistry;
  effectiveConfig: PlayerOneConfig;
  normalizedPluginsConfig: NormalizedPluginsConfig;
  orderedActive: PluginManifestRecord[];
  /** Unfiltered active manifests before narrowing operator packs to runtime registrations (for fail-closed security guards). */
  orderedActiveDeclared: PluginManifestRecord[];
};

type CachedActiveProviderManifestsEntry = {
  manifestGen: number;
  manifestExpiresAt: number;
  operatorSet: OperatorExtensionSet;
  operatorRegistrationGen: number;
  configSourcesGen: number;
  configCacheGen: number;
  catalogueRevision: number;
  envRootsKey: string;
  /**
   * True when the entry was built from the pinned runtime config snapshot: its plugins block is keyed by
   * object reference plus `configCacheGen` (the snapshot is replaced, never mutated), with no serialisation.
   * Otherwise it is keyed by `pluginsJson`.
   */
  pinned: boolean;
  pluginsRef: PlayerOneConfig["plugins"];
  pluginsJson: string | null;
  selection: ActiveProviderManifestSelection;
  /** Per-snapshot memo for `isProviderExtensionInstalled(providerId, credType)`. */
  installedByKey: Map<string, boolean>;
};

type ActiveProviderManifestsCacheState = {
  entry: CachedActiveProviderManifestsEntry | null;
  selectionCount: number;
};

const ACTIVE_PROVIDER_MANIFESTS_CACHE_KEY = Symbol.for("player-one.plugins.active-provider-manifests-cache");

function activeProviderManifestsCache(): ActiveProviderManifestsCacheState {
  return resolveGlobalSingleton<ActiveProviderManifestsCacheState>(ACTIVE_PROVIDER_MANIFESTS_CACHE_KEY, () => ({
    entry: null,
    selectionCount: 0,
  }));
}

/** Test helper: drop the active provider manifests snapshot cache and reset its selection counter. */
export function clearActiveProviderManifestsCacheForTests(): void {
  const cache = activeProviderManifestsCache();
  cache.entry = null;
  cache.selectionCount = 0;
}

/** Test helper: count uncached active provider manifest selections performed. */
export function getActiveProviderManifestSelectionCountForTests(): number {
  return activeProviderManifestsCache().selectionCount;
}

function isPluginManifestCacheEnabledForEnv(env: NodeJS.ProcessEnv): boolean {
  if (env.PLAYER_ONE_DISABLE_PLUGIN_MANIFEST_CACHE?.trim()) {
    return false;
  }
  const raw = env.PLAYER_ONE_PLUGIN_MANIFEST_CACHE_MS?.trim();
  if (raw === "" || raw === "0") {
    return false;
  }
  if (!raw) {
    return true;
  }
  const parsed = Number.parseInt(raw, 10);
  return !Number.isFinite(parsed) || parsed > 0;
}

function serializePluginsConfigForCacheKey(plugins: PlayerOneConfig["plugins"]): string | null {
  if (plugins === undefined) {
    return "undefined";
  }
  try {
    return JSON.stringify(plugins);
  } catch {
    return null;
  }
}

function selectActiveProviderManifestsUncached(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  },
  effectiveConfig: PlayerOneConfig,
): ActiveProviderManifestSelection {
  activeProviderManifestsCache().selectionCount += 1;
  const normalizedPluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);
  const registry = loadPluginManifestRegistry({
    config: effectiveConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const unrecordedOperatorIds = registry.plugins
    .filter(
      (plugin) =>
        plugin.operatorExtension === true &&
        pluginDeclaresProviderManifestContributions(plugin) &&
        !getRecordedOperatorPluginRegistration(plugin.id, plugin.rootDir),
    )
    .map((plugin) => plugin.id);
  if (unrecordedOperatorIds.length > 0) {
    ensureOperatorPluginRegistrations({
      pluginIds: unrecordedOperatorIds,
      config: effectiveConfig,
      workspaceDir: params.workspaceDir,
      env: params.env,
    });
  }
  const operatorPluginIds = new Set(
    registry.plugins.filter((plugin) => plugin.operatorExtension === true).map((plugin) => plugin.id),
  );
  const orderedActiveDeclared = orderProviderManifestRecords(
    registry.plugins.filter(
      (plugin) =>
        !(plugin.origin === "bundled" && operatorPluginIds.has(plugin.id)) &&
        isPluginIncludedForManifestRead(plugin, effectiveConfig, normalizedPluginsConfig),
    ),
  );
  const orderedActive = orderedActiveDeclared.map((plugin) => {
    if (plugin.operatorExtension !== true) {
      return plugin;
    }
    const registration = getRecordedOperatorPluginRegistration(plugin.id, plugin.rootDir);
    return registration ? filterManifestRecordByOperatorRegistration(plugin, registration) : plugin;
  });
  return { registry, effectiveConfig, normalizedPluginsConfig, orderedActive, orderedActiveDeclared };
}

function resolveEnvRootsCacheKey(env: NodeJS.ProcessEnv): string {
  return `${env.PLAYER_ONE_STATE_DIR ?? ""}\0${env.PLAYER_ONE_CONFIG_DIR ?? ""}\0${env.PLAYER_ONE_CONFIG_PATH ?? ""}\0${env.PLAYER_ONE_BUNDLED_PLUGINS_DIR ?? ""}`;
}

function selectActiveProviderManifestsSnapshot(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): {
  selection: ActiveProviderManifestSelection;
  installedByKey?: Map<string, boolean>;
} {
  const effectiveConfig = resolveEffectiveManifestConfig(params.config);
  const canCache = !params.workspaceDir && !params.env && isPluginManifestCacheEnabledForEnv(process.env);
  if (!canCache) {
    return { selection: selectActiveProviderManifestsUncached(params, effectiveConfig) };
  }
  const pinned =
    params.config === undefined &&
    typeof getRuntimeConfigSnapshot === "function" &&
    effectiveConfig === getRuntimeConfigSnapshot();
  const pluginsRef = effectiveConfig.plugins;
  // A large plugins block costs more to stringify than a lookup saves, so the pinned snapshot skips it.
  const pluginsJson = pinned ? null : serializePluginsConfigForCacheKey(pluginsRef);
  if (!pinned && pluginsJson === null) {
    return { selection: selectActiveProviderManifestsUncached(params, effectiveConfig) };
  }
  const cache = activeProviderManifestsCache();
  const manifestBox = getManifestRegistryGenerationBox();
  const operatorSet = getOperatorExtensions();
  const operatorRegistrationGen = getOperatorPluginRegistrationGeneration();
  const configSourcesGen = getConfigSourcesGeneration();
  const configCacheGen = getConfigCacheGeneration();
  const catalogueRevision = curatedCatalogueRevision();
  const envRootsKey = resolveEnvRootsCacheKey(process.env);
  const now = Date.now();
  const cached = cache.entry;
  if (
    cached &&
    manifestBox.value > 0 &&
    cached.manifestGen === manifestBox.value &&
    cached.manifestExpiresAt > now &&
    cached.operatorSet === operatorSet &&
    cached.operatorRegistrationGen === operatorRegistrationGen &&
    cached.configSourcesGen === configSourcesGen &&
    cached.configCacheGen === configCacheGen &&
    cached.catalogueRevision === catalogueRevision &&
    cached.envRootsKey === envRootsKey &&
    cached.pinned === pinned &&
    (pinned ? cached.pluginsRef === pluginsRef : cached.pluginsJson === pluginsJson)
  ) {
    return { selection: cached.selection, installedByKey: cached.installedByKey };
  }

  const selection = selectActiveProviderManifestsUncached(params, effectiveConfig);
  // Read post-build manifest and operator-registration generations so lazy
  // manifest loading or `ensureOperatorPluginRegistrations` on call #1 lands
  // in the cache and call #2 hits immediately.
  const postManifestBox = getManifestRegistryGenerationBox();
  if (postManifestBox.value > 0 && postManifestBox.expiresAt > Date.now()) {
    const installedByKey = new Map<string, boolean>();
    cache.entry = {
      manifestGen: postManifestBox.value,
      manifestExpiresAt: postManifestBox.expiresAt,
      operatorSet: getOperatorExtensions(),
      operatorRegistrationGen: getOperatorPluginRegistrationGeneration(),
      configSourcesGen: getConfigSourcesGeneration(),
      configCacheGen: getConfigCacheGeneration(),
      catalogueRevision: curatedCatalogueRevision(),
      envRootsKey,
      pinned,
      pluginsRef,
      pluginsJson,
      selection,
      installedByKey,
    };
    return { selection, installedByKey };
  }
  cache.entry = null;
  return { selection };
}

function selectActiveProviderManifests(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): ActiveProviderManifestSelection {
  return selectActiveProviderManifestsSnapshot(params).selection;
}

/**
 * Active provider manifest records in precedence order (`operatorExtension` >
 * `bundled` > enabled non-bundled), with same-id bundled plugins shadowed by
 * operator extensions and operator manifests narrowed strictly to providers and
 * attachments actually registered at runtime.
 */
export function selectActiveProviderManifestRecords(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): PluginManifestRecord[] {
  return [...selectActiveProviderManifests(params).orderedActive];
}

/**
 * Active manifest records allowed to own or attach to `normalizedProvider`, in
 * strict precedence order (`operatorExtension` > `bundled` > enabled non-bundled):
 * - Disabled non-bundled plugins are excluded.
 * - An operator `providerReplaces` supersedes bundled ownership for `normalizedProvider`.
 * - A non-operator plugin with a distinct plugin id cannot claim a bundled or curated provider.
 */
function resolveEffectiveManifestPluginsForProvider(params: {
  normalizedProvider: string;
  orderedActive: readonly PluginManifestRecord[];
}): PluginManifestRecord[] {
  const { normalizedProvider, orderedActive } = params;
  const operatorReplaced = orderedActive.some((plugin) => pluginReplacesProvider(plugin, normalizedProvider));
  const bundledOwners = orderedActive.filter(
    (plugin) => plugin.origin === "bundled" && pluginOwnsProvider(plugin, normalizedProvider),
  );
  const bundledOwnerIds = new Set(bundledOwners.map((plugin) => plugin.id));
  const isBundledOrCurated = bundledOwners.length > 0 || curatedProviderFileId(normalizedProvider) !== undefined;

  return orderedActive.filter((plugin) => {
    if (plugin.operatorExtension === true) {
      return pluginTargetsProvider(plugin, normalizedProvider);
    }
    if (plugin.origin === "bundled") {
      return !operatorReplaced && pluginTargetsProvider(plugin, normalizedProvider);
    }
    if (!pluginOwnsProvider(plugin, normalizedProvider)) {
      return false;
    }
    if (!isBundledOrCurated) {
      return true;
    }
    return plugin.origin === "config" && bundledOwnerIds.has(plugin.id);
  });
}

function collectAttachmentBaseBundledPlugins(params: {
  matched: readonly PluginManifestRecord[];
  orderedActive: readonly PluginManifestRecord[];
  filterProvider?: string;
}): PluginManifestRecord[] {
  const extras: PluginManifestRecord[] = [];
  const seenIds = new Set(params.matched.map((plugin) => plugin.id));
  for (const plugin of params.matched) {
    if ((plugin.operatorExtension !== true && plugin.origin !== "bundled") || !plugin.providerAttachments?.length) {
      continue;
    }
    for (const rawTarget of plugin.providerAttachments) {
      const target = normalizeProviderId(rawTarget);
      if (!target || (params.filterProvider && target !== params.filterProvider)) {
        continue;
      }
      if (params.orderedActive.some((candidate) => pluginReplacesProvider(candidate, target))) {
        continue;
      }
      for (const candidate of params.orderedActive) {
        if (candidate.origin !== "bundled" || seenIds.has(candidate.id)) {
          continue;
        }
        if (pluginOwnsProvider(candidate, target)) {
          seenIds.add(candidate.id);
          extras.push(candidate);
        }
      }
    }
  }
  return extras;
}

export type OwningProviderPluginScope = {
  pluginIds: string[];
  bundledIds: string[];
  operatorIds: string[];
  /** True when at least one trusted operator attachment targets this provider. */
  hasOperatorAttachment: boolean;
};

export function resolveOwningPluginScopeForProvider(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): OwningProviderPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }

  const { orderedActive } = selectActiveProviderManifests(params);
  const matched = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  if (matched.length === 0) {
    return undefined;
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  const operatorIds = [
    ...new Set(matched.filter((plugin) => plugin.operatorExtension === true).map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  const hasOperatorAttachment = matched.some((plugin) => pluginAttachesProvider(plugin, normalizedProvider));
  return { pluginIds, bundledIds, operatorIds, hasOperatorAttachment };
}

export function resolveOwningPluginIdsForProvider(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] | undefined {
  return resolveOwningPluginScopeForProvider(params)?.pluginIds;
}

export type ActiveAttachmentComposition = {
  providerId: string;
  basePluginIds: string[];
  attachmentPluginIds: string[];
  pluginIds: string[];
};

/**
 * Active `(base + operator attachment)` provider compositions from manifests alone,
 * so boot warmup can seed both composite scope keys and individual attachment ids.
 */
export function resolveActiveAttachmentCompositions(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): ActiveAttachmentComposition[] {
  const { orderedActive } = selectActiveProviderManifests(params);
  const targetProviders = new Set<string>();
  for (const plugin of orderedActive) {
    if ((plugin.operatorExtension !== true && plugin.origin !== "bundled") || !plugin.providerAttachments?.length) {
      continue;
    }
    for (const rawTarget of plugin.providerAttachments) {
      const normalized = normalizeProviderId(rawTarget);
      if (normalized) {
        targetProviders.add(normalized);
      }
    }
  }
  const compositions: ActiveAttachmentComposition[] = [];
  for (const providerId of [...targetProviders].toSorted((a, b) => a.localeCompare(b))) {
    const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider: providerId, orderedActive });
    const attachmentPluginIds = [
      ...new Set(effective.filter((plugin) => pluginAttachesProvider(plugin, providerId)).map((plugin) => plugin.id)),
    ].toSorted((a, b) => a.localeCompare(b));
    if (attachmentPluginIds.length === 0) {
      continue;
    }
    const basePluginIds = [
      ...new Set(effective.filter((plugin) => pluginOwnsProvider(plugin, providerId)).map((plugin) => plugin.id)),
    ].toSorted((a, b) => a.localeCompare(b));
    const pluginIds = [...new Set([...basePluginIds, ...attachmentPluginIds])].toSorted((a, b) => a.localeCompare(b));
    compositions.push({ providerId, basePluginIds, attachmentPluginIds, pluginIds });
  }
  return compositions;
}

/**
 * True when an active manifest for `provider` declares `providerCatalogWithoutAuth: true`
 * (e.g. local Ollama probe). Manifest-only, zero JS load.
 */
export function isProviderCatalogWithoutAuthFromManifests(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): boolean {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return false;
  }
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  return effective.some((plugin) => plugin.providerCatalogWithoutAuth === true);
}

/**
 * 3-state manifest-only check for whether `providerId` (and optionally a specific
 * connection mode `credType`) is backed by an active installed extension or a
 * runtime-native built-in. Returns `"unknown"` when an extensions directory could
 * not be read and no matching manifest was found, without caching a negative verdict.
 */
export function providerExtensionInstalledStateFromManifests(
  providerId: string,
  credType?: ProviderExtensionInstalledCredType,
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): ProviderExtensionInstalledState {
  const normalizedProvider = normalizeProviderId(providerId);
  if (!normalizedProvider) {
    return "not_installed";
  }
  if (isRuntimeNativeProvider(normalizedProvider)) {
    return credType === undefined || credType === "api_key" ? "installed" : "not_installed";
  }
  const { selection, installedByKey } = selectActiveProviderManifestsSnapshot(params);
  const hasDirReadError = hasExtensionsDirReadError(selection.registry.diagnostics);
  const cacheKey = credType ? `${normalizedProvider}\0${credType}` : normalizedProvider;
  const cachedVerdict = installedByKey?.get(cacheKey);
  if (cachedVerdict !== undefined) {
    return cachedVerdict ? "installed" : hasDirReadError ? "unknown" : "not_installed";
  }
  const { orderedActive } = selection;
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const recordVerdict = (verdict: boolean): ProviderExtensionInstalledState => {
    if (verdict) {
      installedByKey?.set(cacheKey, true);
      return "installed";
    }
    if (hasDirReadError) {
      return "unknown";
    }
    installedByKey?.set(cacheKey, false);
    return "not_installed";
  };
  if (effective.length === 0) {
    return recordVerdict(false);
  }
  const hasOwner = effective.some((plugin) => pluginOwnsProvider(plugin, normalizedProvider));
  if (!hasOwner) {
    return recordVerdict(false);
  }
  if (credType === undefined) {
    return recordVerdict(true);
  }
  const matchesSignIn = (predicate: (caps: ProviderSignInCapabilities | undefined) => boolean) =>
    effective.some((plugin) =>
      Object.entries(plugin.providerSignIn ?? {}).some(
        ([pid, caps]) => normalizeProviderId(pid) === normalizedProvider && predicate(caps),
      ),
    );
  const matchesAuthChoiceKind = (kind: string) =>
    effective.some((plugin) =>
      (plugin.providerAuthChoices ?? []).some(
        (choice) => normalizeProviderId(choice.provider) === normalizedProvider && choice.kind === kind,
      ),
    );
  const matchesConnectCardAuth = (auth: string) =>
    effective.some((plugin) =>
      (plugin.connectCards ?? []).some(
        (card) => (!card.provider || normalizeProviderId(card.provider) === normalizedProvider) && card.auth === auth,
      ),
    );

  if (credType === "oauth") {
    return recordVerdict(
      matchesSignIn((caps) => Boolean(caps?.webOAuth || caps?.refreshOAuth || caps?.accountIdentity)) ||
        matchesAuthChoiceKind("oauth") ||
        matchesConnectCardAuth("oauth"),
    );
  }
  if (credType === "device_code") {
    return recordVerdict(
      matchesSignIn((caps) => Boolean(caps?.deviceSignIn)) ||
        matchesAuthChoiceKind("device_code") ||
        matchesConnectCardAuth("device_code"),
    );
  }
  if (credType === "token") {
    return recordVerdict(matchesAuthChoiceKind("token") || matchesConnectCardAuth("token"));
  }
  if (credType === "machine") {
    return recordVerdict(matchesSignIn((caps) => Boolean(normalizeHarnessKey(caps?.harnessSignIn))));
  }
  // api_key: supported if explicitly declared, keyless/catalogWithoutAuth, or the owning plugin lists no auth choices.
  const anyChoicesDeclared = effective.some((plugin) =>
    (plugin.providerAuthChoices ?? []).some((choice) => normalizeProviderId(choice.provider) === normalizedProvider),
  );
  return recordVerdict(
    matchesAuthChoiceKind("api_key") ||
      matchesConnectCardAuth("api_key") ||
      effective.some((plugin) => plugin.providerCatalogWithoutAuth === true) ||
      !anyChoicesDeclared,
  );
}

/**
 * Manifest-only check for whether `providerId` (and optionally a specific
 * connection mode `credType`) is backed by an active installed extension or a
 * runtime-native built-in. Zero plugin JS is loaded.
 */
export function isProviderExtensionInstalled(
  providerId: string,
  credType?: ProviderExtensionInstalledCredType,
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): boolean {
  return providerExtensionInstalledStateFromManifests(providerId, credType, params) === "installed";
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

  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const pluginIds = effective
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

/**
 * All active plugins that may supply `resolveUsageAuth` / `fetchUsageSnapshot`
 * for `provider` (operator packs, bundled plugins, and enabled non-bundled
 * plugins), keeping any bundled base plugin in scope when an operator pack
 * attaches usage onto it so composition has base + attachment together.
 */
export function resolveProviderUsagePluginScope(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): SignInPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const matched = effective.filter((plugin) => {
    if (plugin.origin === "bundled" || plugin.operatorExtension === true) {
      return Object.keys(plugin.providerUsage ?? {}).some(
        (providerId) => normalizeProviderId(providerId) === normalizedProvider,
      );
    }
    return true;
  });
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [
    ...matched,
    ...collectAttachmentBaseBundledPlugins({ matched, orderedActive, filterProvider: normalizedProvider }),
  ];
  return buildSignInPluginScope(withBases);
}

const MANIFEST_REGISTRY_GENERATION_KEY = Symbol.for("player-one.plugins.manifest-registry-generation");

function getManifestRegistryGenerationBox(): { value: number; expiresAt: number } {
  return resolveGlobalSingleton<{ value: number; expiresAt: number }>(MANIFEST_REGISTRY_GENERATION_KEY, () => ({
    value: 0,
    expiresAt: 0,
  }));
}

function getManifestRegistryGeneration(): number {
  return getManifestRegistryGenerationBox().value;
}

type CachedUsageProviderSnapshot = {
  manifestGen: number;
  operatorSet: OperatorExtensionSet;
  operatorRegistrationGen: number;
  workspaceDir: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
  hasNonBundledUsagePlugin: boolean;
  providers: readonly string[];
  providerSet: ReadonlySet<string>;
};

let cachedDefaultUsageSnapshot: CachedUsageProviderSnapshot | undefined;
const cachedConfigUsageSnapshots = new WeakMap<object, CachedUsageProviderSnapshot>();

function resolveUsageProvidersSnapshot(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): CachedUsageProviderSnapshot | undefined {
  const manifestGen = getManifestRegistryGeneration();
  const operatorSet = getOperatorExtensions();
  const operatorRegistrationGen = getOperatorPluginRegistrationGeneration();

  // Hot-path memoisation: when no non-bundled plugin declares `providerUsage`,
  // the effective usage set depends only on bundled + operator manifests
  // (invariant to `config`), so default and config-bearing lookups both return
  // in O(1) without touching loadConfig() or manifest discovery.
  if (
    manifestGen > 0 &&
    !params.workspaceDir &&
    !params.env &&
    cachedDefaultUsageSnapshot &&
    cachedDefaultUsageSnapshot.manifestGen === manifestGen &&
    cachedDefaultUsageSnapshot.operatorSet === operatorSet &&
    cachedDefaultUsageSnapshot.operatorRegistrationGen === operatorRegistrationGen &&
    !cachedDefaultUsageSnapshot.hasNonBundledUsagePlugin
  ) {
    return cachedDefaultUsageSnapshot;
  }

  if (manifestGen > 0 && params.config && typeof params.config === "object") {
    const byConfig = cachedConfigUsageSnapshots.get(params.config);
    if (
      byConfig &&
      byConfig.manifestGen === manifestGen &&
      byConfig.operatorSet === operatorSet &&
      byConfig.operatorRegistrationGen === operatorRegistrationGen &&
      byConfig.workspaceDir === params.workspaceDir &&
      byConfig.env === params.env
    ) {
      return byConfig;
    }
  }

  const { registry, orderedActive } = selectActiveProviderManifests(params);
  if (registry.plugins.length === 0) {
    return undefined;
  }

  const hasNonBundledUsagePlugin = registry.plugins.some(
    (plugin) =>
      plugin.origin !== "bundled" &&
      plugin.operatorExtension !== true &&
      Boolean(plugin.providerUsage && Object.keys(plugin.providerUsage).length > 0),
  );

  const providers = new Set<string>();
  const checked = new Set<string>();
  for (const plugin of orderedActive) {
    if (!plugin.providerUsage) {
      continue;
    }
    for (const rawProviderId of Object.keys(plugin.providerUsage)) {
      const normalized = normalizeProviderId(rawProviderId);
      if (!normalized || checked.has(normalized)) {
        continue;
      }
      checked.add(normalized);
      const effective = resolveEffectiveManifestPluginsForProvider({
        normalizedProvider: normalized,
        orderedActive,
      });
      const hasUsage = effective.some((candidate) =>
        Object.keys(candidate.providerUsage ?? {}).some((id) => normalizeProviderId(id) === normalized),
      );
      if (hasUsage) {
        providers.add(normalized);
      }
    }
  }

  const sorted = [...providers].toSorted((a, b) => a.localeCompare(b));
  const nextGen = getManifestRegistryGeneration();
  const nextOperatorRegistrationGen = getOperatorPluginRegistrationGeneration();
  const snapshot: CachedUsageProviderSnapshot = {
    manifestGen: nextGen,
    operatorSet,
    operatorRegistrationGen: nextOperatorRegistrationGen,
    workspaceDir: params.workspaceDir,
    env: params.env,
    hasNonBundledUsagePlugin,
    providers: sorted,
    providerSet: providers,
  };

  if (nextGen > 0) {
    if (!params.workspaceDir && !params.env && !hasNonBundledUsagePlugin) {
      cachedDefaultUsageSnapshot = snapshot;
    }
    if (params.config && typeof params.config === "object") {
      cachedConfigUsageSnapshots.set(params.config, snapshot);
    }
  }

  return snapshot;
}

/**
 * Dynamic list of provider ids declaring `providerUsage` across active plugin
 * manifests (`operatorExtension` > `bundled` > enabled non-bundled), honoring
 * operator replacements and excluding disabled non-bundled plugins.
 * Returns `undefined` when no plugin registry exists so bare unit tests fall
 * back to the static seed list.
 */
export function resolveUsageProvidersFromManifests(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): string[] | undefined {
  const snapshot = resolveUsageProvidersSnapshot(params);
  return snapshot ? [...snapshot.providers] : undefined;
}

export function resolveUsageProviderLabelFromManifests(
  provider: string,
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): string | undefined {
  const normalizedProvider = normalizeProviderId(provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  for (const plugin of effective) {
    for (const [providerId, label] of Object.entries(plugin.providerLabels ?? {})) {
      if (normalizeProviderId(providerId) === normalizedProvider && label.trim()) {
        return label.trim();
      }
    }
  }
  return undefined;
}

export type ProviderSignInCapability = "webOAuth" | "deviceSignIn" | "accountIdentity" | "refreshOAuth";

export type SignInPluginScope = {
  pluginIds: string[];
  bundledIds: string[];
  /** Subset of `pluginIds` loaded from the trusted operator-extensions folder. */
  operatorIds?: string[];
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
  matched: ReadonlyArray<{ id: string; origin: PluginOrigin; operatorExtension?: true }>,
): SignInPluginScope | undefined {
  if (matched.length === 0) {
    return undefined;
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  const operatorIds = [
    ...new Set(matched.filter((plugin) => plugin.operatorExtension === true).map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  return {
    pluginIds,
    bundledIds,
    ...(operatorIds.length > 0 ? { operatorIds } : {}),
  };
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
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const matched = effective.filter((plugin) => {
    if (plugin.origin === "bundled" || plugin.operatorExtension === true) {
      return pluginDeclaresSignInCapability(plugin, normalizedProvider, params.capability);
    }
    return true;
  });
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [
    ...matched,
    ...collectAttachmentBaseBundledPlugins({ matched, orderedActive, filterProvider: normalizedProvider }),
  ];
  return buildSignInPluginScope(withBases);
}

/**
 * Every bundled or operator plugin declaring an eager `providerSignIn` capability
 * (`webOAuth`, `deviceSignIn`, `accountIdentity`, `refreshOAuth`, or
 * `cliProjection`), plus any enabled non-bundled provider plugins, used for boot warmup.
 *
 * Bundled plugins that declare ONLY Mode 2 `harnessSignIn` (for `credential.type === "machine"`
 * accounts, such as the machine-held Antigravity CLI sign-in plugin) are deliberately excluded so
 * a boot with no machine-held account for that harness never loads its JS; routed `:via:` accounts
 * on the same upstream provider route through their virtual-account adapter instead.
 */
export function resolveAllSignInPluginScope(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): SignInPluginScope | undefined {
  const { orderedActive } = selectActiveProviderManifests(params);
  const matched = orderedActive.filter(
    (plugin) =>
      ((plugin.origin === "bundled" || plugin.operatorExtension === true) &&
        Boolean(plugin.providerSignIn) &&
        Object.values(plugin.providerSignIn ?? {}).some((caps) => pluginHasEagerSignInCapability(caps))) ||
      (plugin.origin !== "bundled" && plugin.operatorExtension !== true && plugin.providers.length > 0),
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [...matched, ...collectAttachmentBaseBundledPlugins({ matched, orderedActive })];
  return buildSignInPluginScope(withBases);
}

/**
 * Trusted operator sign-in plugins (plus any bundled base required by an
 * operator attachment), used to keep operator sign-in extensions warmed at boot
 * even when tenant plugins are globally disabled (`plugins.enabled: false`).
 */
export function resolveOperatorSignInPluginScope(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): SignInPluginScope | undefined {
  const { orderedActive } = selectActiveProviderManifests(params);
  const matched = orderedActive.filter(
    (plugin) =>
      plugin.operatorExtension === true &&
      Boolean(plugin.providerSignIn) &&
      Object.values(plugin.providerSignIn ?? {}).some((caps) => pluginHasEagerSignInCapability(caps)),
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [...matched, ...collectAttachmentBaseBundledPlugins({ matched, orderedActive })];
  return buildSignInPluginScope(withBases);
}

function isStoredProviderOrStoreUnavailable(normalizedProvider: string): boolean {
  try {
    if (!providersStoreAvailable()) {
      // Fail closed: when providers.db cannot be opened, we cannot confirm the
      // operator has no custom endpoint for this provider id.
      return true;
    }
    return readProviders().some((row) => normalizeProviderId(row.id) === normalizedProvider);
  } catch {
    return true;
  }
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

function isProviderBlockedFromMachineSignIn(params: {
  provider: string;
  registry?: PluginManifestRegistry;
  effectiveConfig?: PlayerOneConfig;
  normalizedPluginsConfig?: NormalizedPluginsConfig;
}): boolean {
  const normalized = normalizeProviderId(params.provider);
  // Built-in Mode 2 machine sign-in providers remain eligible for `credential.type === "machine"`
  // manifests even when routed `:via:` accounts also exist under the same upstream provider id.
  if (!normalized || isBuiltInMachineSignInProvider(normalized)) {
    return false;
  }
  if (curatedProviderRoutingKinds(normalized).length > 0) {
    return true;
  }
  // T-b78660556c0d: an operator-defined custom endpoint in providers.db (matched
  // case-insensitively via normalizeProviderId) is routable too, and an
  // unavailable providers.db store fails closed so no plugin may claim it.
  if (isStoredProviderOrStoreUnavailable(normalized)) {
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
 * Machine-held own-sign-in entries declared in operator, bundled, or enabled plugin manifests
 * (`providerSignIn[providerId].harnessSignIn`), answered without loading JS.
 * Disabled non-bundled plugins, attachment-only declarations, and any provider routable by
 * the catalogue, providers.db (or unavailable store), or a plugin are excluded.
 */
export function resolveMachineSignInEntriesFromManifests(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): Array<{ provider: string; harness: string; pluginId: string; origin: PluginOrigin }> {
  const { registry, effectiveConfig, normalizedPluginsConfig, orderedActive } = selectActiveProviderManifests(params);
  const entries: Array<{ provider: string; harness: string; pluginId: string; origin: PluginOrigin }> = [];
  for (const plugin of orderedActive) {
    if (!plugin.providerSignIn) {
      continue;
    }
    for (const [providerId, caps] of Object.entries(plugin.providerSignIn)) {
      const harness = normalizeHarnessKey(caps?.harnessSignIn);
      const provider = normalizeProviderId(providerId);
      if (
        !provider ||
        !harness ||
        !pluginOwnsProvider(plugin, provider) ||
        isProviderBlockedFromMachineSignIn({ provider, registry, effectiveConfig, normalizedPluginsConfig })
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
  const { orderedActive } = selectActiveProviderManifests(params);
  const matched = orderedActive.filter((plugin) => {
    if (plugin.origin === "bundled" || plugin.operatorExtension === true) {
      return Object.values(plugin.providerSignIn ?? {}).some(
        (caps) => normalizeHarnessKey(caps?.harnessSignIn) === target,
      );
    }
    return plugin.providers.length > 0;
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
  const { orderedActive } = selectActiveProviderManifests(params);
  const matched = orderedActive.filter((plugin) => {
    if (plugin.origin === "bundled" || plugin.operatorExtension === true) {
      return Object.values(plugin.providerSignIn ?? {}).some((caps) =>
        Boolean(normalizeHarnessKey(caps?.harnessSignIn)),
      );
    }
    return plugin.providers.length > 0;
  });
  return buildSignInPluginScope(matched);
}

function resolveBundledCliProjectionOwnerProviders(
  orderedActive: readonly PluginManifestRecord[],
  targetHarness: string,
): Set<string> {
  const owners = new Set<string>();
  for (const plugin of orderedActive) {
    if (plugin.origin !== "bundled" || !plugin.providerSignIn) {
      continue;
    }
    for (const [providerId, caps] of Object.entries(plugin.providerSignIn)) {
      if ((caps?.cliProjection ?? []).some((entry) => normalizeHarnessKey(entry) === targetHarness)) {
        const normalized = normalizeProviderId(providerId);
        if (normalized) {
          owners.add(normalized);
        }
      }
    }
  }
  return owners;
}

/**
 * Built-in coding harness ids whose CLI projection may ONLY be supplied by
 * bundled or trusted operator extensions, never by an arbitrary tenant plugin
 * (even when the corresponding subscription extension is unmounted).
 */
const BUILT_IN_CLI_PROJECTION_HARNESSES: ReadonlySet<string> = new Set([
  "antigravity",
  "claude",
  "codex",
  "copilot",
  "gemini",
  "kimi",
  "opencode",
]);

/**
 * Plugins that may carry a `cliProjection` hook for `harness`.
 * When a bundled provider owns `harness` (e.g. `claude` -> `anthropic`,
 * `codex` -> `openai-codex`), only that provider's bundled plugin or a trusted
 * operator extension targeting that same provider may supply the projection.
 * Built-in harness ids never fall back to non-operator tenant plugins.
 */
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
  const { orderedActive } = selectActiveProviderManifests(params);
  const bundledOwnerProviders = resolveBundledCliProjectionOwnerProviders(orderedActive, target);

  const matched = orderedActive.filter((plugin) => {
    if (bundledOwnerProviders.size > 0) {
      if (plugin.operatorExtension === true) {
        return Object.entries(plugin.providerSignIn ?? {}).some(([providerId, caps]) => {
          const normalized = normalizeProviderId(providerId);
          return (
            bundledOwnerProviders.has(normalized) &&
            pluginTargetsProvider(plugin, normalized) &&
            (caps?.cliProjection ?? []).some((entry) => normalizeHarnessKey(entry) === target)
          );
        });
      }
      if (plugin.origin === "bundled") {
        return Object.entries(plugin.providerSignIn ?? {}).some(([providerId, caps]) => {
          const normalized = normalizeProviderId(providerId);
          return (
            bundledOwnerProviders.has(normalized) &&
            !orderedActive.some((candidate) => pluginReplacesProvider(candidate, normalized)) &&
            (caps?.cliProjection ?? []).some((entry) => normalizeHarnessKey(entry) === target)
          );
        });
      }
      return false;
    }
    if (plugin.origin === "bundled" || plugin.operatorExtension === true) {
      return Object.values(plugin.providerSignIn ?? {}).some((caps) =>
        (caps?.cliProjection ?? []).some((entry) => normalizeHarnessKey(entry) === target),
      );
    }
    if (BUILT_IN_CLI_PROJECTION_HARNESSES.has(target)) {
      return false;
    }
    return plugin.providers.length > 0;
  });
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [...matched, ...collectAttachmentBaseBundledPlugins({ matched, orderedActive })];
  return buildSignInPluginScope(withBases);
}

/** Every CLI-projection harness id declared in operator, bundled, or enabled plugin manifests (zero JS load). */
export function resolveCliProjectionHarnessesFromManifests(
  params: {
    config?: PluginLoadOptions["config"];
    workspaceDir?: string;
    env?: PluginLoadOptions["env"];
  } = {},
): string[] {
  const { orderedActive } = selectActiveProviderManifests(params);
  const harnesses = new Set<string>();
  for (const plugin of orderedActive) {
    const isTrusted = plugin.origin === "bundled" || plugin.operatorExtension === true;
    for (const [providerId, caps] of Object.entries(plugin.providerSignIn ?? {})) {
      const normalizedProvider = normalizeProviderId(providerId);
      if (
        plugin.origin === "bundled" &&
        normalizedProvider &&
        orderedActive.some((candidate) => pluginReplacesProvider(candidate, normalizedProvider))
      ) {
        continue;
      }
      for (const harness of caps?.cliProjection ?? []) {
        const normalized = normalizeHarnessKey(harness);
        if (!normalized) {
          continue;
        }
        if (!isTrusted && BUILT_IN_CLI_PROJECTION_HARNESSES.has(normalized)) {
          continue;
        }
        harnesses.add(normalized);
      }
    }
  }
  return [...harnesses].toSorted((a, b) => a.localeCompare(b));
}

/** First CLI-projection harness id declared in operator, bundled, or enabled manifests for `provider`, if any (zero JS load). */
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
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  for (const plugin of effective) {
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

/** Static `providerAgentUse` switch metadata for `provider` from operator, bundled, or enabled plugin manifests (zero JS load). */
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
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  for (const plugin of effective) {
    if (!plugin.providerAgentUse) {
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

/**
 * True when a manifest says only the provider's own service writes its accounts (`providerAccounts.<id>.managed`,
 * such as Player One Trial's, written only by the plan check). Read across every manifest the registry holds, enabled
 * or not, so switching the plugin off never opens the hand-made route. Every hand-made account or connection write
 * asks this and refuses: `providers.connect`, `providers.set`, the providers tool, key links, onboarding's custom
 * endpoint and `models auth`. Keyed on the manifest, never on a provider id.
 */
export function isManagedAccountsProvider(params: {
  provider: string | undefined | null;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): boolean {
  const normalizedProvider = normalizeProviderId(params.provider ?? "");
  if (!normalizedProvider) {
    return false;
  }
  const registry = loadPluginManifestRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  return registry.plugins.some((plugin) =>
    Object.entries(plugin.providerAccounts ?? {}).some(
      ([providerId, facts]) => facts.managed === true && normalizeProviderId(providerId) === normalizedProvider,
    ),
  );
}

/** The refusal every hand-made write of a managed provider's account answers with. */
export function managedAccountsRefusalMessage(label: string): string {
  return `${label} is managed for you: its accounts come only from its own service, so there is nothing to connect, add or sign in to.`;
}

let resolvingMachineSignInProviders = false;
setRoutableProviderGuard((provider) => {
  const normalized = normalizeProviderId(provider);
  if (!normalized || isBuiltInMachineSignInProvider(normalized)) {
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
    return isProviderBlockedFromMachineSignIn({ provider: normalized });
  } catch {
    return true;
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

let resolvingProviderInstalled = false;
setProviderExtensionInstalledStateResolver((providerId, credType) => {
  const nativeFallback = (): ProviderExtensionInstalledState =>
    isRuntimeNativeProvider(providerId) && (credType === undefined || credType === "api_key")
      ? "installed"
      : "not_installed";
  if (resolvingProviderInstalled) {
    return nativeFallback();
  }
  resolvingProviderInstalled = true;
  try {
    return providerExtensionInstalledStateFromManifests(providerId, credType);
  } catch {
    return "unknown";
  } finally {
    resolvingProviderInstalled = false;
  }
});

let resolvingUsageProviders = false;
setUsageProviderResolver(
  (params) => {
    if (resolvingUsageProviders) {
      return undefined;
    }
    resolvingUsageProviders = true;
    try {
      return resolveUsageProvidersSnapshot({
        config: params?.config as PluginLoadOptions["config"] | undefined,
        workspaceDir: params?.workspaceDir,
        env: params?.env,
      })?.providers;
    } catch {
      return undefined;
    } finally {
      resolvingUsageProviders = false;
    }
  },
  (provider, params) => {
    if (resolvingUsageProviders) {
      return undefined;
    }
    resolvingUsageProviders = true;
    try {
      return resolveUsageProviderLabelFromManifests(provider, {
        config: params?.config as PluginLoadOptions["config"] | undefined,
        workspaceDir: params?.workspaceDir,
        env: params?.env,
      });
    } catch {
      return undefined;
    } finally {
      resolvingUsageProviders = false;
    }
  },
  (normalizedProvider, params) => {
    if (resolvingUsageProviders) {
      return undefined;
    }
    resolvingUsageProviders = true;
    try {
      const snapshot = resolveUsageProvidersSnapshot({
        config: params?.config as PluginLoadOptions["config"] | undefined,
        workspaceDir: params?.workspaceDir,
        env: params?.env,
      });
      return snapshot ? snapshot.providerSet.has(normalizedProvider) : undefined;
    } catch {
      return undefined;
    } finally {
      resolvingUsageProviders = false;
    }
  },
);

/**
 * Static usage-meter metadata for a provider from active plugin manifests alone
 * (`operatorExtension` > `bundled` > enabled non-bundled; disabled non-bundled
 * plugins are never consulted), so usage auth enumeration and cooldown meter
 * selection never cold-load plugins.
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

  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  for (const plugin of effective) {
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

/**
 * The bundled plugin id allowed to read `provider`'s usage with the router's management key, or undefined.
 *
 * Only the effective usage owner may claim `"router-management"`, and only when it is a bundled plugin: an operator
 * pack or a tenant plugin declaring the mode (for its own provider, or over a bundled one) gets no key. The key reader
 * in `infra/provider-usage.auth.ts` also requires the provider's row to be a CLIProxyAPI router.
 */
export function resolveRouterManagementUsageOwner(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string | undefined {
  return resolveRouterManagementOwner(params)?.pluginId;
}

/** The bundled plugin that may read a router's management API, and the provider id it owns (see below). */
export type RouterManagementOwner = { pluginId: string; provider: string };

/**
 * `resolveRouterManagementUsageOwner`, also naming the provider id the owner's hooks answer for. That is the provider
 * itself, or, for a named router instance (old F8: a second CLIProxyAPI connection stored as `cliproxy-2` with type
 * `cliproxy`), its stored type. The instance falls back to its type only when its own id is neither curated nor
 * owned by any manifest, the type's owner is bundled and declares the `"router-management"` usage mode, and no
 * operator pack targets the instance or the type; anything else fails closed, as `resolveRouterPluginScopeForCapability`
 * does for the other router hooks.
 */
export function resolveRouterManagementOwner(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): RouterManagementOwner | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  // Fail-closed security guard: inspect declared operator manifests (before
  // narrowing by runtime registration) so an operator pack targeting a router
  // provider always blocks handing out the router's management key.
  const { orderedActiveDeclared } = selectActiveProviderManifests(params);
  const direct = routerManagementOwnerAmong(normalizedProvider, orderedActiveDeclared);
  if (direct !== "none") {
    return direct === "refused" ? undefined : { pluginId: direct.owner, provider: normalizedProvider };
  }
  // A named instance: its own id must belong to nobody (no manifest owns or targets it, not curated).
  const claimed =
    curatedProviderFileId(normalizedProvider) !== undefined ||
    orderedActiveDeclared.some(
      (plugin) => pluginOwnsProvider(plugin, normalizedProvider) || pluginTargetsProvider(plugin, normalizedProvider),
    );
  if (claimed) {
    return undefined;
  }
  const storedType = readStoredProviderTypeFailClosed(params.provider);
  const normalizedType = storedType ? normalizeProviderId(storedType) : undefined;
  if (!normalizedType || normalizedType === normalizedProvider) {
    return undefined;
  }
  const byType = routerManagementOwnerAmong(normalizedType, orderedActiveDeclared);
  return typeof byType === "object" ? { pluginId: byType.owner, provider: normalizedType } : undefined;
}

/**
 * The bundled owner declaring `"router-management"` usage for `normalizedProvider`; "refused" when the provider is
 * declared some other way or an operator pack touches it (fail closed); "none" when no manifest owns or targets it.
 */
type RouterManagementOwnerAnswer = { owner: string } | "refused" | "none";

function routerManagementOwnerAmong(
  normalizedProvider: string,
  orderedActive: readonly PluginManifestRecord[],
): RouterManagementOwnerAnswer {
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  // An operator pack that owns, replaces or attaches to the provider could compose its own usage hooks over the
  // bundled ones, so the key is never handed out while one does.
  if (effective.some((plugin) => plugin.operatorExtension === true)) {
    return "refused";
  }
  for (const plugin of effective) {
    const entry = Object.entries(plugin.providerUsage ?? {}).find(
      ([providerId]) => normalizeProviderId(providerId) === normalizedProvider,
    );
    if (!entry) {
      continue;
    }
    // The first manifest declaring usage is the effective owner (resolveProviderUsageMetadataFromManifests).
    return plugin.origin === "bundled" && entry[1].authMode === "router-management" ? { owner: plugin.id } : "refused";
  }
  return effective.length === 0 ? "none" : "refused";
}

export type MessagesForwardPluginScope = {
  /** All plugin ids owning or attaching to `provider` that may carry a `messagesForward` hook. */
  pluginIds: string[];
  /** Subset of `pluginIds` whose manifest origin is `"bundled"`. */
  bundledIds: string[];
  /** Subset of `pluginIds` loaded from the trusted operator-extensions folder. */
  operatorIds?: string[];
};

/**
 * The active plugins owning or attaching to `provider` that may carry a
 * `messagesForward` hook: operator packs and bundled plugins declaring
 * `providerMessagesForward: true`, plus enabled non-bundled plugins owning a
 * non-bundled/uncurated provider. Disabled non-bundled plugins are excluded.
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

  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const matched = effective.filter((plugin) =>
    plugin.origin === "bundled" || plugin.operatorExtension === true ? plugin.providerMessagesForward === true : true,
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [
    ...matched,
    ...collectAttachmentBaseBundledPlugins({ matched, orderedActive, filterProvider: normalizedProvider }),
  ];
  return buildSignInPluginScope(withBases);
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
 * Every active plugin that may carry a `messagesForward` hook: operator packs
 * and bundled plugins declaring `providerMessagesForward: true`, plus enabled
 * non-bundled provider plugins. Disabled non-bundled plugins are excluded even
 * on config-less paths.
 */
export function resolveAllMessagesForwardPluginScope(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): MessagesForwardPluginScope | undefined {
  const { orderedActive } = selectActiveProviderManifests(params);
  const matched = orderedActive.filter(
    (plugin) =>
      ((plugin.origin === "bundled" || plugin.operatorExtension === true) && plugin.providerMessagesForward === true) ||
      (plugin.origin !== "bundled" && plugin.operatorExtension !== true && plugin.providers.length > 0),
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [...matched, ...collectAttachmentBaseBundledPlugins({ matched, orderedActive })];
  return buildSignInPluginScope(withBases);
}

/**
 * The active plugins owning or attaching to `provider` that may carry a
 * `responsesForward` hook: operator packs and bundled plugins declaring
 * `providerResponsesForward: true`, plus enabled non-bundled plugins owning a
 * non-bundled/uncurated provider. Disabled non-bundled plugins are excluded.
 */
export function resolveResponsesForwardPluginScope(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): MessagesForwardPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }

  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const matched = effective.filter((plugin) =>
    plugin.origin === "bundled" || plugin.operatorExtension === true ? plugin.providerResponsesForward === true : true,
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [
    ...matched,
    ...collectAttachmentBaseBundledPlugins({ matched, orderedActive, filterProvider: normalizedProvider }),
  ];
  return buildSignInPluginScope(withBases);
}

/**
 * Every active plugin that may carry a `responsesForward` hook: operator packs
 * and bundled plugins declaring `providerResponsesForward: true`, plus enabled
 * non-bundled provider plugins. Used for boot warmup.
 */
export function resolveAllResponsesForwardPluginScope(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): MessagesForwardPluginScope | undefined {
  const { orderedActive } = selectActiveProviderManifests(params);
  const matched = orderedActive.filter(
    (plugin) =>
      ((plugin.origin === "bundled" || plugin.operatorExtension === true) &&
        plugin.providerResponsesForward === true) ||
      (plugin.origin !== "bundled" && plugin.operatorExtension !== true && plugin.providers.length > 0),
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [...matched, ...collectAttachmentBaseBundledPlugins({ matched, orderedActive })];
  return buildSignInPluginScope(withBases);
}

/**
 * Manifest-gated scope for `buildMissingAuthMessage` (`T-1204`): bundled and
 * operator plugins without `providerMissingAuthMessage: true` are skipped
 * without loading JS.
 */
export function resolveMissingAuthMessagePluginScope(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): SignInPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const matched = effective.filter((plugin) =>
    plugin.origin === "bundled" || plugin.operatorExtension === true
      ? plugin.providerMissingAuthMessage === true
      : true,
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [
    ...matched,
    ...collectAttachmentBaseBundledPlugins({ matched, orderedActive, filterProvider: normalizedProvider }),
  ];
  return buildSignInPluginScope(withBases);
}

/**
 * Manifest-gated scope for `validateConnectionWrite` / `validateCredential`:
 * bundled and operator plugins without `providerConnectChecks: true` are
 * skipped without loading JS.
 */
export function resolveConnectChecksPluginScope(params: {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): SignInPluginScope | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const { orderedActive } = selectActiveProviderManifests(params);
  const effective = resolveEffectiveManifestPluginsForProvider({ normalizedProvider, orderedActive });
  const matched = effective.filter((plugin) =>
    plugin.origin === "bundled" || plugin.operatorExtension === true ? plugin.providerConnectChecks === true : true,
  );
  if (matched.length === 0) {
    return undefined;
  }
  const withBases = [
    ...matched,
    ...collectAttachmentBaseBundledPlugins({ matched, orderedActive, filterProvider: normalizedProvider }),
  ];
  return buildSignInPluginScope(withBases);
}

export function resolveNonBundledProviderPluginIds(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): string[] {
  const { orderedActive } = selectActiveProviderManifests(params);
  return orderedActive
    .filter(
      (plugin) =>
        plugin.origin !== "bundled" &&
        (plugin.providers.length > 0 ||
          (plugin.operatorExtension === true && (plugin.providerAttachments?.length ?? 0) > 0)),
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
export type ProviderRouterCapability =
  | "wireBaseUrls"
  | "enrichDiscoveredModels"
  | "probeRouterCapabilities"
  | "describeUpstreams"
  | "perKeyModels";

export type RouterPluginScope = {
  /** All plugin ids owning `provider` that may carry the requested router hook. */
  pluginIds: string[];
  /** Subset of `pluginIds` whose manifest origin is `"bundled"`. */
  bundledIds: string[];
  /** Subset of `pluginIds` loaded from the root-owned operator-extensions folder. */
  operatorIds?: string[];
  /**
   * True when `provider` is curated or owned by any bundled or operator plugin,
   * so core forbids ordinary non-bundled tenant plugins from hooking it.
   */
  bundledOnly: boolean;
  /**
   * Canonical trusted router provider id when an uncurated, unowned named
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
 * `enrichDiscoveredModels`, `probeRouterCapabilities`, `describeUpstreams`,
 * `perKeyModels`):
 * - Curated providers and providers owned by any bundled or operator plugin can
 *   ONLY be hooked by a bundled plugin or a discovery-marked operator extension
 *   (`operatorExtension === true`, set only by root-owned operator discovery)
 *   that declares the provider in `providers` and the matching `providerRouter`
 *   flag; ordinary non-bundled tenant plugins are never allowed to claim them.
 * - Bundled and operator plugins without the matching `providerRouter` flag are
 *   skipped without loading JS.
 * - An operator extension with the same plugin id or `providerReplaces`
 *   supersedes a bundled plugin for that provider.
 * - Non-bundled tenant plugins owning an uncurated, non-bundled, non-operator
 *   provider stay eligible only when enabled in config.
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
  const operatorPluginIds = new Set(
    registry.plugins.filter((plugin) => plugin.operatorExtension === true).map((plugin) => plugin.id),
  );
  const operatorReplaced = registry.plugins.some((plugin) => pluginReplacesProvider(plugin, normalizedProvider));
  const isBundledOwned = registry.plugins.some(
    (plugin) => plugin.origin === "bundled" && pluginOwnsProvider(plugin, normalizedProvider),
  );
  const isOperatorOwned = registry.plugins.some(
    (plugin) => plugin.operatorExtension === true && pluginOwnsProvider(plugin, normalizedProvider),
  );
  const bundledOnly = isCurated || isBundledOwned || isOperatorOwned;
  const effectiveConfig = params.config !== undefined ? params.config : resolveEffectiveManifestConfig();
  const normalizedPluginsConfig = normalizePluginsConfig(effectiveConfig.plugins);

  const matched = registry.plugins.filter((plugin) => {
    if (!pluginOwnsProvider(plugin, normalizedProvider)) {
      return false;
    }
    if (plugin.operatorExtension === true) {
      return pluginDeclaresRouterCapability(plugin, normalizedProvider, params.capability);
    }
    if (plugin.origin === "bundled") {
      if (operatorPluginIds.has(plugin.id) || operatorReplaced) {
        return false;
      }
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
    // `provider` is neither curated nor owned by any bundled/operator/manifest
    // plugin AND the stored `type` names a bundled or operator plugin declaring
    // `providerRouter` for that type.
    const isAnyManifestOwned = registry.plugins.some((plugin) => pluginOwnsProvider(plugin, normalizedProvider));
    if (bundledOnly || isAnyManifestOwned) {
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
    const typeOperatorReplaced = registry.plugins.some((plugin) => pluginReplacesProvider(plugin, normalizedType));
    const typeMatched = registry.plugins.filter((plugin) => {
      if (!pluginOwnsProvider(plugin, normalizedType)) {
        return false;
      }
      if (plugin.operatorExtension === true) {
        return pluginDeclaresRouterCapability(plugin, normalizedType, params.capability);
      }
      if (plugin.origin === "bundled") {
        if (operatorPluginIds.has(plugin.id) || typeOperatorReplaced) {
          return false;
        }
        return pluginDeclaresRouterCapability(plugin, normalizedType, params.capability);
      }
      return false;
    });
    if (typeMatched.length === 0) {
      return undefined;
    }
    const typePluginIds = [...new Set(typeMatched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
    const bundledTypeIds = [
      ...new Set(typeMatched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
    ].toSorted((a, b) => a.localeCompare(b));
    const operatorTypeIds = [
      ...new Set(typeMatched.filter((plugin) => plugin.operatorExtension === true).map((plugin) => plugin.id)),
    ].toSorted((a, b) => a.localeCompare(b));
    return {
      pluginIds: typePluginIds,
      bundledIds: bundledTypeIds,
      ...(operatorTypeIds.length > 0 ? { operatorIds: operatorTypeIds } : {}),
      bundledOnly: true,
      effectiveProvider: normalizedType,
    };
  }
  const pluginIds = [...new Set(matched.map((plugin) => plugin.id))].toSorted((a, b) => a.localeCompare(b));
  const bundledIds = [
    ...new Set(matched.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  const operatorIds = [
    ...new Set(matched.filter((plugin) => plugin.operatorExtension === true).map((plugin) => plugin.id)),
  ].toSorted((a, b) => a.localeCompare(b));
  return {
    pluginIds,
    bundledIds,
    ...(operatorIds.length > 0 ? { operatorIds } : {}),
    bundledOnly,
  };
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
