import type { PlayerOneConfig } from "../config/config.js";
import { listBundledWebSearchProviders, resolveBundledWebSearchPluginId } from "../plugins/bundled-web-search.js";
import { enablePluginInConfig } from "../plugins/enable.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import { resolvePluginWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { sortWebSearchProviders, sortWebSearchProvidersForAutoDetect } from "../plugins/web-search-providers.shared.js";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import {
  describeSearchProviderConnection,
  searchProviderHint,
  searchProviderReady,
} from "./onboard-search-connection.js";

// The wizards that load this module lazily (`1p configure --section web`) read
// the connection wording through it, so that module has one way in.
export { describeSearchProviderConnection, searchProviderHint, searchProviderReady };

export type SearchProvider = NonNullable<
  NonNullable<NonNullable<NonNullable<PlayerOneConfig["tools"]>["web"]>["search"]>["provider"]
>;
type SearchConfig = NonNullable<NonNullable<NonNullable<PlayerOneConfig["tools"]>["web"]>["search"]>;
type MutableSearchConfig = SearchConfig & Record<string, unknown>;

export const SEARCH_PROVIDER_OPTIONS: readonly PluginWebSearchProviderEntry[] = resolvePluginWebSearchProviders({
  bundledAllowlistCompat: true,
});

function canRepairBundledProviderSelection(
  config: PlayerOneConfig,
  provider: Pick<PluginWebSearchProviderEntry, "id" | "pluginId">,
): boolean {
  const pluginId = provider.pluginId ?? resolveBundledWebSearchPluginId(provider.id);
  if (!pluginId) {
    return false;
  }
  if (config.plugins?.enabled === false) {
    return false;
  }
  return !config.plugins?.deny?.includes(pluginId);
}

export function resolveSearchProviderOptions(config?: PlayerOneConfig): readonly PluginWebSearchProviderEntry[] {
  if (!config) {
    return SEARCH_PROVIDER_OPTIONS;
  }

  const merged = new Map<string, PluginWebSearchProviderEntry>(
    resolvePluginWebSearchProviders({
      config,
      bundledAllowlistCompat: true,
      env: process.env,
    }).map((entry) => [entry.id, entry]),
  );

  for (const entry of listBundledWebSearchProviders()) {
    if (merged.has(entry.id) || !canRepairBundledProviderSelection(config, entry)) {
      continue;
    }
    merged.set(entry.id, entry);
  }

  return sortWebSearchProviders([...merged.values()]);
}

function resolveSearchProviderEntry(
  config: PlayerOneConfig,
  provider: SearchProvider,
): PluginWebSearchProviderEntry | undefined {
  return resolveSearchProviderOptions(config).find((entry) => entry.id === provider);
}

function applySearchProviderSelectionConfig(
  config: PlayerOneConfig,
  providerEntry: Pick<PluginWebSearchProviderEntry, "pluginId" | "applySelectionConfig">,
): PlayerOneConfig {
  if (providerEntry.applySelectionConfig) {
    return providerEntry.applySelectionConfig(config);
  }
  if (providerEntry.pluginId) {
    return enablePluginInConfig(config, providerEntry.pluginId).config;
  }
  return config;
}

export function applySearchProviderSelection(config: PlayerOneConfig, provider: SearchProvider): PlayerOneConfig {
  const providerEntry = resolveSearchProviderEntry(config, provider);
  if (!providerEntry) {
    return config;
  }
  const search: MutableSearchConfig = {
    ...config.tools?.web?.search,
    provider,
    enabled: true,
  };
  const nextBase: PlayerOneConfig = {
    ...config,
    tools: {
      ...config.tools,
      web: {
        ...config.tools?.web,
        search,
      },
    },
  };
  return applySearchProviderSelectionConfig(nextBase, providerEntry);
}

