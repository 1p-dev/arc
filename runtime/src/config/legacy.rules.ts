import type { LegacyConfigRule } from "./legacy.shared.js";
import { isRetiredAcpxLoadPath, RETIRED_ACPX_NOTE, RETIRED_ACPX_PLUGIN_ID } from "./retired-acpx-plugin.js";
import { RETIRED_MEDIA_KEYS_NOTE, retiredMediaBlockKeys, retiredProviderImageKeys } from "./retired-media-keys.js";
import {
  hasMemorySearch,
  RETIRED_MEMORY_INDEX_NOTE,
  retiredMemoryBackendKeysIn,
  stripMemorySearch,
  stripRetiredMemoryBackendKeys,
  stripRetiredPostIndexSync,
} from "./retired-memory-search-keys.js";
import { RETIRED_ONE_PICK_DEFAULTS_KEYS, RETIRED_ONE_PICK_KEYS_NOTE } from "./retired-one-pick-keys.js";
import { RETIRED_PROVIDER_KEYS_NOTE, retiredProviderKeyPathsUnder } from "./retired-provider-keys.js";
import { RETIRED_VOICE_KEYS_NOTE, retiredVoiceKeyPathsUnder } from "./retired-voice-keys.js";
import { RETIRED_WEB_SEARCH_KEY_PATHS, RETIRED_WEB_SEARCH_KEYS_NOTE } from "./retired-web-search-keys.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function hasLegacyThreadBindingTtl(value: unknown): boolean {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, "ttlHours");
}

function hasLegacyThreadBindingTtlInAccounts(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return Object.values(value).some((entry) =>
    hasLegacyThreadBindingTtl(isRecord(entry) ? entry.threadBindings : undefined),
  );
}

