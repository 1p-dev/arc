import { MCP_CHANNEL_ID } from "../canon/channel-ids.js";
import { normalizeChatChannelId } from "../channels/registry.js";
import type { PlayerOneConfig } from "../config/config.js";
import { coerceSecretRef, normalizeSecretInputString } from "../config/types.secrets.js";
import { DEV_FAKE_CHANNEL_GATE_REASON, DEV_FAKE_CHANNEL_ID, isDevFakeChannelEnabled } from "../dev-fake/gate.js";
import { normalizeSecretInput } from "../utils/normalize-secret-input.js";
import {
  BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES,
  BUNDLED_WEB_SEARCH_ENV_VAR_CANDIDATES,
} from "./bundled-provider-auth-env-vars.generated.js";
import {
  listBundledWebSearchProviderIdsForPlugin,
  SHARED_WEB_SEARCH_API_KEY_PROVIDER_ID,
} from "./bundled-web-search-provider-ids.js";
import type { PluginRecord } from "./registry.js";
import { defaultSlotIdForKey } from "./slots.js";

export type NormalizedPluginsConfig = {
  enabled: boolean;
  allow: string[];
  deny: string[];
  loadPaths: string[];
  slots: {
    memory?: string | null;
  };
  entries: Record<
    string,
    {
      enabled?: boolean;
      hooks?: {
        allowPromptInjection?: boolean;
      };
      subagent?: {
        allowModelOverride?: boolean;
        allowedModels?: string[];
        hasAllowedModelsConfig?: boolean;
      };
      config?: unknown;
    }
  >;
};

export const BUNDLED_ENABLED_BY_DEFAULT = new Set<string>([
  "amazon-bedrock",
  "anthropic",
  "byteplus",
  "cloudflare-ai-gateway",
  "deepseek",
  "device-pair",
  "github-copilot",
  "google",
  "huggingface",
  "kilocode",
  "kimi",
  "minimax",
  "mistral",
  "modelstudio",
  "moonshot",
  "nvidia",
  "ollama",
  "openai",
  "opencode",
  "opencode-go",
  "openrouter",
  "perplexity",
  "phone-control",
  "qianfan",
  "sglang",
  "synthetic",
  "talk-voice",
  "together",
  "venice",
  "vercel-ai-gateway",
  "vllm",
  "volcengine",
  "xai",
  "xiaomi",
  "zai",
]);

const PLUGIN_ID_ALIASES: Readonly<Record<string, string>> = {
  "openai-codex": "openai",
  "kimi-coding": "kimi",
  "minimax-portal-auth": "minimax",
};

export function normalizePluginId(id: string): string {
  const trimmed = id.trim();
  return PLUGIN_ID_ALIASES[trimmed] ?? trimmed;
}

const normalizeList = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((entry) => (typeof entry === "string" ? normalizePluginId(entry) : "")).filter(Boolean);
};

const normalizeSlotValue = (value: unknown): string | null | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.toLowerCase() === "none") {
    return null;
  }
  return trimmed;
};

