/**
 * Web search's own key and endpoint settings, retired on 2026-11-12 (plan
 * one-provider-connection, phase 4): web search, Tavily's and Firecrawl's
 * tools and web fetch's Firecrawl step run on their provider's connection
 * through the provider access seam, so a key or endpoint in the config is no
 * longer read. The endpoint goes with the key: a key from a connection must
 * never be sent to a URL the config names. Perplexity's search model served
 * only the removed chat-completions path, so it goes too.
 *
 * The config schema is strict, so a stored config that still carries one must
 * lose it on load or the runtime would not boot: the boot's legacy migration
 * removes them from `1p.json` (legacy.rules.ts, legacy.migrations.part-3.ts),
 * the legacy web search normaliser never carries one into a plugin's config
 * (legacy-web-search.ts), and a restored archive's `tools` and `plugins`
 * blocks lose them before the merge (backup/restore-config-merge.ts). No value
 * is copied anywhere and no value is logged; a Vault item a reference pointed
 * at stays in the Vault. A `$include`d file is not migrated, as with every
 * legacy migration.
 *
 * The names of what was removed are what the re-add notice (phase 2) reads.
 */

/** Where what a retired setting held lives now, for the boot's change log. */
export const RETIRED_WEB_SEARCH_KEYS_NOTE = "web search runs on its provider's connection (Providers page)";

/** The old shared Brave slot, `tools.web.search.apiKey`. */
export const RETIRED_SHARED_SEARCH_KEY = "apiKey";

/**
 * The retired keys of each legacy `tools.web.search.<block>` (the blocks the
 * legacy normaliser moves under a plugin, legacy-web-search.ts).
 */
export const RETIRED_LEGACY_SEARCH_BLOCK_KEYS = {
  brave: ["apiKey", "baseUrl"],
  firecrawl: ["apiKey", "baseUrl"],
  gemini: ["apiKey", "baseUrl"],
  grok: ["apiKey", "baseUrl"],
  kimi: ["apiKey", "baseUrl"],
  perplexity: ["apiKey", "baseUrl", "model"],
} as const satisfies Record<string, readonly string[]>;

/** The retired keys of each search plugin's `plugins.entries.<id>.config.webSearch`. */
export const RETIRED_PLUGIN_WEB_SEARCH_KEYS = {
  brave: ["apiKey", "baseUrl"],
  exa: ["apiKey", "baseUrl"],
  tavily: ["apiKey", "baseUrl"],
  firecrawl: ["apiKey", "baseUrl"],
  google: ["apiKey", "baseUrl"],
  xai: ["apiKey", "baseUrl"],
  moonshot: ["apiKey", "baseUrl"],
  perplexity: ["apiKey", "baseUrl", "model"],
} as const satisfies Record<string, readonly string[]>;

/** Every retired path, dotted, from the config root. */
export const RETIRED_WEB_SEARCH_KEY_PATHS: readonly string[] = [
  `tools.web.search.${RETIRED_SHARED_SEARCH_KEY}`,
  ...(Object.entries(RETIRED_LEGACY_SEARCH_BLOCK_KEYS) as [string, readonly string[]][]).flatMap(([block, keys]) =>
    keys.map((key) => `tools.web.search.${block}.${key}`),
  ),
  "tools.web.fetch.firecrawl.apiKey",
  "tools.web.fetch.firecrawl.baseUrl",
  ...(Object.entries(RETIRED_PLUGIN_WEB_SEARCH_KEYS) as [string, readonly string[]][]).flatMap(([pluginId, keys]) =>
    keys.map((key) => `plugins.entries.${pluginId}.config.webSearch.${key}`),
  ),
];

/** The top-level config key a retired path sits under. */
export type RetiredWebSearchKeyRoot = "tools" | "plugins";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The block holding a path's last segment, when every step to it is a record. */
function holderOf(root: Record<string, unknown>, segments: readonly string[]): Record<string, unknown> | undefined {
  let cursor: unknown = root;
  for (const segment of segments.slice(0, -1)) {
    if (!isRecord(cursor) || !Object.hasOwn(cursor, segment)) {
      return undefined;
    }
    cursor = cursor[segment];
  }
  return isRecord(cursor) ? cursor : undefined;
}

function pathsUnder(under: RetiredWebSearchKeyRoot | undefined): readonly string[] {
  return under
    ? RETIRED_WEB_SEARCH_KEY_PATHS.filter((path) => path.startsWith(`${under}.`))
    : RETIRED_WEB_SEARCH_KEY_PATHS;
}

/** The retired paths a config root carries, dotted; only those under `under` when given. */
export function retiredWebSearchKeysIn(root: unknown, under?: RetiredWebSearchKeyRoot): string[] {
  if (!isRecord(root)) {
    return [];
  }
  return pathsUnder(under).filter((path) => {
    const segments = path.split(".");
    const holder = holderOf(root, segments);
    return holder !== undefined && Object.hasOwn(holder, segments[segments.length - 1]);
  });
}

/**
 * Remove the retired paths from a config root in place, and each block a
 * removal left empty (`tools.web.search.gemini`, a plugin's `webSearch`).
 * Returns the paths removed, dotted; empty when there were none, in which case
 * nothing changed.
 */
export function stripRetiredWebSearchKeys(root: unknown, under?: RetiredWebSearchKeyRoot): string[] {
  const found = retiredWebSearchKeysIn(root, under);
  if (!isRecord(root)) {
    return [];
  }
  for (const path of found) {
    const segments = path.split(".");
    const holder = holderOf(root, segments);
    if (!holder) {
      continue;
    }
    delete holder[segments[segments.length - 1]];
    const parent = Object.keys(holder).length === 0 ? holderOf(root, segments.slice(0, -1)) : undefined;
    if (parent) {
      delete parent[segments[segments.length - 2]];
    }
  }
  return found;
}
