import type { PlayerOneConfig } from "../config/config.js";
import { listBundledWebSearchPluginIds } from "../plugins/bundled-web-search-ids.js";
import { resolveBundledWebSearchPluginId } from "../plugins/bundled-web-search-provider-ids.js";
import { resolveBundledPluginWebSearchProviders } from "../plugins/web-search-providers.js";
import { resolvePluginWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { describeDisabledBundledWebSearchPlugin } from "../plugins/web-search-providers.shared.js";
import { pushWarning, type ResolverContext } from "./runtime-shared.js";
import type {
  RuntimeWebDiagnostic,
  RuntimeWebDiagnosticCode,
  RuntimeWebFetchFirecrawlMetadata,
  RuntimeWebSearchMetadata,
  RuntimeWebToolsMetadata,
} from "./runtime-web-tools.types.js";

export type {
  RuntimeWebDiagnostic,
  RuntimeWebDiagnosticCode,
  RuntimeWebFetchFirecrawlMetadata,
  RuntimeWebSearchMetadata,
  RuntimeWebToolsMetadata,
};

/**
 * The web tools' part of the runtime snapshot. Web search and web fetch's
 * Firecrawl step hold no key of their own any more: each runs on its
 * provider's connection, read through the provider access seam when it runs
 * (plan one-provider-connection, phase 4), so nothing here resolves a secret
 * and "auto" is decided live. What is left is the configured provider and the
 * warning when it names a provider no plugin serves.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCustomWebSearchPluginRisk(config: PlayerOneConfig): boolean {
  const plugins = config.plugins;
  if (!plugins) {
    return false;
  }
  if (Array.isArray(plugins.load?.paths) && plugins.load.paths.length > 0) {
    return true;
  }
  if (plugins.installs && Object.keys(plugins.installs).length > 0) {
    return true;
  }
  const bundledPluginIds = new Set<string>(listBundledWebSearchPluginIds());
  const hasNonBundledPluginId = (pluginId: string) => !bundledPluginIds.has(pluginId.trim());
  return Boolean(
    (Array.isArray(plugins.allow) && plugins.allow.some(hasNonBundledPluginId)) ||
    (Array.isArray(plugins.deny) && plugins.deny.some(hasNonBundledPluginId)) ||
    (plugins.entries && Object.keys(plugins.entries).some(hasNonBundledPluginId)),
  );
}

export async function resolveRuntimeWebTools(params: {
  sourceConfig: PlayerOneConfig;
  resolvedConfig: PlayerOneConfig;
  context: ResolverContext;
}): Promise<RuntimeWebToolsMetadata> {
  const diagnostics: RuntimeWebDiagnostic[] = [];
  const tools = isRecord(params.sourceConfig.tools) ? params.sourceConfig.tools : undefined;
  const web = isRecord(tools?.web) ? tools.web : undefined;
  const search = isRecord(web?.search) ? web.search : {};
  const searchMetadata: RuntimeWebSearchMetadata = { providerSource: "auto-detect", diagnostics: [] };

  const rawProvider = typeof search.provider === "string" ? search.provider.trim().toLowerCase() : "";
  if (rawProvider && search.enabled !== false) {
    const env = { ...process.env, ...params.context.env };
    const configuredBundledPluginId = resolveBundledWebSearchPluginId(rawProvider);
    const providers = configuredBundledPluginId
      ? resolveBundledPluginWebSearchProviders({
          config: params.sourceConfig,
          env,
          bundledAllowlistCompat: true,
          onlyPluginIds: [configuredBundledPluginId],
        })
      : hasCustomWebSearchPluginRisk(params.sourceConfig)
        ? resolvePluginWebSearchProviders({ config: params.sourceConfig, env, bundledAllowlistCompat: true })
        : resolveBundledPluginWebSearchProviders({ config: params.sourceConfig, env, bundledAllowlistCompat: true });
    if (providers.some((provider) => provider.id === rawProvider)) {
      searchMetadata.providerConfigured = rawProvider;
      searchMetadata.providerSource = "configured";
    } else {
      // A bundled provider is missing from the list when its plugin is off: say so.
      const disabledPlugin = configuredBundledPluginId
        ? describeDisabledBundledWebSearchPlugin({
            pluginId: configuredBundledPluginId,
            config: params.sourceConfig,
            env,
            bundledAllowlistCompat: true,
          })
        : undefined;
      const diagnostic: RuntimeWebDiagnostic = {
        code: "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT",
        message: disabledPlugin
          ? `tools.web.search.provider is "${rawProvider}", but ${disabledPlugin}. Falling back to auto-detect precedence.`
          : `tools.web.search.provider is "${rawProvider}". Falling back to auto-detect precedence.`,
        path: "tools.web.search.provider",
      };
      diagnostics.push(diagnostic);
      searchMetadata.diagnostics.push(diagnostic);
      pushWarning(params.context, {
        code: "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT",
        path: "tools.web.search.provider",
        message: diagnostic.message,
      });
    }
  }

  const fetch = isRecord(web?.fetch) ? web.fetch : undefined;
  const firecrawl = isRecord(fetch?.firecrawl) ? fetch.firecrawl : undefined;
  return {
    search: searchMetadata,
    fetch: {
      firecrawl: { active: fetch?.enabled !== false && firecrawl?.enabled !== false, diagnostics: [] },
    },
    diagnostics,
  };
}
