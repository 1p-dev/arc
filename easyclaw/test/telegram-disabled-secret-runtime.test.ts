import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramPlugin } from "../extensions/telegram/src/channel.js";
import type { ChannelId } from "../src/channels/plugins/types.js";
import type { OpenClawConfig } from "../src/config/config.js";
import { createChannelManager } from "../src/gateway/server-channels.js";
import {
  createSubsystemLogger,
  type SubsystemLogger,
  runtimeForLogger,
} from "../src/logging/subsystem.js";
import { createEmptyPluginRegistry, type PluginRegistry } from "../src/plugins/registry.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../src/plugins/runtime.js";
import type { RuntimeEnv } from "../src/runtime.js";

const envRef = (id: string) => ({ source: "env", provider: "default", id }) as const;

function createConfig(source: "account" | "inherited"): OpenClawConfig {
  return {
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
}

describe("Telegram disabled SecretRefs in runtime snapshots", () => {
  let previousRegistry: PluginRegistry | null = null;

  beforeEach(() => {
    previousRegistry = getActivePluginRegistry();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    const registry = createEmptyPluginRegistry();
    registry.channels.push({ pluginId: telegramPlugin.id, source: "test", plugin: telegramPlugin });
    setActivePluginRegistry(registry);
  });

  afterEach(() => {
    setActivePluginRegistry(previousRegistry ?? createEmptyPluginRegistry());
  });

  it.each(["account", "inherited"] as const)(
    "does not resolve a disabled %s SecretRef",
    (source) => {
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
    },
  );
});