function preserveDisabledState(original: PlayerOneConfig, result: PlayerOneConfig): PlayerOneConfig {
  if (original.tools?.web?.search?.enabled !== false) {
    return result;
  }

  const next: PlayerOneConfig = {
    ...result,
    tools: {
      ...result.tools,
      web: { ...result.tools?.web, search: { ...result.tools?.web?.search, enabled: false } },
    },
  };

  const provider = next.tools?.web?.search?.provider;
  if (typeof provider !== "string") {
    return next;
  }
  const providerEntry = resolveSearchProviderEntry(original, provider);
  if (!providerEntry?.pluginId) {
    return next;
  }

  const pluginId = providerEntry.pluginId;
  const originalPluginEntry = (original.plugins?.entries as Record<string, Record<string, unknown>> | undefined)?.[
    pluginId
  ];
  const resultPluginEntry = (next.plugins?.entries as Record<string, Record<string, unknown>> | undefined)?.[pluginId];

  const nextPlugins = { ...next.plugins } as Record<string, unknown>;

  if (Array.isArray(original.plugins?.allow)) {
    nextPlugins.allow = [...original.plugins.allow];
  } else {
    delete nextPlugins.allow;
  }

  if (resultPluginEntry || originalPluginEntry) {
    const nextEntries = {
      ...(nextPlugins.entries as Record<string, Record<string, unknown>> | undefined),
    };
    const patchedEntry = { ...resultPluginEntry };
    if (typeof originalPluginEntry?.enabled === "boolean") {
      patchedEntry.enabled = originalPluginEntry.enabled;
    } else {
      delete patchedEntry.enabled;
    }
    nextEntries[pluginId] = patchedEntry;
    nextPlugins.entries = nextEntries;
  }

  return {
    ...next,
    plugins: nextPlugins as PlayerOneConfig["plugins"],
  };
}

/**
 * The provider a wizard offers first: the one already chosen, else the one
 * "auto" would use now (the first in auto-detect order whose connection can
 * serve, else one that needs no key), else the first listed.
 */
export function resolveDefaultSearchProvider(
  config: PlayerOneConfig,
  providerOptions: readonly PluginWebSearchProviderEntry[],
): SearchProvider {
  const existingProvider = config.tools?.web?.search?.provider;
  if (existingProvider && providerOptions.some((entry) => entry.id === existingProvider)) {
    return existingProvider;
  }
  const byAutoDetect = sortWebSearchProvidersForAutoDetect([...providerOptions]);
  const connected = byAutoDetect.find((entry) => entry.connection && searchProviderReady(entry, config));
  const keyless = byAutoDetect.find((entry) => !entry.connection);
  return (connected ?? keyless ?? providerOptions[0]).id;
}

/**
 * The web search step of `1p onboard`: choose a provider, or skip. A provider
 * runs on its provider's connection, so no key is asked for, read from the
 * environment or written; the wizard says what the choice runs on and, when
 * that connection cannot serve, to connect it on the Providers page.
 */
export async function setupSearch(
  config: PlayerOneConfig,
  _runtime: RuntimeEnv,
  prompter: WizardPrompter,
): Promise<PlayerOneConfig> {
  const providerOptions = resolveSearchProviderOptions(config);
  if (providerOptions.length === 0) {
    await prompter.note(
      [
        "No web search providers are currently available under this plugin policy.",
        "Enable plugins or remove deny rules, then run setup again.",
      ].join("\n"),
      "Web search",
    );
    return config;
  }

  await prompter.note(
    [
      "Web search lets your agent look things up online.",
      "Choose a provider. Each runs on that provider's connection from the Providers page; some need none.",
    ].join("\n"),
    "Web search",
  );

  const choice = await prompter.select({
    message: "Search provider",
    options: [
      ...providerOptions.map((entry) => ({
        value: entry.id,
        label: entry.label,
        hint: searchProviderHint(entry, config),
      })),
      {
        value: "__skip__" as const,
        label: "Skip for now",
        hint: "Configure later with 1p configure --section web",
      },
    ],
    initialValue: resolveDefaultSearchProvider(config, providerOptions),
  });

  if (choice === "__skip__") {
    return config;
  }

  const entry = resolveSearchProviderEntry(config, choice) ?? providerOptions.find((e) => e.id === choice);
  if (!entry) {
    return config;
  }

  await prompter.note(
    [
      ...describeSearchProviderConnection(entry, config),
      `Player One will use ${entry.label} as your web_search provider.`,
      ...(entry.docsUrl ? [`Docs: ${entry.docsUrl}`] : []),
    ].join("\n"),
    "Web search",
  );
  return preserveDisabledState(config, applySearchProviderSelection(config, choice));
}
