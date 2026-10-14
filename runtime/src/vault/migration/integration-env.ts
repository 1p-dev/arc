import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import type { VaultMigrationCandidate, VaultMigrationUnknownCandidate } from "./types.js";

type EnvironmentMap = Record<string, string | undefined>;

type IntegrationEnvironmentBinding = {
  envName: string;
  channelId: string;
  targetPath: string;
  kind?: VaultMigrationCandidate["kind"];
  autoActive?: boolean;
  activeWith?: readonly string[];
};

type PluginEnvironmentBinding = {
  envName: string;
  pluginId: string;
  targetPath: string;
  kind?: VaultMigrationCandidate["kind"];
  isActive: (config: Record<string, unknown>) => boolean;
};

type RuntimeEnvironmentBinding = {
  envName: string;
  providerId: string;
  consumer: string;
  precedence: number;
  kind?: VaultMigrationCandidate["kind"];
};

const INTEGRATION_ENVIRONMENT_BINDINGS: readonly IntegrationEnvironmentBinding[] = [
  {
    envName: "DISCORD_BOT_TOKEN",
    channelId: "discord",
    targetPath: "channels.discord.token",
    autoActive: true,
  },
  {
    envName: "TELEGRAM_BOT_TOKEN",
    channelId: "telegram",
    targetPath: "channels.telegram.botToken",
    autoActive: true,
  },
  {
    envName: "SLACK_BOT_TOKEN",
    channelId: "slack",
    targetPath: "channels.slack.botToken",
    autoActive: true,
  },
  {
    envName: "SLACK_APP_TOKEN",
    channelId: "slack",
    targetPath: "channels.slack.appToken",
    autoActive: true,
  },
  {
    envName: "SLACK_USER_TOKEN",
    channelId: "slack",
    targetPath: "channels.slack.userToken",
    autoActive: true,
  },
  {
    envName: "IRC_PASSWORD",
    channelId: "irc",
    targetPath: "channels.irc.password",
    kind: "password",
    activeWith: ["IRC_HOST", "IRC_NICK"],
  },
  {
    envName: "IRC_NICKSERV_PASSWORD",
    channelId: "irc",
    targetPath: "channels.irc.nickserv.password",
    kind: "password",
    activeWith: ["IRC_HOST", "IRC_NICK"],
  },
  {
    envName: "MATRIX_ACCESS_TOKEN",
    channelId: "matrix",
    targetPath: "channels.matrix.accessToken",
    activeWith: ["MATRIX_HOMESERVER"],
  },
  {
    envName: "MATRIX_PASSWORD",
    channelId: "matrix",
    targetPath: "channels.matrix.password",
    kind: "password",
    activeWith: ["MATRIX_HOMESERVER", "MATRIX_USER_ID"],
  },
  {
    envName: "MATTERMOST_BOT_TOKEN",
    channelId: "mattermost",
    targetPath: "channels.mattermost.botToken",
    activeWith: ["MATTERMOST_URL"],
  },
  {
    envName: "FEISHU_APP_SECRET",
    channelId: "feishu",
    targetPath: "channels.feishu.appSecret",
    activeWith: ["FEISHU_APP_ID"],
  },
  {
    envName: "ZALO_BOT_TOKEN",
    channelId: "zalo",
    targetPath: "channels.zalo.botToken",
  },
  {
    envName: "LINE_CHANNEL_ACCESS_TOKEN",
    channelId: "line",
    targetPath: "channels.line.channelAccessToken",
    activeWith: ["LINE_CHANNEL_SECRET"],
  },
  {
    envName: "LINE_CHANNEL_SECRET",
    channelId: "line",
    targetPath: "channels.line.channelSecret",
    activeWith: ["LINE_CHANNEL_ACCESS_TOKEN"],
  },
  {
    envName: "PLAYER_ONE_TWITCH_ACCESS_TOKEN",
    channelId: "twitch",
    targetPath: "channels.twitch.accessToken",
  },
  {
    envName: "NOSTR_PRIVATE_KEY",
    channelId: "nostr",
    targetPath: "channels.nostr.privateKey",
    kind: "private-key",
  },
  {
    envName: "NEXTCLOUD_TALK_BOT_SECRET",
    channelId: "nextcloud-talk",
    targetPath: "channels.nextcloud-talk.botSecret",
  },
  {
    envName: "MSTEAMS_APP_PASSWORD",
    channelId: "msteams",
    targetPath: "channels.msteams.appPassword",
    kind: "password",
  },
  {
    envName: "SYNOLOGY_CHAT_TOKEN",
    channelId: "synology-chat",
    targetPath: "channels.synology-chat.token",
  },
  {
    envName: "SYNOLOGY_CHAT_INCOMING_URL",
    channelId: "synology-chat",
    targetPath: "channels.synology-chat.incomingUrl",
    kind: "secret-text",
    activeWith: ["SYNOLOGY_CHAT_TOKEN"],
  },
] as const;