const normalizePluginEntries = (entries: unknown): NormalizedPluginsConfig["entries"] => {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return {};
  }
  const normalized: NormalizedPluginsConfig["entries"] = {};
  for (const [key, value] of Object.entries(entries)) {
    const normalizedKey = normalizePluginId(key);
    if (!normalizedKey) {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      normalized[normalizedKey] = {};
      continue;
    }
    const entry = value as Record<string, unknown>;
    const hooksRaw = entry.hooks;
    const hooks =
      hooksRaw && typeof hooksRaw === "object" && !Array.isArray(hooksRaw)
        ? {
            allowPromptInjection: (hooksRaw as { allowPromptInjection?: unknown }).allowPromptInjection,
          }
        : undefined;
    const normalizedHooks =
      hooks && typeof hooks.allowPromptInjection === "boolean"
        ? {
            allowPromptInjection: hooks.allowPromptInjection,
          }
        : undefined;
    const subagentRaw = entry.subagent;
    const subagent =
      subagentRaw && typeof subagentRaw === "object" && !Array.isArray(subagentRaw)
        ? {
            allowModelOverride: (subagentRaw as { allowModelOverride?: unknown }).allowModelOverride,
            hasAllowedModelsConfig: Array.isArray((subagentRaw as { allowedModels?: unknown }).allowedModels),
            allowedModels: Array.isArray((subagentRaw as { allowedModels?: unknown }).allowedModels)
              ? ((subagentRaw as { allowedModels?: unknown }).allowedModels as unknown[])
                  .map((model) => (typeof model === "string" ? model.trim() : ""))
                  .filter(Boolean)
              : undefined,
          }
        : undefined;
    const normalizedSubagent =
      subagent &&
      (typeof subagent.allowModelOverride === "boolean" ||
        subagent.hasAllowedModelsConfig ||
        (Array.isArray(subagent.allowedModels) && subagent.allowedModels.length > 0))
        ? {
            ...(typeof subagent.allowModelOverride === "boolean"
              ? { allowModelOverride: subagent.allowModelOverride }
              : {}),
            ...(subagent.hasAllowedModelsConfig ? { hasAllowedModelsConfig: true } : {}),
            ...(Array.isArray(subagent.allowedModels) && subagent.allowedModels.length > 0
              ? { allowedModels: subagent.allowedModels }
              : {}),
          }
        : undefined;
    normalized[normalizedKey] = {
      ...normalized[normalizedKey],
      enabled: typeof entry.enabled === "boolean" ? entry.enabled : normalized[normalizedKey]?.enabled,
      hooks: normalizedHooks ?? normalized[normalizedKey]?.hooks,
      subagent: normalizedSubagent ?? normalized[normalizedKey]?.subagent,
      config: "config" in entry ? entry.config : normalized[normalizedKey]?.config,
    };
  }
  return normalized;
};

export const normalizePluginsConfig = (config?: PlayerOneConfig["plugins"]): NormalizedPluginsConfig => {
  const memorySlot = normalizeSlotValue(config?.slots?.memory);
  return {
    enabled: config?.enabled !== false,
    allow: normalizeList(config?.allow),
    deny: normalizeList(config?.deny),
    loadPaths: normalizeList(config?.load?.paths),
    slots: {
      memory: memorySlot === undefined ? defaultSlotIdForKey("memory") : memorySlot,
    },
    entries: normalizePluginEntries(config?.entries),
  };
};

const hasExplicitMemorySlot = (plugins?: PlayerOneConfig["plugins"]) =>
  Boolean(plugins?.slots && Object.prototype.hasOwnProperty.call(plugins.slots, "memory"));

const hasExplicitMemoryEntry = (plugins?: PlayerOneConfig["plugins"]) =>
  Boolean(plugins?.entries && Object.prototype.hasOwnProperty.call(plugins.entries, "memory-core"));

export const hasExplicitPluginConfig = (plugins?: PlayerOneConfig["plugins"]) => {
  if (!plugins) {
    return false;
  }
  if (typeof plugins.enabled === "boolean") {
    return true;
  }
  if (Array.isArray(plugins.allow) && plugins.allow.length > 0) {
    return true;
  }
  if (Array.isArray(plugins.deny) && plugins.deny.length > 0) {
    return true;
  }
  if (plugins.load?.paths && Array.isArray(plugins.load.paths) && plugins.load.paths.length > 0) {
    return true;
  }
  if (plugins.slots && Object.keys(plugins.slots).length > 0) {
    return true;
  }
  if (plugins.entries && Object.keys(plugins.entries).length > 0) {
    return true;
  }
  return false;
};

export function applyTestPluginDefaults(cfg: PlayerOneConfig, env: NodeJS.ProcessEnv = process.env): PlayerOneConfig {
  if (!env.VITEST) {
    return cfg;
  }
  const plugins = cfg.plugins;
  const explicitConfig = hasExplicitPluginConfig(plugins);
  if (explicitConfig) {
    if (hasExplicitMemorySlot(plugins) || hasExplicitMemoryEntry(plugins)) {
      return cfg;
    }
    return {
      ...cfg,
      plugins: {
        ...plugins,
        slots: {
          ...plugins?.slots,
          memory: "none",
        },
      },
    };
  }

  return {
    ...cfg,
    plugins: {
      ...plugins,
      enabled: false,
      slots: {
        ...plugins?.slots,
        memory: "none",
      },
    },
  };
}

export function isTestDefaultMemorySlotDisabled(cfg: PlayerOneConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.VITEST) {
    return false;
  }
  const plugins = cfg.plugins;
  if (hasExplicitMemorySlot(plugins) || hasExplicitMemoryEntry(plugins)) {
    return false;
  }
  return true;
}

