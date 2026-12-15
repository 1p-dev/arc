import { normalizeProviderId } from "../agents/provider-id.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withBundledPluginAllowlistCompat, withBundledPluginEnablementCompat } from "./bundled-compat.js";
import { normalizePluginsConfig, resolveEffectiveEnableState } from "./config-state.js";
import { loadPlayerOnePlugins, type PluginLoadOptions } from "./loader.js";
import { createPluginLoaderLogger } from "./logger.js";
import { loadPluginManifestRegistry } from "./manifest-registry.js";
import { composeEffectiveProviders } from "./provider-composition.js";
import {
  isPluginIncludedForManifestRead,
  resolveBundledProviderCompatPluginIds,
  withBundledProviderVitestCompat,
} from "./providers.js";
import type { ProviderConnectCardMeta, ProviderPlugin, ProviderUiMeta } from "./types.js";

const log = createSubsystemLogger("plugins");

type ProviderCompatParams = {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  /** Use an explicit env when plugin roots should resolve independently from process.env. */
  env?: PluginLoadOptions["env"];
  bundledProviderAllowlistCompat?: boolean;
  bundledProviderVitestCompat?: boolean;
};

/**
 * The config a provider snapshot loads with: the caller's, with every bundled
 * provider plugin allowed and enabled when the compat flags ask for it
 * (bundled-compat.ts). One function, so the manifest answer below and the
 * loaded answer agree on which plugins are enabled.
 */
function resolveProviderCompatConfig(params: ProviderCompatParams): PluginLoadOptions["config"] {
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
        // Strip only store-owned address keys on plugins outside `plugins.allow` so a stale disabled
        // `cliproxy.config.baseUrl` cannot shadow providers.db while openshell/openrouter config survives.
        stripInjectedEntryConfigKeys: ["baseUrl", "api"],
      })
    : params.config;
  const maybeVitestCompat = params.bundledProviderVitestCompat
    ? withBundledProviderVitestCompat({
        config: maybeAllowlistCompat,
        pluginIds: bundledProviderCompatPluginIds,
        env: params.env,
      })
    : maybeAllowlistCompat;
  return params.bundledProviderAllowlistCompat || params.bundledProviderVitestCompat
    ? withBundledPluginEnablementCompat({
        config: maybeVitestCompat,
        pluginIds: bundledProviderCompatPluginIds,
      })
    : maybeVitestCompat;
}

export const __testing = {
  resolveProviderCompatConfig,
} as const;