const RUNTIME_ENVIRONMENT_BINDINGS: readonly RuntimeEnvironmentBinding[] = [
  {
    envName: "CLAUDE_AI_SESSION_KEY",
    providerId: "anthropic-web-session",
    consumer: "provider-usage:anthropic",
    precedence: 0,
    kind: "secret-text",
  },
  {
    envName: "CLAUDE_WEB_SESSION_KEY",
    providerId: "anthropic-web-session",
    consumer: "provider-usage:anthropic",
    precedence: 1,
    kind: "secret-text",
  },
  {
    envName: "CLAUDE_WEB_COOKIE",
    providerId: "anthropic-web-session",
    consumer: "provider-usage:anthropic",
    precedence: 2,
    kind: "credential-bundle",
  },
] as const;

const PLUGIN_ENVIRONMENT_BINDINGS: readonly PluginEnvironmentBinding[] = [
  {
    envName: "TELNYX_API_KEY",
    pluginId: "voice-call",
    targetPath: "plugins.entries.voice-call.config.telnyx.apiKey",
    isActive: (config) => config.provider === "telnyx",
  },
  {
    envName: "TWILIO_AUTH_TOKEN",
    pluginId: "voice-call",
    targetPath: "plugins.entries.voice-call.config.twilio.authToken",
    isActive: (config) => config.provider === "twilio",
  },
  {
    envName: "PLIVO_AUTH_TOKEN",
    pluginId: "voice-call",
    targetPath: "plugins.entries.voice-call.config.plivo.authToken",
    isActive: (config) => config.provider === "plivo",
  },
  {
    envName: "NGROK_AUTHTOKEN",
    pluginId: "voice-call",
    targetPath: "plugins.entries.voice-call.config.tunnel.ngrokAuthToken",
    isActive: (config) => isRecord(config.tunnel) && config.tunnel.provider === "ngrok",
  },
] as const;

