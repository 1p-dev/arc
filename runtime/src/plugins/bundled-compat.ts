import type { PluginEntryConfig } from "../config/types.plugins.js";
import type { PluginLoadOptions } from "./loader.js";

export function withBundledPluginAllowlistCompat(params: {
  config: PluginLoadOptions["config"];
  pluginIds: readonly string[];
  /**
   * Drop only these keys from `plugins.entries[id].config` for plugins injected by compat (outside `plugins.allow`).
   * Narrowed to store-owned address keys so non-address plugin config (e.g. openshell, openrouter) survives.
   */
  stripInjectedEntryConfigKeys?: readonly string[];
}): PluginLoadOptions["config"] {
  const allow = params.config?.plugins?.allow;
  if (!Array.isArray(allow) || allow.length === 0) {
    return params.config;
  }

  const allowSet = new Set(allow.map((entry) => entry.trim()).filter(Boolean));
  const injected = new Set<string>();
  for (const pluginId of params.pluginIds) {
    if (!allowSet.has(pluginId)) {
      allowSet.add(pluginId);
      injected.add(pluginId);
    }
  }

  if (injected.size === 0) {
    return params.config;
  }

  // A plugin outside `plugins.allow` is disabled in the operator's config.
  // Compat injection keeps its bundled provider code discoverable, and strips
  // only the requested address keys (e.g. a stale `baseUrl` / `api`) while
  // leaving non-address plugin config (such as openshell or openrouter) intact.
  const keysToStrip = params.stripInjectedEntryConfigKeys;
  const existingEntries = keysToStrip && keysToStrip.length > 0 ? params.config?.plugins?.entries : undefined;
  let nextEntries: Record<string, PluginEntryConfig> | undefined;
  if (existingEntries && keysToStrip) {
    for (const pluginId of injected) {
      const entry = Object.hasOwn(existingEntries, pluginId) ? existingEntries[pluginId] : undefined;
      const cfg = entry?.config;
      if (!entry || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
        continue;
      }
      let stripped = false;
      const nextCfg: Record<string, unknown> = { ...cfg };
      for (const key of keysToStrip) {
        if (Object.hasOwn(nextCfg, key)) {
          delete nextCfg[key];
          stripped = true;
        }
      }
      if (!stripped) {
        continue;
      }
      nextEntries ??= { ...existingEntries };
      if (Object.keys(nextCfg).length === 0) {
        const { config: _disabledConfig, ...rest } = entry;
        nextEntries[pluginId] = rest;
      } else {
        nextEntries[pluginId] = { ...entry, config: nextCfg };
      }
    }
  }

  return {
    ...params.config,
    plugins: {
      ...params.config?.plugins,
      allow: [...allowSet],
      ...(nextEntries ? { entries: nextEntries } : {}),
    },
  };
}

export function withBundledPluginEnablementCompat(params: {
  config: PluginLoadOptions["config"];
  pluginIds: readonly string[];
}): PluginLoadOptions["config"] {
  const existingEntries = params.config?.plugins?.entries ?? {};
  let changed = false;
  const nextEntries: Record<string, PluginEntryConfig> = { ...existingEntries };

  for (const pluginId of params.pluginIds) {
    const existing = Object.hasOwn(existingEntries, pluginId) ? existingEntries[pluginId] : undefined;
    if (existing?.enabled !== undefined) {
      continue;
    }
    nextEntries[pluginId] = existing ? { ...existing, enabled: true } : { enabled: true };
    changed = true;
  }

  if (!changed) {
    return params.config;
  }

  return {
    ...params.config,
    plugins: {
      ...params.config?.plugins,
      entries: {
        ...existingEntries,
        ...nextEntries,
      },
    },
  };
}