/**
 * Bundled extensions every instance runs and nobody configures: today the
 * coding-harness channel (`mcp`, private-repo/1p/plans/easy-mcp/PLAN.md), through which an
 * Player One agent leaves work for a harness.
 *
 * An operator's `plugins.allow` lists what they chose to run; an extension that
 * is part of the product rather than a choice would otherwise never load on an
 * instance that has an allowlist. mai's config carried one on 2026-09-23, so
 * `send` on channel `mcp` answered "unsupported channel: mcp" there while the
 * container path, which completes its allowlist from the image, loaded it.
 *
 * The one list: read here for every install and by the container bootstrap's
 * allowlist completion. It lives in this module rather than its own because a
 * module of its own lands in the vault seam's import graph through this one.
 * A denylist entry and `plugins.entries.<id>.enabled: false` still switch it off.
 */
export const ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS: readonly string[] = [MCP_CHANNEL_ID];

export function isAlwaysAllowedBundledExtension(id: string): boolean {
  return ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS.includes(id);
}

/**
 * The plugin settings that keep a plugin from loading, by the stable code a
 * client reads and the reason the loader records (`PluginRecord.error` on a
 * disabled record). `channels.status` reports the code on a channel whose
 * plugin one of these keeps out (#760).
 */
const PLUGIN_GATE_REASONS = {
  plugins_disabled: "plugins disabled",
  denylist: "blocked by denylist",
  disabled_in_config: "disabled in config",
  not_in_allowlist: "not in allowlist",
} as const;

export type PluginGateCode = keyof typeof PLUGIN_GATE_REASONS;

/** The reason a bundled plugin that nothing switched on is off. */
const BUNDLED_DISABLED_BY_DEFAULT_REASON = "bundled (disabled by default)";

/**
 * The reason recorded on a bundled web-search plugin that its key switched on
 * (`hasBundledWebSearchPluginKey`), where it would otherwise read
 * "bundled (disabled by default)".
 */
export const ENABLED_BY_ITS_KEY_REASON = "enabled by its key";

/** The gate code for a disabled plugin's recorded reason; undefined for any
 *  other reason (disabled by default, overridden, a memory slot). */
export function pluginGateCode(reason: string | undefined): PluginGateCode | undefined {
  for (const [code, text] of Object.entries(PLUGIN_GATE_REASONS)) {
    if (reason === text) {
      return code as PluginGateCode;
    }
  }
  return undefined;
}

/**
 * The channel whose `channels.<id>.enabled: true` lifts this gate, or null when
 * setting up the channel cannot: only a bundled channel plugin kept out by the
 * allowlist alone, the case `resolveEffectiveEnableState` lets through.
 */
export function channelIdLiftingPluginGate(params: {
  id: string;
  origin: PluginRecord["origin"];
  code: PluginGateCode;
}): string | null {
  if (params.origin !== "bundled" || params.code !== "not_in_allowlist") {
    return null;
  }
  return normalizeChatChannelId(params.id);
}

export function resolveEnableState(
  id: string,
  origin: PluginRecord["origin"],
  config: NormalizedPluginsConfig,
  enabledByDefault?: boolean,
): { enabled: boolean; reason?: string } {
  if (!config.enabled) {
    return { enabled: false, reason: PLUGIN_GATE_REASONS.plugins_disabled };
  }
  if (config.deny.includes(id)) {
    return { enabled: false, reason: PLUGIN_GATE_REASONS.denylist };
  }
  const entry = config.entries[id];
  if (entry?.enabled === false) {
    return { enabled: false, reason: PLUGIN_GATE_REASONS.disabled_in_config };
  }
  const explicitlyAllowed = config.allow.includes(id);
  if (origin === "workspace" && !explicitlyAllowed && entry?.enabled !== true) {
    return { enabled: false, reason: "workspace plugin (disabled by default)" };
  }
  if (config.slots.memory === id) {
    return { enabled: true };
  }
  if (config.allow.length > 0 && !explicitlyAllowed) {
    return { enabled: false, reason: PLUGIN_GATE_REASONS.not_in_allowlist };
  }
  if (entry?.enabled === true) {
    return { enabled: true };
  }
  if (origin === "bundled" && (enabledByDefault ?? BUNDLED_ENABLED_BY_DEFAULT.has(id))) {
    return { enabled: true };
  }
  if (origin === "bundled") {
    return { enabled: false, reason: BUNDLED_DISABLED_BY_DEFAULT_REASON };
  }
  return { enabled: true };
}