export function resolvePluginProviders(
  params: ProviderCompatParams & {
    onlyPluginIds?: string[];
    activate?: boolean;
    cache?: boolean;
  },
): ProviderPlugin[] {
  const env = params.env ?? process.env;
  const config = resolveProviderCompatConfig(params);
  const activate = params.activate ?? false;
  const registry = loadPlayerOnePlugins({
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

  return composeEffectiveProviders({
    providers: registry.providers,
    providerAttachments: registry.providerAttachments,
  });
}

/** One connectable provider, as `providers.available` lists it. */
export type AvailableProviderEntry = {
  id: string;
  label: string;
  /** Optional short description supplied by a provider plugin (for example an operator extension). */
  description?: string;
  /** The provider's auth method kinds, in the order its manifest lists them. */
  authKinds: string[];
  /** True when supplied by a non-bundled extension (for example an operator pack replacing a provider). */
  fromExtension?: true;
  /** Lightweight manifest connect cards merged across base + `providerAttachments`. */
  connectCards?: ProviderConnectCardMeta[];
  /** Lightweight manifest UI metadata merged across base + `providerAttachments`. */
  uiMeta?: ProviderUiMeta;
};

function mergeConnectCards(
  base: readonly ProviderConnectCardMeta[] | undefined,
  extra: readonly ProviderConnectCardMeta[] | undefined,
): ProviderConnectCardMeta[] | undefined {
  if (!base?.length && !extra?.length) {
    return undefined;
  }
  const merged: ProviderConnectCardMeta[] = (base ?? []).map((card) => ({ ...card }));
  for (const card of extra ?? []) {
    const existingIndex = merged.findIndex((entry) => entry.cardId === card.cardId);
    if (existingIndex >= 0) {
      merged[existingIndex] = { ...card };
    } else {
      merged.push({ ...card });
    }
  }
  return merged.length > 0 ? merged : undefined;
}

function mergeUiMeta(base: ProviderUiMeta | undefined, extra: ProviderUiMeta | undefined): ProviderUiMeta | undefined {
  if (!base && !extra) {
    return undefined;
  }
  const merged: ProviderUiMeta = {
    ...base,
    ...extra,
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function manifestConnectCardsForProvider(
  cards: readonly ProviderConnectCardMeta[] | undefined,
  normalizedProvider: string,
): ProviderConnectCardMeta[] | undefined {
  if (!cards?.length) {
    return undefined;
  }
  const filtered = cards.filter((card) => !card.provider || normalizeProviderId(card.provider) === normalizedProvider);
  return filtered.length > 0 ? filtered : undefined;
}

function manifestUiMetaForProvider(
  uiMetaMap: Record<string, ProviderUiMeta> | undefined,
  normalizedProvider: string,
): ProviderUiMeta | undefined {
  if (!uiMetaMap) {
    return undefined;
  }
  for (const [providerId, meta] of Object.entries(uiMetaMap)) {
    if (normalizeProviderId(providerId) === normalizedProvider) {
      return meta;
    }
  }
  return undefined;
}

/**
 * Every connectable provider, answered from the plugin manifests where they
 * can (#824). Loading every provider plugin to read its label and auth kinds
 * cost the first Accounts page open about 0.7 s on one core, and seconds on
 * a 1-CPU tenant. A bundled plugin's manifest carries both
 * (`providerLabels`, and each auth choice's `kind`), and
 * `provider-manifest-parity.contract.test.ts` holds them to the plugin's own
 * registration. A plugin that is not bundled, or a bundled id it overrides,
 * still loads, scoped to those plugins, because only its registration knows.
 * Enabled means what the loader would decide under the same compat config.
 */
export function resolveAvailableProviders(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
}): AvailableProviderEntry[] {
  const env = params.env ?? process.env;
  const compatConfig = resolveProviderCompatConfig({
    ...params,
    env,
    bundledProviderAllowlistCompat: true,
    bundledProviderVitestCompat: true,
  });
  const registry = loadPluginManifestRegistry({ config: params.config, workspaceDir: params.workspaceDir, env });
  const rawPluginsConfig = normalizePluginsConfig(params.config?.plugins);
  const effectiveRawConfig = params.config ?? {};
  // Only ENABLED non-bundled plugins (plus always-enabled operator extensions)
  // are loaded or allowed to override a same-id bundled plugin; a disabled
  // non-bundled copy must never hide a bundled provider from `providers.available`.
  const activeNonBundled = registry.plugins.filter(
    (plugin) =>
      plugin.origin !== "bundled" && isPluginIncludedForManifestRead(plugin, effectiveRawConfig, rawPluginsConfig),
  );
  const nonBundledIds = [...new Set(activeNonBundled.map((plugin) => plugin.id))];
  // Extra auth kinds, connect cards, and UI metadata contributed onto base
  // providers by bundled and registered operator attachments (deterministic plugin-id order).
  const attachmentAuthKindsByProvider = new Map<string, string[]>();
  const attachmentConnectCardsByProvider = new Map<string, ProviderConnectCardMeta[]>();
  const attachmentUiMetaByProvider = new Map<string, ProviderUiMeta>();
  const addAttachmentAuthKinds = (providerId: string, kinds: readonly string[]) => {
    const normalized = normalizeProviderId(providerId);
    if (!normalized || kinds.length === 0) {
      return;
    }
    const existing = attachmentAuthKindsByProvider.get(normalized) ?? [];
    for (const kind of kinds) {
      if (kind && !existing.includes(kind)) {
        existing.push(kind);
      }
    }
    attachmentAuthKindsByProvider.set(normalized, existing);
  };
  const applyAttachmentManifestContributions = (
    plugin: (typeof registry.plugins)[number],
    allowedTargets?: ReadonlySet<string>,
  ) => {
    const declaredTargets = new Set(
      (plugin.providerAttachments ?? [])
        .map((id) => normalizeProviderId(id))
        .filter((id) => Boolean(id) && (!allowedTargets || allowedTargets.has(id))),
    );
    if (declaredTargets.size === 0) {
      return;
    }
    for (const choice of plugin.providerAuthChoices ?? []) {
      const normalized = normalizeProviderId(choice.provider);
      if (normalized && declaredTargets.has(normalized) && choice.kind) {
        addAttachmentAuthKinds(normalized, [choice.kind]);
      }
    }
    for (const target of declaredTargets) {
      const signIn = plugin.providerSignIn?.[target];
      if (signIn?.webOAuth || signIn?.refreshOAuth) {
        addAttachmentAuthKinds(target, ["oauth"]);
      }
      if (signIn?.deviceSignIn) {
        addAttachmentAuthKinds(target, ["device_code"]);
      }
      const cards = manifestConnectCardsForProvider(plugin.connectCards, target);
      if (cards?.length) {
        const mergedCards = mergeConnectCards(attachmentConnectCardsByProvider.get(target), cards);
        if (mergedCards) {
          attachmentConnectCardsByProvider.set(target, mergedCards);
        }
      }
      const meta = manifestUiMetaForProvider(plugin.uiMeta, target);
      if (meta) {
        const mergedMeta = mergeUiMeta(attachmentUiMetaByProvider.get(target), meta);
        if (mergedMeta) {
          attachmentUiMetaByProvider.set(target, mergedMeta);
        }
      }
    }
  };
  const pluginsConfig = normalizePluginsConfig(compatConfig?.plugins);
  // Skip any bundled entry overridden by a same-id `operatorExtension` or
  // explicit `config` load-path plugin; a tenant plugin (workspace/global or
  // distinct id) registering a bundled provider id never hides the bundled entry.
  const overriddenBundledIds = new Set(
    activeNonBundled
      .filter((plugin) => plugin.origin === "config" || plugin.operatorExtension === true)
      .map((plugin) => plugin.id),
  );
  const orderedBundledAttachments = registry.plugins
    .filter(
      (plugin) =>
        plugin.origin === "bundled" &&
        !overriddenBundledIds.has(plugin.id) &&
        (plugin.providerAttachments?.length ?? 0) > 0 &&
        resolveEffectiveEnableState({
          id: plugin.id,
          origin: plugin.origin,
          config: pluginsConfig,
          rootConfig: compatConfig,
          enabledByDefault: plugin.enabledByDefault,
        }).enabled,
    )
    .toSorted((left, right) => left.id.localeCompare(right.id));
  const orderedOperatorAttachments = activeNonBundled
    .filter((plugin) => plugin.operatorExtension === true && (plugin.providerAttachments?.length ?? 0) > 0)
    .toSorted((left, right) => left.id.localeCompare(right.id));
  // Bundled attachments apply first; operator attachments apply after runtime load
  // so only attachments that actually registered at runtime contribute cards, auth
  // kinds, or UI metadata (and cleanly override bundled metadata on collision).
  for (const plugin of orderedBundledAttachments) {
    applyAttachmentManifestContributions(plugin);
  }

  const nonBundledManifestById = new Map(activeNonBundled.map((plugin) => [plugin.id, plugin] as const));
  const bundledProviderOwners = new Map<string, string>();
  for (const plugin of registry.plugins) {
    if (plugin.origin !== "bundled") {
      continue;
    }
    for (const rawProvider of plugin.providers) {
      const normalized = normalizeProviderId(rawProvider);
      if (normalized && !bundledProviderOwners.has(normalized)) {
        bundledProviderOwners.set(normalized, plugin.id);
      }
    }
    for (const rawProvider of Object.keys(plugin.providerLabels ?? {})) {
      const normalized = normalizeProviderId(rawProvider);
      if (normalized && !bundledProviderOwners.has(normalized)) {
        bundledProviderOwners.set(normalized, plugin.id);
      }
    }
  }

  const operatorReplacedProviders = new Set<string>();
  let loaded: AvailableProviderEntry[] = [];
  if (nonBundledIds.length > 0) {
    const loadedRegistry = loadPlayerOnePlugins({
      config: compatConfig,
      workspaceDir: params.workspaceDir,
      env,
      onlyPluginIds: nonBundledIds,
      cache: false,
      activate: false,
      cacheProviderSnapshot: true,
      logger: createPluginLoaderLogger(log),
    });
    const registeredOperatorAttachments = new Map<string, Set<string>>();
    for (const attachmentEntry of loadedRegistry.providerAttachments ?? []) {
      if (attachmentEntry.operatorExtension === true) {
        const normalizedTarget = normalizeProviderId(attachmentEntry.attachment.providerId);
        if (normalizedTarget) {
          let targets = registeredOperatorAttachments.get(attachmentEntry.pluginId);
          if (!targets) {
            targets = new Set<string>();
            registeredOperatorAttachments.set(attachmentEntry.pluginId, targets);
          }
          targets.add(normalizedTarget);
        }
      }
      if (attachmentEntry.operatorExtension === true || attachmentEntry.origin === "bundled") {
        addAttachmentAuthKinds(
          attachmentEntry.attachment.providerId,
          (attachmentEntry.attachment.auth ?? []).map((method) => method.kind),
        );
      }
    }
    for (const plugin of orderedOperatorAttachments) {
      const registeredTargets = registeredOperatorAttachments.get(plugin.id);
      if (registeredTargets && registeredTargets.size > 0) {
        applyAttachmentManifestContributions(plugin, registeredTargets);
      }
    }
    for (const providerEntry of loadedRegistry.providers) {
      if (providerEntry.operatorExtension === true && providerEntry.replacesExisting === true) {
        const normalized = normalizeProviderId(providerEntry.provider.id);
        if (normalized) {
          operatorReplacedProviders.add(normalized);
        }
      }
    }
    loaded = composeEffectiveProviders({
      providers: loadedRegistry.providers,
      providerAttachments: loadedRegistry.providerAttachments,
    })
      .filter((provider) => {
        const normalized = normalizeProviderId(provider.id);
        const bundledOwnerPluginId = bundledProviderOwners.get(normalized);
        if (!bundledOwnerPluginId) {
          return true;
        }
        const manifest = provider.pluginId ? nonBundledManifestById.get(provider.pluginId) : undefined;
        if (manifest?.operatorExtension === true) {
          return true;
        }
        return manifest?.origin === "config" && manifest.id === bundledOwnerPluginId;
      })
      .map((provider) => {
        const normalized = normalizeProviderId(provider.id);
        const manifest = provider.pluginId ? nonBundledManifestById.get(provider.pluginId) : undefined;
        const baseCards = manifestConnectCardsForProvider(manifest?.connectCards, normalized);
        const connectCards = mergeConnectCards(baseCards, attachmentConnectCardsByProvider.get(normalized));
        const baseUiMeta = manifestUiMetaForProvider(manifest?.uiMeta, normalized);
        const uiMeta = mergeUiMeta(baseUiMeta, attachmentUiMetaByProvider.get(normalized));
        const label = typeof provider.label === "string" && provider.label.trim() ? provider.label.trim() : provider.id;
        const description =
          typeof provider.description === "string" && provider.description.trim()
            ? provider.description.trim()
            : undefined;
        return {
          id: provider.id,
          label,
          ...(description ? { description } : {}),
          authKinds: [...new Set((provider.auth ?? []).map((method) => method.kind))],
          fromExtension: true as const,
          ...(connectCards ? { connectCards } : {}),
          ...(uiMeta ? { uiMeta } : {}),
        };
      });
  }
  const bundled: AvailableProviderEntry[] = [];
  for (const plugin of registry.plugins) {
    if (plugin.origin !== "bundled" || !plugin.providerLabels || overriddenBundledIds.has(plugin.id)) {
      continue;
    }
    const enabled = resolveEffectiveEnableState({
      id: plugin.id,
      origin: plugin.origin,
      config: pluginsConfig,
      rootConfig: compatConfig,
      enabledByDefault: plugin.enabledByDefault,
    }).enabled;
    if (!enabled) {
      continue;
    }
    for (const [providerId, label] of Object.entries(plugin.providerLabels)) {
      const normalized = normalizeProviderId(providerId);
      if (operatorReplacedProviders.has(normalized)) {
        continue;
      }
      const kinds = (plugin.providerAuthChoices ?? [])
        .filter((choice) => choice.provider === providerId && choice.kind)
        .map((choice) => choice.kind as string);
      const attachedKinds = attachmentAuthKindsByProvider.get(normalized) ?? [];
      const baseCards = manifestConnectCardsForProvider(plugin.connectCards, normalized);
      const connectCards = mergeConnectCards(baseCards, attachmentConnectCardsByProvider.get(normalized));
      const baseUiMeta = manifestUiMetaForProvider(plugin.uiMeta, normalized);
      const uiMeta = mergeUiMeta(baseUiMeta, attachmentUiMetaByProvider.get(normalized));
      bundled.push({
        id: providerId,
        label,
        authKinds: [...new Set([...kinds, ...attachedKinds])],
        ...(connectCards ? { connectCards } : {}),
        ...(uiMeta ? { uiMeta } : {}),
      });
    }
  }
  return [...loaded, ...bundled];
}