function isLegacyGatewayBindHostAlias(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (
    normalized === "auto" ||
    normalized === "loopback" ||
    normalized === "lan" ||
    normalized === "tailnet" ||
    normalized === "custom"
  ) {
    return false;
  }
  return (
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    normalized === "[::]" ||
    normalized === "*" ||
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export const LEGACY_CONFIG_RULES: LegacyConfigRule[] = [
  {
    path: ["agents", "defaults", "compaction", "memoryFlush"],
    message: "agents.defaults.compaction.memoryFlush was retired and is removed automatically on load.",
  },
  {
    path: ["agents", "defaults", "contextPruning"],
    message: "agents.defaults.contextPruning was removed and is stripped automatically on load.",
  },
  {
    path: ["agents", "defaults", "compaction", "checkpointOutputAllowanceTokens"],
    message:
      "agents.defaults.compaction.checkpointOutputAllowanceTokens moved to agents.defaults.compaction.summary.tokens (auto-migrated on load).",
  },
  {
    path: ["agents", "defaults", "compaction", "triggerTokens"],
    message:
      "agents.defaults.compaction.triggerTokens was removed and is stripped automatically on load; agents.defaults.compaction.trigger takes a percentage instead.",
  },
  // The per-agent memory index's settings, retired with it on 2026-11-15 (retired-memory-search-keys.ts): accepted on
  // load, so an upgraded config loads before the boot's migration write removes them.
  {
    path: ["agents", "defaults", "memorySearch"],
    message: `agents.defaults.memorySearch was retired (${RETIRED_MEMORY_INDEX_NOTE}) and is removed automatically on load.`,
    acceptOnLoad: (root) =>
      stripMemorySearch(getRecord(getRecord(root.agents)?.defaults)) ? [["agents", "defaults", "memorySearch"]] : [],
  },
  {
    path: ["agents", "list"],
    message: `agents.list[].memorySearch was retired (${RETIRED_MEMORY_INDEX_NOTE}) and is removed automatically on load.`,
    match: (value) => Array.isArray(value) && value.some(hasMemorySearch),
    acceptOnLoad: (root) => {
      const list = getRecord(root.agents)?.list;
      return (Array.isArray(list) ? list : []).flatMap((entry, index) =>
        stripMemorySearch(entry) ? [["agents", "list", String(index), "memorySearch"]] : [],
      );
    },
  },
  {
    path: ["memorySearch"],
    message: `top-level memorySearch was retired (${RETIRED_MEMORY_INDEX_NOTE}) and is removed automatically on load.`,
    acceptOnLoad: (root) => (stripMemorySearch(root) ? [["memorySearch"]] : []),
  },
  {
    path: ["memory"],
    message: `memory.backend and memory.qmd were retired (${RETIRED_MEMORY_INDEX_NOTE}) and are removed automatically on load.`,
    match: (value) => retiredMemoryBackendKeysIn(value).length > 0,
    acceptOnLoad: (root) => stripRetiredMemoryBackendKeys(root.memory).map((key) => ["memory", key]),
  },
  {
    path: ["agents", "defaults", "compaction", "postIndexSync"],
    message: `agents.defaults.compaction.postIndexSync was retired (${RETIRED_MEMORY_INDEX_NOTE}) and is removed automatically on load.`,
    acceptOnLoad: (root) =>
      stripRetiredPostIndexSync(getRecord(getRecord(getRecord(root.agents)?.defaults)?.compaction))
        ? [["agents", "defaults", "compaction", "postIndexSync"]]
        : [],
  },
  // The one-pick model settings (routable model lists, phase 8): one rule per key, so the boot sanitizer, should the
  // migration not reach it, drops only that key. Retired in 4.0.29 and accepted on load: the boot seed carries each
  // value into its kind's list from the config as stored, and only then does the legacy migration remove it.
  ...RETIRED_ONE_PICK_DEFAULTS_KEYS.map((key) => ({
    path: ["agents", "defaults", key],
    message: `agents.defaults.${key} was retired (${RETIRED_ONE_PICK_KEYS_NOTE}) and is removed automatically on load.`,
    acceptOnLoad: (root: Record<string, unknown>) => {
      const defaults = getRecord(getRecord(root.agents)?.defaults);
      if (!defaults || !(key in defaults)) {
        return [];
      }
      delete defaults[key];
      return [["agents", "defaults", key]];
    },
  })),
  // One rule per retired path, so an issue names the exact key and the boot
  // sanitizer, should the migration not reach it (a `$include`d file), drops
  // only that key and never a whole block such as plugins.entries.
  ...RETIRED_WEB_SEARCH_KEY_PATHS.map((path) => ({
    path: path.split("."),
    message: `${path} was retired (${RETIRED_WEB_SEARCH_KEYS_NOTE}) and is removed automatically on load.`,
  })),
  // Media understanding's and image generation's endpoint and header settings
  // (phase 5). They sit in lists and under provider ids, so each rule matches
  // its block; the strict schema names each key on its own should the
  // migration not reach it.
  {
    path: ["tools", "media"],
    message: `tools.media baseUrl and headers (on each capability and each models[] entry) were retired (${RETIRED_MEDIA_KEYS_NOTE}) and are removed automatically on load.`,
    match: (value) => retiredMediaBlockKeys(value).length > 0,
  },
  {
    path: ["models", "providers"],
    message: `models.providers.*.imageBaseUrl was retired (${RETIRED_MEDIA_KEYS_NOTE}; a custom connection generates images at its own endpoint) and is removed automatically on load.`,
    match: (value) => retiredProviderImageKeys(value).length > 0,
  },
  // The last own keys, endpoints and provider choices (phase 7). The inline
  // keys sit under provider ids, so their rule matches the providers block; the
  // strict provider schema names each key on its own should the migration not
  // reach it. The plugins' keys are not in the core schema, so each is a rule
  // of its own, and a retired skill's entry is one rule each.
  {
    path: ["models", "providers"],
    message: `models.providers.*.apiKey, and a provider's or model's header named for a credential (api-key, Authorization), were retired (${RETIRED_PROVIDER_KEYS_NOTE}) and are removed automatically on load.`,
    match: (value) => retiredProviderKeyPathsUnder("models", { providers: value }).length > 0,
  },
  ...[
    ["memory-lancedb", "embedding", "apiKey"],
    ["memory-lancedb", "embedding", "baseUrl"],
    ["llm-task", "defaultProvider"],
    ["llm-task", "defaultModel"],
    ["llm-task", "defaultAuthProfileId"],
  ].map(([plugin, ...key]) => ({
    path: ["plugins", "entries", plugin, "config", ...key],
    message: `plugins.entries.${plugin}.config.${key.join(".")} was retired (${RETIRED_PROVIDER_KEYS_NOTE}) and is removed automatically on load.`,
  })),
  ...["sag", "openai-whisper-api"].map((skill) => ({
    path: ["skills", "entries", skill],
    message: `skills.entries.${skill} was retired with its skill (${RETIRED_PROVIDER_KEYS_NOTE}) and is removed automatically on load.`,
  })),
  // Voice's own key and endpoint settings (phase 6). Each rule matches the
  // smallest block it can name; the strict speech and Talk schemas name each
  // key on its own should the migration not reach it.
  {
    path: ["messages", "tts"],
    message: `messages.tts.elevenlabs and .openai apiKey and baseUrl were retired (${RETIRED_VOICE_KEYS_NOTE}) and are removed automatically on load.`,
    match: (value) => retiredVoiceKeyPathsUnder("messages", { tts: value }).length > 0,
  },
  {
    path: ["channels", "discord"],
    message: `channels.discord voice.tts (and each account's) elevenlabs and openai apiKey and baseUrl were retired (${RETIRED_VOICE_KEYS_NOTE}) and are removed automatically on load.`,
    match: (value) => retiredVoiceKeyPathsUnder("channels", { discord: value }).length > 0,
  },
  {
    path: ["talk", "apiKey"],
    message: `talk.apiKey was retired (${RETIRED_VOICE_KEYS_NOTE}) and is removed automatically on load.`,
  },
  {
    path: ["talk", "providers"],
    message: `talk.providers.*.apiKey and baseUrl were retired (${RETIRED_VOICE_KEYS_NOTE}) and are removed automatically on load.`,
    match: (value) => retiredVoiceKeyPathsUnder("talk", { providers: value }).length > 0,
  },
  // The telephony plugin's config is not in the core schema, so each key is
  // a rule of its own: a boot that must drop one drops that key, never the
  // plugin's speech or streaming block.
  ...[
    ["tts", "elevenlabs", "apiKey"],
    ["tts", "elevenlabs", "baseUrl"],
    ["tts", "openai", "apiKey"],
    ["tts", "openai", "baseUrl"],
    ["streaming", "openaiApiKey"],
  ].map((key) => ({
    path: ["plugins", "entries", "voice-call", "config", ...key],
    message: `plugins.entries.voice-call.config.${key.join(".")} was retired (${RETIRED_VOICE_KEYS_NOTE}) and is removed automatically on load.`,
  })),
  {
    path: ["whatsapp"],
    message: "whatsapp config moved to channels.whatsapp (auto-migrated on load).",
  },
  {
    path: ["telegram"],
    message: "telegram config moved to channels.telegram (auto-migrated on load).",
  },
  {
    path: ["discord"],
    message: "discord config moved to channels.discord (auto-migrated on load).",
  },
  {
    path: ["slack"],
    message: "slack config moved to channels.slack (auto-migrated on load).",
  },
  {
    path: ["signal"],
    message: "signal config moved to channels.signal (auto-migrated on load).",
  },
  {
    path: ["imessage"],
    message: "imessage config moved to channels.imessage (auto-migrated on load).",
  },
  {
    path: ["msteams"],
    message: "msteams config moved to channels.msteams (auto-migrated on load).",
  },
  {
    path: ["session", "threadBindings"],
    message: "session.threadBindings.ttlHours was renamed to session.threadBindings.idleHours (auto-migrated on load).",
    match: (value) => hasLegacyThreadBindingTtl(value),
  },
  {
    path: ["channels", "discord", "threadBindings"],
    message:
      "channels.discord.threadBindings.ttlHours was renamed to channels.discord.threadBindings.idleHours (auto-migrated on load).",
    match: (value) => hasLegacyThreadBindingTtl(value),
  },
  {
    path: ["channels", "discord", "accounts"],
    message:
      "channels.discord.accounts.<id>.threadBindings.ttlHours was renamed to channels.discord.accounts.<id>.threadBindings.idleHours (auto-migrated on load).",
    match: (value) => hasLegacyThreadBindingTtlInAccounts(value),
  },
  {
    path: ["routing", "allowFrom"],
    message: "routing.allowFrom was removed; use channels.whatsapp.allowFrom instead (auto-migrated on load).",
  },
  {
    path: ["routing", "bindings"],
    message: "routing.bindings was moved; use top-level bindings instead (auto-migrated on load).",
  },
  {
    path: ["routing", "agents"],
    message: "routing.agents was moved; use agents.list instead (auto-migrated on load).",
  },
  {
    path: ["routing", "defaultAgentId"],
    message: "routing.defaultAgentId was moved; use agents.list[].default instead (auto-migrated on load).",
  },
  {
    path: ["routing", "agentToAgent"],
    message: "routing.agentToAgent was moved; use tools.agentToAgent instead (auto-migrated on load).",
  },
  {
    path: ["routing", "groupChat", "requireMention"],
    message:
      'routing.groupChat.requireMention was removed; use channels.whatsapp/telegram/imessage groups defaults (e.g. channels.whatsapp.groups."*".requireMention) instead (auto-migrated on load).',
  },
  {
    path: ["routing", "groupChat", "mentionPatterns"],
    message:
      "routing.groupChat.mentionPatterns was moved; use agents.list[].groupChat.mentionPatterns or messages.groupChat.mentionPatterns instead (auto-migrated on load).",
  },
  {
    path: ["routing", "queue"],
    message: "routing.queue was moved; use messages.queue instead (auto-migrated on load).",
  },
  {
    path: ["routing", "transcribeAudio"],
    message: "routing.transcribeAudio was moved; use tools.media.audio.models instead (auto-migrated on load).",
  },
  {
    path: ["telegram", "requireMention"],
    message:
      'telegram.requireMention was removed; use channels.telegram.groups."*".requireMention instead (auto-migrated on load).',
  },
  {
    path: ["identity"],
    message: "identity was moved; use agents.list[].identity instead (auto-migrated on load).",
  },
  {
    path: ["agent"],
    message:
      "agent.* was moved; use agents.defaults (and tools.* for tool/elevated/exec settings) instead (auto-migrated on load).",
  },
  {
    path: ["tools", "bash"],
    message: "tools.bash was removed; use tools.exec instead (auto-migrated on load).",
  },
  {
    path: ["agent", "model"],
    message:
      "agent.model string was replaced by agents.defaults.model.primary/fallbacks and agents.defaults.models (auto-migrated on load).",
    match: (value) => typeof value === "string",
  },
  {
    path: ["agent", "imageModel"],
    message:
      "agent.imageModel string was replaced by agents.defaults.imageModel.primary/fallbacks (auto-migrated on load).",
    match: (value) => typeof value === "string",
  },
  {
    path: ["agent", "allowedModels"],
    message: "agent.allowedModels was replaced by agents.defaults.models (auto-migrated on load).",
  },
  {
    path: ["agent", "modelAliases"],
    message: "agent.modelAliases was replaced by agents.defaults.models.*.alias (auto-migrated on load).",
  },
  {
    path: ["agent", "modelFallbacks"],
    message: "agent.modelFallbacks was replaced by agents.defaults.model.fallbacks (auto-migrated on load).",
  },
  {
    path: ["agent", "imageModelFallbacks"],
    message: "agent.imageModelFallbacks was replaced by agents.defaults.imageModel.fallbacks (auto-migrated on load).",
  },
  {
    path: ["messages", "tts", "enabled"],
    message: "messages.tts.enabled was replaced by messages.tts.auto (auto-migrated on load).",
  },
  {
    path: ["gateway", "token"],
    message: "gateway.token is ignored; use gateway.auth.token instead (auto-migrated on load).",
  },
  {
    path: ["gateway", "bind"],
    message:
      "gateway.bind host aliases (for example 0.0.0.0/localhost) are legacy; use bind modes (lan/loopback/custom/tailnet/auto) instead (auto-migrated on load).",
    match: (value) => isLegacyGatewayBindHostAlias(value),
    requireSourceLiteral: true,
  },
  {
    path: ["heartbeat"],
    message:
      "top-level heartbeat is not a valid config path; use agents.defaults.heartbeat (cadence/target/model settings) or channels.defaults.heartbeat (showOk/showAlerts/useIndicator).",
  },
  // The acpx plugin was deleted when Arc's own ACP client took over every harness session (harness agents round,
  // 21 Nov 2026). Its entry and its name in the allow and deny lists only warned at every start; the boot drops them.
  // Accepted, so no reader refuses a config for it before the boot has rewritten the file: the entry is taken out on
  // load and unset by the boot's write, and the name stays in the loaded list (`acceptAsStored`), so the boot's write
  // and any other that drops it change the list the file holds.
  {
    path: ["plugins", "entries", RETIRED_ACPX_PLUGIN_ID],
    message: `plugins.entries.${RETIRED_ACPX_PLUGIN_ID} was removed with its plugin (${RETIRED_ACPX_NOTE}) and is removed automatically on load.`,
    acceptOnLoad: (root: Record<string, unknown>) => {
      const entries = getRecord(getRecord(root.plugins)?.entries);
      if (!entries || !(RETIRED_ACPX_PLUGIN_ID in entries)) {
        return [];
      }
      delete entries[RETIRED_ACPX_PLUGIN_ID];
      return [["plugins", "entries", RETIRED_ACPX_PLUGIN_ID]];
    },
  },
  ...(["allow", "deny"] as const).map((list) => ({
    path: ["plugins", list],
    message: `plugins.${list} names ${RETIRED_ACPX_PLUGIN_ID}, removed with its plugin (${RETIRED_ACPX_NOTE}); the name is removed automatically at the next start.`,
    match: (value: unknown) => Array.isArray(value) && value.includes(RETIRED_ACPX_PLUGIN_ID),
    // Not taken out on load: a loaded list without the name left every write's diff blind to it, so the boot logged
    // its removal and the file kept it, and harness_setup's removal read back as a lost write (host.example.com and mai,
    // 22 Nov 2026). Validation warns for it as a removed plugin's name (validation.ts).
    acceptAsStored: true as const,
  })),
  // Its extension's folder in plugins.load.paths, gone from the image (A-1126-25, a hosted 4.0.38 install): reported
  // so the boot migrates it even when it is all that is left. Kept as stored, as the names above are; validation warns
  // for the missing path instead of refusing (validation.ts), so no write fails on it before the boot has run.
  {
    path: ["plugins", "load", "paths"],
    message: `plugins.load.paths names the ${RETIRED_ACPX_PLUGIN_ID} extension, removed with its plugin (${RETIRED_ACPX_NOTE}); the path is removed automatically at the next start.`,
    match: (value: unknown) => Array.isArray(value) && value.some(isRetiredAcpxLoadPath),
    acceptAsStored: true as const,
  },
];