export function isBundledChannelEnabledByChannelConfig(cfg: PlayerOneConfig | undefined, pluginId: string): boolean {
  if (!cfg) {
    return false;
  }
  const channelId = normalizeChatChannelId(pluginId);
  if (!channelId) {
    return false;
  }
  const channels = cfg.channels as Record<string, unknown> | undefined;
  const entry = channels?.[channelId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }
  return (entry as Record<string, unknown>).enabled === true;
}

function readRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const child = (value as Record<string, unknown>)[key];
  return child && typeof child === "object" && !Array.isArray(child) ? (child as Record<string, unknown>) : undefined;
}

function hasSecretInput(value: unknown): boolean {
  return Boolean(normalizeSecretInputString(value) || coerceSecretRef(value));
}

/**
 * Whether a bundled web-search plugin has a key to search with, read where the
 * search tool reads one (`hasWebSearchProviderCredential` in web-search/runtime.ts):
 *
 * - `plugins.entries.<id>.config.webSearch.apiKey`, a key or a Vault reference,
 *   which is how a key shared through the Vault reaches the plugin;
 * - `tools.web.search.<provider>.apiKey`, and for Brave also the shared
 *   `tools.web.search.apiKey` (`SHARED_WEB_SEARCH_API_KEY_PROVIDER_ID`);
 * - the environment variables the plugin's auth declares, and the ones its
 *   search alone reads (`webSearchEnvVars`), both from
 *   `bundled-provider-auth-env-vars.generated.ts`. They stay two lists: Perplexity
 *   searches through an OPENROUTER_API_KEY, which switches its search on but is
 *   never its chat key.
 *
 * A reference counts without being resolved, as it does for the search tool,
 * which resolves only the selected provider's. A plugin that serves no search
 * needing a key (DuckDuckGo) has none. `web-search-providers.test.ts` pins this
 * against every bundled provider's own credential reads.
 */
