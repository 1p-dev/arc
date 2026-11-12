import { connectionProviderName } from "../agents/providers/provider-access-message.js";
import { providerAccessStatus, type ProviderAccessReason } from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logVerbose } from "../globals.js";
import type { PluginWebSearchProviderEntry, WebSearchProviderToolDefinition } from "../plugins/types.js";
import { resolveBundledPluginWebSearchProviders } from "../plugins/web-search-providers.js";
import { resolvePluginWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { resolveRuntimeWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { sortWebSearchProvidersForAutoDetect } from "../plugins/web-search-providers.shared.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";
import { resolveWebToolConnection } from "./connection.js";

type WebSearchConfig = NonNullable<PlayerOneConfig["tools"]>["web"] extends infer Web
  ? Web extends { search?: infer Search }
    ? Search
    : undefined
  : undefined;

export type ResolveWebSearchDefinitionParams = {
  config?: PlayerOneConfig;
  sandboxed?: boolean;
  runtimeWebSearch?: RuntimeWebSearchMetadata;
  providerId?: string;
  preferRuntimeProviders?: boolean;
};

export type RunWebSearchParams = ResolveWebSearchDefinitionParams & {
  args: Record<string, unknown>;
};

function resolveSearchConfig(cfg?: PlayerOneConfig): WebSearchConfig {
  const search = cfg?.tools?.web?.search;
  if (!search || typeof search !== "object") {
    return undefined;
  }
  return search as WebSearchConfig;
}

export function resolveWebSearchEnabled(params: { search?: WebSearchConfig; sandboxed?: boolean }): boolean {
  if (typeof params.search?.enabled === "boolean") {
    return params.search.enabled;
  }
  if (params.sandboxed) {
    return true;
  }
  return true;
}

/**
 * Whether `provider` can search now, as a value: a search that needs no key
 * always can; one that runs on a provider's connection can while the provider
 * access seam says that connection serves (connected, switched on, an API-key
 * account able to serve). Read live, without reading a key, so a provider
 * connected on the Providers page counts at once.
 */
export function webSearchProviderAccess(
  provider: Pick<PluginWebSearchProviderEntry, "connection">,
  config?: PlayerOneConfig,
): { usable: true } | { usable: false; reason: ProviderAccessReason } {
  if (!provider.connection) {
    return { usable: true };
  }
  const status = providerAccessStatus({ provider: provider.connection, cfg: config });
  return status.ok ? { usable: true } : { usable: false, reason: status.reason };
}

export function listWebSearchProviders(params?: { config?: PlayerOneConfig }): PluginWebSearchProviderEntry[] {
  return resolveRuntimeWebSearchProviders({
    config: params?.config,
    bundledAllowlistCompat: true,
  });
}

export function listConfiguredWebSearchProviders(params?: {
  config?: PlayerOneConfig;
}): PluginWebSearchProviderEntry[] {
  return resolvePluginWebSearchProviders({
    config: params?.config,
    bundledAllowlistCompat: true,
  });
}

/**
 * The search provider in effect, first match wins:
 * 1. `tools.web.search.provider`, when it names a loaded provider, connected or
 *    not: an unconnected one answers with the reason when it runs, never a
 *    silent switch to another provider (one no plugin serves falls to "auto");
 * 2. "auto": the first provider in auto-detect order whose connection can serve
 *    now (`webSearchProviderAccess`), so connecting Google once makes Gemini
 *    search work (plan one-provider-connection, phase 4);
 * 3. the first provider that needs no key (DuckDuckGo), whose answer then says
 *    that no search provider is connected (`resolveWebSearchDefinition`).
 */
export function resolveWebSearchProviderId(params: {
  search?: WebSearchConfig;
  config?: PlayerOneConfig;
  providers?: PluginWebSearchProviderEntry[];
}): string {
  const providers = sortWebSearchProvidersForAutoDetect(
    params.providers ??
      resolveBundledPluginWebSearchProviders({
        config: params.config,
        bundledAllowlistCompat: true,
      }),
  );
  const raw =
    params.search && "provider" in params.search && typeof params.search.provider === "string"
      ? params.search.provider.trim().toLowerCase()
      : "";

  if (raw) {
    const explicit = providers.find((provider) => provider.id === raw);
    if (explicit) {
      return explicit.id;
    }
    // A provider no loaded plugin serves (a typo, a switched-off plugin, Grok's
    // unregistered search) falls back to "auto", as the snapshot's warning says.
  }

  let keylessFallbackProviderId = "";
  for (const provider of providers) {
    if (!provider.connection) {
      keylessFallbackProviderId ||= provider.id;
      continue;
    }
    if (!webSearchProviderAccess(provider, params.config).usable) {
      continue;
    }
    logVerbose(`web_search: no provider configured, auto-detected "${provider.id}" from its connection`);
    return provider.id;
  }
  if (keylessFallbackProviderId) {
    logVerbose(
      `web_search: no provider configured and none connected, falling back to keyless provider "${keylessFallbackProviderId}"`,
    );
    return keylessFallbackProviderId;
  }

  return providers[0]?.id ?? "";
}

function configuredSearchId(search: WebSearchConfig): string {
  return search && typeof search.provider === "string" ? search.provider.trim().toLowerCase() : "";
}

/**
 * The note a keyless search's answer carries when "auto" fell back to it
 * because no search provider is connected, so the agent can tell the operator
 * what would search better and where to connect it.
 */
function noConnectedSearchProviderNotice(providers: PluginWebSearchProviderEntry[], used: string): string {
  const names = [
    ...new Set(
      providers.flatMap((provider) => (provider.connection ? [connectionProviderName(provider.connection)] : [])),
    ),
  ];
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : (names[0] ?? "");
  return list
    ? `No search provider is connected, so this search ran on ${used}, which needs no key. Connecting ${list} on the Providers page (Settings, Providers) gives web search a provider of its own.`
    : `No search provider is connected, so this search ran on ${used}, which needs no key.`;
}

/**
 * The provider's tool with its connection step in front: a provider that runs
 * on a connection is called with that connection's key and endpoint, read
 * through the provider access seam when the search runs, or answers with the
 * seam's reason and is never called; a keyless provider "auto" fell back to
 * says so in its answer.
 */
function withConnectionStep(params: {
  provider: PluginWebSearchProviderEntry;
  definition: WebSearchProviderToolDefinition;
  config?: PlayerOneConfig;
  fallbackNotice?: string;
}): WebSearchProviderToolDefinition {
  const { provider, definition, config, fallbackNotice } = params;
  return {
    ...definition,
    execute: async (args) => {
      const connectionProvider = provider.connection;
      if (!connectionProvider) {
        const result = await definition.execute(args);
        return fallbackNotice ? { ...result, notice: fallbackNotice } : result;
      }
      const resolved = await resolveWebToolConnection({
        tool: `web_search (${provider.id})`,
        provider: connectionProvider,
        config,
      });
      if (!resolved.ok) {
        return resolved.result;
      }
      return definition.execute(args, resolved.connection);
    },
  };
}

export function resolveWebSearchDefinition(
  options?: ResolveWebSearchDefinitionParams,
): { provider: PluginWebSearchProviderEntry; definition: WebSearchProviderToolDefinition } | null {
  const search = resolveSearchConfig(options?.config);
  if (!resolveWebSearchEnabled({ search, sandboxed: options?.sandboxed })) {
    return null;
  }

  const providers = sortWebSearchProvidersForAutoDetect(
    options?.preferRuntimeProviders
      ? resolveRuntimeWebSearchProviders({
          config: options?.config,
          bundledAllowlistCompat: true,
        })
      : resolveBundledPluginWebSearchProviders({
          config: options?.config,
          bundledAllowlistCompat: true,
        }),
  ).filter(Boolean);
  if (providers.length === 0) {
    return null;
  }

  const configuredId = options?.providerId ?? options?.runtimeWebSearch?.providerConfigured;
  const autoId = resolveWebSearchProviderId({ config: options?.config, search, providers });
  const provider =
    (configuredId ? providers.find((entry) => entry.id === configuredId) : undefined) ??
    providers.find((entry) => entry.id === autoId) ??
    providers[0];
  if (!provider) {
    return null;
  }

  const definition = provider.createTool({
    config: options?.config,
    searchConfig: search as Record<string, unknown> | undefined,
    runtimeMetadata: options?.runtimeWebSearch,
  });
  if (!definition) {
    return null;
  }

  // "Auto" fell back to a keyless provider because none is connected: its answer says so. A configured
  // provider that names the keyless one is a choice, not a fallback.
  const autoFellBack =
    !provider.connection && provider.id !== configuredId && provider.id !== configuredSearchId(search);
  return {
    provider,
    definition: withConnectionStep({
      provider,
      definition,
      config: options?.config,
      ...(autoFellBack ? { fallbackNotice: noConnectedSearchProviderNotice(providers, provider.label) } : {}),
    }),
  };
}

export async function runWebSearch(
  params: RunWebSearchParams,
): Promise<{ provider: string; result: Record<string, unknown> }> {
  const resolved = resolveWebSearchDefinition({ ...params, preferRuntimeProviders: true });
  if (!resolved) {
    // Split the two conflated causes so the agent knows what to fix. Both still
    // classify to kind:"config" (the message contains "disabled" / "no provider").
    const search = resolveSearchConfig(params.config);
    const enabled = resolveWebSearchEnabled({ search, sandboxed: params.sandboxed });
    throw new Error(
      enabled
        ? "web_search has no provider available (no web search plugin is loaded)."
        : "web_search is disabled in config.",
    );
  }
  return {
    provider: resolved.provider.id,
    result: await resolved.definition.execute(params.args),
  };
}

export const __testing = {
  resolveSearchConfig,
  resolveSearchProvider: resolveWebSearchProviderId,
  resolveWebSearchProviderId,
};
