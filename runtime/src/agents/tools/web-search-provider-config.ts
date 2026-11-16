import type { PlayerOneConfig } from "../../config/config.js";
import { resolvePluginWebSearchConfig } from "../../config/legacy-web-search.js";

type ConfiguredWebSearchProvider = NonNullable<
  NonNullable<NonNullable<PlayerOneConfig["tools"]>["web"]>["search"]
>["provider"];

export type WebSearchConfig = NonNullable<PlayerOneConfig["tools"]>["web"] extends infer Web
  ? Web extends { search?: infer Search }
    ? Search
    : undefined
  : undefined;

function cloneWithDescriptors<T extends object>(value: T | undefined): T {
  const next = Object.create(Object.getPrototypeOf(value ?? {})) as T;
  if (value) {
    Object.defineProperties(next, Object.getOwnPropertyDescriptors(value));
  }
  return next;
}

export function withForcedProvider(
  config: PlayerOneConfig | undefined,
  provider: ConfiguredWebSearchProvider,
): PlayerOneConfig {
  const next = cloneWithDescriptors(config ?? {});
  const tools = cloneWithDescriptors(next.tools ?? {});
  const web = cloneWithDescriptors(tools.web ?? {});
  const search = cloneWithDescriptors(web.search ?? {});

  search.provider = provider;
  web.search = search;
  tools.web = web;
  next.tools = tools;

  return next;
}

export function mergeScopedSearchConfig(
  searchConfig: Record<string, unknown> | undefined,
  key: string,
  pluginConfig: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!pluginConfig) {
    return searchConfig;
  }

  const currentScoped =
    searchConfig?.[key] && typeof searchConfig[key] === "object" && !Array.isArray(searchConfig[key])
      ? (searchConfig[key] as Record<string, unknown>)
      : {};
  const next: Record<string, unknown> = {
    ...searchConfig,
    [key]: {
      ...currentScoped,
      ...pluginConfig,
    },
  };

  return next;
}

export function resolveSearchConfig(cfg?: PlayerOneConfig): WebSearchConfig {
  const search = cfg?.tools?.web?.search;
  if (!search || typeof search !== "object") {
    return undefined;
  }
  return search as WebSearchConfig;
}

export function resolveProviderWebSearchPluginConfig(
  config: PlayerOneConfig | undefined,
  pluginId: string,
): Record<string, unknown> | undefined {
  return resolvePluginWebSearchConfig(config, pluginId);
}

export function resolveSearchEnabled(params: { search?: WebSearchConfig; sandboxed?: boolean }): boolean {
  if (typeof params.search?.enabled === "boolean") {
    return params.search.enabled;
  }
  if (params.sandboxed) {
    return true;
  }
  return true;
}
