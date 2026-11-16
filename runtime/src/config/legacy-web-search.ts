import type { PlayerOneConfig } from "./config.js";
import { mergeMissing } from "./legacy.shared.js";
import { RETIRED_LEGACY_SEARCH_BLOCK_KEYS, RETIRED_SHARED_SEARCH_KEY } from "./retired-web-search-keys.js";

type JsonRecord = Record<string, unknown>;

const GENERIC_WEB_SEARCH_KEYS = new Set(["enabled", "provider", "maxResults", "timeoutSeconds", "cacheTtlMinutes"]);

const LEGACY_PROVIDER_MAP = {
  brave: "brave",
  firecrawl: "firecrawl",
  gemini: "google",
  grok: "xai",
  kimi: "moonshot",
  perplexity: "perplexity",
} as const;

type LegacyProviderId = keyof typeof LEGACY_PROVIDER_MAP;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneRecord<T extends JsonRecord>(value: T | undefined): T {
  return { ...value } as T;
}

function ensureRecord(target: JsonRecord, key: string): JsonRecord {
  const current = target[key];
  if (isRecord(current)) {
    return current;
  }
  const next: JsonRecord = {};
  target[key] = next;
  return next;
}

function resolveLegacySearchConfig(raw: unknown): JsonRecord | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const tools = isRecord(raw.tools) ? raw.tools : undefined;
  const web = isRecord(tools?.web) ? tools.web : undefined;
  return isRecord(web?.search) ? web.search : undefined;
}

/**
 * A legacy provider block split in two: the settings the normaliser moves under
 * the plugin, and the retired key and endpoint settings, which it never carries
 * into a plugin's config. Those stay where they were written, for the legacy
 * rule to name and the boot's migration to remove (retired-web-search-keys.ts).
 */
function splitLegacyProviderConfig(
  search: JsonRecord,
  providerKey: LegacyProviderId,
): { moved: JsonRecord; retired: JsonRecord } | undefined {
  const current = search[providerKey];
  if (!isRecord(current)) {
    return undefined;
  }
  const retiredKeys: readonly string[] = RETIRED_LEGACY_SEARCH_BLOCK_KEYS[providerKey];
  const moved: JsonRecord = {};
  const retired: JsonRecord = {};
  for (const [key, value] of Object.entries(current)) {
    (retiredKeys.includes(key) ? retired : moved)[key] = value;
  }
  return { moved, retired };
}

function migratePluginWebSearchConfig(params: {
  root: JsonRecord;
  legacyPath: string;
  targetPath: string;
  pluginId: string;
  payload: JsonRecord;
  changes: string[];
}) {
  const plugins = ensureRecord(params.root, "plugins");
  const entries = ensureRecord(plugins, "entries");
  const entry = ensureRecord(entries, params.pluginId);
  const config = ensureRecord(entry, "config");
  const hadEnabled = entry.enabled !== undefined;
  const existing = isRecord(config.webSearch) ? cloneRecord(config.webSearch) : undefined;

  if (!hadEnabled) {
    entry.enabled = true;
  }

  if (!existing) {
    config.webSearch = cloneRecord(params.payload);
    params.changes.push(`Moved ${params.legacyPath} → ${params.targetPath}.`);
    return;
  }

  const merged = cloneRecord(existing);
  mergeMissing(merged, params.payload);
  const changed = JSON.stringify(merged) !== JSON.stringify(existing) || !hadEnabled;
  config.webSearch = merged;
  if (changed) {
    params.changes.push(
      `Merged ${params.legacyPath} → ${params.targetPath} (filled missing fields from legacy; kept explicit plugin config values).`,
    );
    return;
  }

  params.changes.push(`Removed ${params.legacyPath} (${params.targetPath} already set).`);
}

export function listLegacyWebSearchConfigPaths(raw: unknown): string[] {
  const search = resolveLegacySearchConfig(raw);
  if (!search) {
    return [];
  }
  const paths: string[] = [];
  for (const providerId of Object.keys(LEGACY_PROVIDER_MAP) as LegacyProviderId[]) {
    for (const key of Object.keys(splitLegacyProviderConfig(search, providerId)?.moved ?? {})) {
      paths.push(`tools.web.search.${providerId}.${key}`);
    }
  }
  return paths;
}

export function normalizeLegacyWebSearchConfig<T>(raw: T): T {
  if (!isRecord(raw)) {
    return raw;
  }

  const search = resolveLegacySearchConfig(raw);
  if (!search) {
    return raw;
  }

  return normalizeLegacyWebSearchConfigRecord(raw).config;
}

function normalizeLegacyWebSearchConfigRecord<T extends JsonRecord>(
  raw: T,
): {
  config: T;
  changes: string[];
} {
  const nextRoot = cloneRecord(raw);
  const tools = ensureRecord(nextRoot, "tools");
  const web = ensureRecord(tools, "web");
  const search = resolveLegacySearchConfig(nextRoot);
  if (!search) {
    return { config: raw, changes: [] };
  }
  const nextSearch: JsonRecord = {};
  const changes: string[] = [];

  for (const [key, value] of Object.entries(search)) {
    if ((Object.keys(LEGACY_PROVIDER_MAP) as LegacyProviderId[]).includes(key as LegacyProviderId)) {
      if (isRecord(value)) {
        continue;
      }
    }
    // The retired shared Brave slot stays where it was written, a Vault
    // reference included, and is never moved to the Brave plugin any more.
    if (key === RETIRED_SHARED_SEARCH_KEY || GENERIC_WEB_SEARCH_KEYS.has(key) || !isRecord(value)) {
      nextSearch[key] = value;
    }
  }
  web.search = nextSearch;

  for (const providerId of Object.keys(LEGACY_PROVIDER_MAP) as LegacyProviderId[]) {
    const split = splitLegacyProviderConfig(search, providerId);
    if (split && Object.keys(split.retired).length > 0) {
      nextSearch[providerId] = split.retired;
    }
    const scoped = split?.moved;
    if (!scoped || Object.keys(scoped).length === 0) {
      continue;
    }
    migratePluginWebSearchConfig({
      root: nextRoot,
      legacyPath: `tools.web.search.${providerId}`,
      targetPath: `plugins.entries.${LEGACY_PROVIDER_MAP[providerId]}.config.webSearch`,
      pluginId: LEGACY_PROVIDER_MAP[providerId],
      payload: scoped,
      changes,
    });
  }

  return { config: nextRoot, changes };
}

export function resolvePluginWebSearchConfig(
  config: PlayerOneConfig | undefined,
  pluginId: string,
): Record<string, unknown> | undefined {
  const pluginConfig = config?.plugins?.entries?.[pluginId]?.config;
  if (!isRecord(pluginConfig)) {
    return undefined;
  }
  const webSearch = pluginConfig.webSearch;
  return isRecord(webSearch) ? webSearch : undefined;
}