const INTEGRATION_ENVIRONMENT_NAMES = new Set([
  ...INTEGRATION_ENVIRONMENT_BINDINGS.map((binding) => binding.envName),
  ...PLUGIN_ENVIRONMENT_BINDINGS.map((binding) => binding.envName),
  ...RUNTIME_ENVIRONMENT_BINDINGS.map((binding) => binding.envName),
  "CHUTES_CLIENT_SECRET",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasConfiguredChannel(config: PlayerOneConfig | undefined, channelId: string): boolean {
  const channels = config?.channels as Record<string, unknown> | undefined;
  const channel = channels?.[channelId];
  return isRecord(channel) && channel.enabled !== false;
}

function configuredPlugin(config: PlayerOneConfig | undefined, pluginId: string): Record<string, unknown> | undefined {
  const plugins = config?.plugins as Record<string, unknown> | undefined;
  const entries = isRecord(plugins?.entries) ? plugins.entries : undefined;
  const entry = isRecord(entries?.[pluginId]) ? entries[pluginId] : undefined;
  if (!entry || entry.enabled === false || !isRecord(entry.config)) {
    return undefined;
  }
  return entry.config;
}

function hasEnvironmentValues(env: EnvironmentMap, names: readonly string[]): boolean {
  return names.every((name) => Boolean(env[name]?.trim()));
}

function encodeMatrixAccountId(accountId: string): string {
  return Array.from(accountId)
    .map((char) =>
      /[a-z0-9]/u.test(char) ? char.toUpperCase() : `_X${char.codePointAt(0)?.toString(16).toUpperCase() ?? "00"}_`,
    )
    .join("");
}

function decodeMatrixAccountToken(token: string): string | undefined {
  let decoded = "";
  for (let index = 0; index < token.length; ) {
    const escaped = /^_X([0-9A-F]+)_/u.exec(token.slice(index));
    if (escaped) {
      const codePoint = Number.parseInt(escaped[1] ?? "", 16);
      if (!Number.isFinite(codePoint)) {
        return undefined;
      }
      decoded += String.fromCodePoint(codePoint);
      index += escaped[0].length;
      continue;
    }
    const char = token[index];
    if (!char || !/[A-Z0-9]/u.test(char)) {
      return undefined;
    }
    decoded += char.toLowerCase();
    index += 1;
  }
  const normalized = normalizeOptionalAccountId(decoded);
  return normalized && encodeMatrixAccountId(normalized) === token ? normalized : undefined;
}

function matrixScopedBindingForEnvironmentName(name: string): IntegrationEnvironmentBinding | undefined {
  const match = /^MATRIX_(.+)_(ACCESS_TOKEN|PASSWORD)$/u.exec(name);
  if (!match) {
    return undefined;
  }
  const accountId = decodeMatrixAccountToken(match[1] ?? "");
  if (!accountId) {
    return undefined;
  }
  const password = match[2] === "PASSWORD";
  const prefix = `MATRIX_${match[1]}`;
  return {
    envName: name,
    channelId: "matrix",
    targetPath: `channels.matrix.accounts.${accountId}.${password ? "password" : "accessToken"}`,
    kind: password ? "password" : "api-key",
    activeWith: password ? [`${prefix}_HOMESERVER`, `${prefix}_USER_ID`] : [`${prefix}_HOMESERVER`],
  };
}

function bindingIsActive(params: {
  binding: IntegrationEnvironmentBinding;
  config?: PlayerOneConfig;
  env: EnvironmentMap;
}): boolean {
  return (
    params.binding.autoActive === true ||
    hasConfiguredChannel(params.config, params.binding.channelId) ||
    (params.binding.activeWith?.length ? hasEnvironmentValues(params.env, params.binding.activeWith) : false)
  );
}

function sourceValues(input: {
  env?: EnvironmentMap;
  config?: PlayerOneConfig;
}): Array<{ sourceType: "process-env" | "config-env"; values: EnvironmentMap }> {
  const configValues = input.config?.env?.vars;
  return [
    { sourceType: "process-env", values: input.env ?? process.env },
    {
      sourceType: "config-env",
      values:
        configValues && typeof configValues === "object" && !Array.isArray(configValues)
          ? (configValues as EnvironmentMap)
          : {},
    },
  ];
}

function candidateForBinding(params: {
  binding: IntegrationEnvironmentBinding;
  sourceType: "process-env" | "config-env";
  value: string;
}): VaultMigrationCandidate {
  const { binding } = params;
  const sourceId = `${params.sourceType}:${binding.envName}`;
  const consumer = `channel:${binding.channelId}`;
  const material = Buffer.from(params.value, "utf8");
  const candidate: VaultMigrationCandidate = {
    sourceId,
    sourceType: params.sourceType,
    sourceName: binding.envName,
    title: `${binding.channelId} credential from ${binding.envName} (${
      params.sourceType === "process-env" ? "process environment" : "config environment"
    })`,
    kind: binding.kind ?? "api-key",
    providers: [binding.channelId],
    consumers: [consumer],
    precedence: 0,
    status: "ready",
    tokenCredential: /TOKEN/u.test(binding.envName), // secret-scan-ok
    oauthCredential: false,
    authProfileProviders: [],
    configTargets: [binding.targetPath],
    shareWithTrustedAgents: false,
    material,
  };
  Object.defineProperty(candidate, "material", {
    value: material,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return candidate;
}

function candidateForPluginBinding(params: {
  binding: PluginEnvironmentBinding;
  sourceType: "process-env" | "config-env";
  value: string;
}): VaultMigrationCandidate {
  const { binding } = params;
  const material = Buffer.from(params.value, "utf8");
  const candidate: VaultMigrationCandidate = {
    sourceId: `${params.sourceType}:${binding.envName}`,
    sourceType: params.sourceType,
    sourceName: binding.envName,
    title: `${binding.pluginId} credential from ${binding.envName} (${
      params.sourceType === "process-env" ? "process environment" : "config environment"
    })`,
    kind: binding.kind ?? "api-key",
    providers: [binding.pluginId],
    consumers: [`plugin:${binding.pluginId}`],
    precedence: 0,
    status: "ready",
    tokenCredential: /TOKEN/u.test(binding.envName), // secret-scan-ok
    oauthCredential: false,
    authProfileProviders: [],
    configTargets: [binding.targetPath],
    shareWithTrustedAgents: false,
    material,
  };
  Object.defineProperty(candidate, "material", {
    value: material,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return candidate;
}

function candidateForRuntimeBinding(params: {
  binding: RuntimeEnvironmentBinding;
  sourceType: "process-env" | "config-env";
  value: string;
}): VaultMigrationCandidate {
  const { binding } = params;
  const material = Buffer.from(params.value, "utf8");
  const candidate: VaultMigrationCandidate = {
    sourceId: `${params.sourceType}:${binding.envName}`,
    sourceType: params.sourceType,
    sourceName: binding.envName,
    title: `Anthropic usage credential from ${binding.envName} (${
      params.sourceType === "process-env" ? "process environment" : "config environment"
    })`,
    kind: binding.kind ?? "secret-text",
    providers: [binding.providerId],
    consumers: [binding.consumer],
    precedence: binding.precedence,
    status: "ready",
    tokenCredential: false,
    oauthCredential: false,
    authProfileProviders: [],
    shareWithTrustedAgents: false,
    material,
  };
  Object.defineProperty(candidate, "material", {
    value: material,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return candidate;
}

export function isKnownIntegrationEnvironmentName(name: string): boolean {
  const normalized = name.trim().toUpperCase();
  return (
    INTEGRATION_ENVIRONMENT_NAMES.has(normalized) || matrixScopedBindingForEnvironmentName(normalized) !== undefined
  );
}

/** Discovers active channel fallbacks without loading dormant integrations. */
export function discoverIntegrationEnvironmentCandidates(
  input: {
    env?: EnvironmentMap;
    config?: PlayerOneConfig;
  } = {},
): {
  candidates: VaultMigrationCandidate[];
  unknown: VaultMigrationUnknownCandidate[];
} {
  const candidates: VaultMigrationCandidate[] = [];
  const unknown: VaultMigrationUnknownCandidate[] = [];
  for (const source of sourceValues(input)) {
    for (const binding of INTEGRATION_ENVIRONMENT_BINDINGS) {
      const value = source.values[binding.envName]?.trim();
      if (!value) {
        continue;
      }
      if (!bindingIsActive({ binding, config: input.config, env: source.values })) {
        unknown.push({
          sourceId: `${source.sourceType}:${binding.envName}`,
          sourceType: source.sourceType,
          sourceName: binding.envName,
          status: "review-required",
        });
        continue;
      }
      candidates.push(
        candidateForBinding({
          binding,
          sourceType: source.sourceType,
          value,
        }),
      );
    }
    for (const name of Object.keys(source.values).toSorted()) {
      const binding = matrixScopedBindingForEnvironmentName(name.toUpperCase());
      if (!binding) {
        continue;
      }
      const value = source.values[name]?.trim();
      if (!value) {
        continue;
      }
      if (!bindingIsActive({ binding, config: input.config, env: source.values })) {
        unknown.push({
          sourceId: `${source.sourceType}:${binding.envName}`,
          sourceType: source.sourceType,
          sourceName: binding.envName,
          status: "review-required",
        });
        continue;
      }
      candidates.push(
        candidateForBinding({
          binding,
          sourceType: source.sourceType,
          value,
        }),
      );
    }
    for (const binding of PLUGIN_ENVIRONMENT_BINDINGS) {
      const value = source.values[binding.envName]?.trim();
      if (!value) {
        continue;
      }
      const pluginConfig = configuredPlugin(input.config, binding.pluginId);
      if (!pluginConfig || !binding.isActive(pluginConfig)) {
        unknown.push({
          sourceId: `${source.sourceType}:${binding.envName}`,
          sourceType: source.sourceType,
          sourceName: binding.envName,
          status: "review-required",
        });
        continue;
      }
      candidates.push(
        candidateForPluginBinding({
          binding,
          sourceType: source.sourceType,
          value,
        }),
      );
    }
    for (const binding of RUNTIME_ENVIRONMENT_BINDINGS) {
      const value = source.values[binding.envName]?.trim();
      if (!value) {
        continue;
      }
      candidates.push(
        candidateForRuntimeBinding({
          binding,
          sourceType: source.sourceType,
          value,
        }),
      );
    }
  }
  return { candidates, unknown };
}
