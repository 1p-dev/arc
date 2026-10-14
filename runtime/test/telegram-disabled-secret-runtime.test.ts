import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramPlugin } from "../extensions/telegram/src/channel.js";
import type { ChannelId, ChannelPlugin } from "../src/channels/plugins/types.js";
import type { PlayerOneConfig } from "../src/config/config.js";
import { createChannelManager } from "../src/gateway/server-channels.js";
import { createSubsystemLogger, type SubsystemLogger, runtimeForLogger } from "../src/logging/subsystem.js";
import { createEmptyPluginRegistry, type PluginRegistry } from "../src/plugins/registry.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../src/plugins/runtime.js";
import type { RuntimeEnv } from "../src/runtime.js";

const envRef = (id: string) => ({ source: "env", provider: "default", id }) as const;

// The bot tokens below are SecretRefs, which the config schema accepts
// (TelegramAccountSchemaBase takes a SecretInput) but TelegramAccountConfig types
// as a plain string. A SecretRef that is never resolved is the whole point of
// this test, so the fixture keeps its real shape and is widened through unknown.
function createConfig(source: "account" | "inherited"): PlayerOneConfig {
  const config = {
    channels: {
      telegram: {
        ...(source === "inherited" ? { botToken: envRef("INACTIVE_TOP_LEVEL_TOKEN") } : {}),
        accounts: {
          disabled: {
            enabled: false,
            ...(source === "account" ? { botToken: envRef("INACTIVE_ACCOUNT_TOKEN") } : {}),
          },
          work: { botToken: "tok-work" },
        },
      },
    },
  };
  return config as unknown as PlayerOneConfig;
}

describe("Telegram disabled SecretRefs in runtime snapshots", () => {
  let previousRegistry: PluginRegistry | null = null;

  beforeEach(() => {
    previousRegistry = getActivePluginRegistry();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    const registry = createEmptyPluginRegistry();
    // Widened the same way the extension's own entry registers it (extensions/telegram/index.ts).
    registry.channels.push({ pluginId: telegramPlugin.id, source: "test", plugin: telegramPlugin as ChannelPlugin });
    setActivePluginRegistry(registry);
  });

  afterEach(() => {
    setActivePluginRegistry(previousRegistry ?? createEmptyPluginRegistry());
  });

  it.each(["account", "inherited"] as const)("does not resolve a disabled %s SecretRef", (source) => {
    const log = createSubsystemLogger("gateway/telegram-disabled-secret-runtime-test");
    const runtime = runtimeForLogger(log);
    const manager = createChannelManager({
      loadConfig: () => createConfig(source),
      channelLogs: { telegram: log } as Record<ChannelId, SubsystemLogger>,
      channelRuntimeEnvs: { telegram: runtime } as unknown as Record<ChannelId, RuntimeEnv>,
    });

    expect(() => manager.getRuntimeSnapshot()).not.toThrow();
    const accounts = manager.getRuntimeSnapshot().channelAccounts.telegram;
    expect(Object.keys(accounts ?? {})).toEqual(["disabled", "work"]);
    expect(accounts?.disabled).toMatchObject({
      accountId: "disabled",
      enabled: false,
      configured: true,
      lastError: "disabled",
    });
    expect(accounts?.work).toMatchObject({
      accountId: "work",
      enabled: true,
      configured: true,
    });
  });
});