export function hasBundledWebSearchPluginKey(params: {
  pluginId: string;
  rootConfig?: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const providerIds = listBundledWebSearchProviderIdsForPlugin(params.pluginId);
  if (providerIds.length === 0) {
    return false;
  }
  const pluginConfig = readRecord(readRecord(params.rootConfig?.plugins, "entries"), params.pluginId)?.config;
  const search = readRecord(readRecord(params.rootConfig?.tools, "web"), "search");
  const configKeys = [
    readRecord(pluginConfig, "webSearch")?.apiKey,
    ...providerIds.map((providerId) => readRecord(search, providerId)?.apiKey),
    providerIds.includes(SHARED_WEB_SEARCH_API_KEY_PROVIDER_ID) ? search?.apiKey : undefined,
  ];
  if (configKeys.some(hasSecretInput)) {
    return true;
  }
  const authEnvVars: readonly string[] =
    BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES[
      params.pluginId as keyof typeof BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES
    ] ?? [];
  const searchEnvVars: readonly string[] =
    BUNDLED_WEB_SEARCH_ENV_VAR_CANDIDATES[params.pluginId as keyof typeof BUNDLED_WEB_SEARCH_ENV_VAR_CANDIDATES] ?? [];
  const envVars = [...authEnvVars, ...searchEnvVars];
  const env = params.env ?? process.env;
  return envVars.some((name) => Boolean(normalizeSecretInput(env[name])));
}

export function resolveEffectiveEnableState(params: {
  id: string;
  origin: PluginRecord["origin"];
  config: NormalizedPluginsConfig;
  rootConfig?: PlayerOneConfig;
  enabledByDefault?: boolean;
  /** Where a web-search plugin's key may sit in the environment; `process.env` when omitted. */
  env?: NodeJS.ProcessEnv;
}): { enabled: boolean; reason?: string } {
  // The fake operator channel (`extensions/dev-fake-channel`) is a development
  // fixture, so the dev-fake gate decides it and no plugin setting can: an
  // allowlist is neither needed on a development box nor enough anywhere else.
  // It is decided by id whatever the origin, so a copy loaded from a path is
  // held to the same gate. Plugins switched off, the denylist and
  // `entries.<id>.enabled: false` still keep it out.
  if (params.id === DEV_FAKE_CHANNEL_ID) {
    const settings = resolveEnableState(
      params.id,
      params.origin,
      { ...params.config, allow: [...params.config.allow, params.id] },
      true,
    );
    if (!settings.enabled || isDevFakeChannelEnabled()) {
      return settings;
    }
    return { enabled: false, reason: DEV_FAKE_CHANNEL_GATE_REASON };
  }
  const base = resolveEnableState(params.id, params.origin, params.config, params.enabledByDefault);
  // A bundled extension that is part of the product (`ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS`)
  // is not the operator's choice to list: an allowlist that leaves it out is
  // answered as though it were listed. Everything else still applies, the
  // denylist and `entries.<id>.enabled: false` included, because the decision is
  // made again with the id allowed rather than forced on.
  if (
    !base.enabled &&
    base.reason === PLUGIN_GATE_REASONS.not_in_allowlist &&
    params.origin === "bundled" &&
    isAlwaysAllowedBundledExtension(params.id)
  ) {
    return resolveEnableState(
      params.id,
      params.origin,
      { ...params.config, allow: [...params.config.allow, params.id] },
      params.enabledByDefault,
    );
  }
  // A bundled channel plugin (telegram, slack, discord, signal, …) gets gated out
  // two ways: the disabled-by-default rule, or -- once plugins.allow is non-empty --
  // the allowlist gate ("not in allowlist"). Either way, an operator who set
  // channels.<id>.enabled === true has explicitly asked for that channel, which is
  // exactly the trust signal the gate exists to check. Let the bundled channel
  // through so a channel enabled after boot starts without a pod restart. The
  // origin === "bundled" guard stops a third-party plugin bypassing the allowlist
  // by colliding with a channel id; deny and entries.<id>.enabled === false still
  // win, both being evaluated ahead of these reasons in resolveEnableState.
  if (
    !base.enabled &&
    params.origin === "bundled" &&
    (base.reason === BUNDLED_DISABLED_BY_DEFAULT_REASON || base.reason === PLUGIN_GATE_REASONS.not_in_allowlist) &&
    isBundledChannelEnabledByChannelConfig(params.rootConfig, params.id)
  ) {
    return { enabled: true };
  }
  // A bundled web-search plugin (brave, exa, tavily, perplexity, firecrawl, …)
  // ships disabled by default, so a key shared through the Vault, set in the
  // environment or written under tools.web.search left it off, and search fell
  // back to a keyless provider: on mai Brave stayed off with a valid key until
  // plugins.entries.brave.enabled was set by hand. Its key is the operator's
  // choice of it, as channels.<id>.enabled is a channel's, so a key found where
  // the search tool reads one switches it on, and the reason says so. It lifts
  // the default only: the denylist, entries.<id>.enabled === false and a
  // plugins.allow that leaves it out are all decided ahead of it and still win.
  // Which keyed provider searches is unchanged: tools.web.search.provider, or
  // else the auto-detect order.
  if (
    !base.enabled &&
    params.origin === "bundled" &&
    base.reason === BUNDLED_DISABLED_BY_DEFAULT_REASON &&
    hasBundledWebSearchPluginKey({ pluginId: params.id, rootConfig: params.rootConfig, env: params.env })
  ) {
    return { enabled: true, reason: ENABLED_BY_ITS_KEY_REASON };
  }
  return base;
}

export function resolveMemorySlotDecision(params: {
  id: string;
  kind?: string;
  slot: string | null | undefined;
  selectedId: string | null;
}): { enabled: boolean; reason?: string; selected?: boolean } {
  if (params.kind !== "memory") {
    return { enabled: true };
  }
  if (params.slot === null) {
    return { enabled: false, reason: "memory slot disabled" };
  }
  if (typeof params.slot === "string") {
    if (params.slot === params.id) {
      return { enabled: true, selected: true };
    }
    return {
      enabled: false,
      reason: `memory slot set to "${params.slot}"`,
    };
  }
  if (params.selectedId && params.selectedId !== params.id) {
    return {
      enabled: false,
      reason: `memory slot already filled by "${params.selectedId}"`,
    };
  }
  return { enabled: true, selected: true };
}
