import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../config/config.js";
import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const emptyAuthStore = (): AuthProfileStore => ({ version: 1, profiles: {} });
const asConfig = (value: unknown): PlayerOneConfig => value as PlayerOneConfig;
const envRef = (id: string) => ({ source: "env", provider: "default", id }) as const;

describe("extension channel secret runtime", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
  });

  it("resolves extension channel and voice-call SecretRefs before plugin config is consumed", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        channels: {
          line: {
            enabled: true,
            channelAccessToken: envRef("MIGRATED_LINE_TOKEN"),
            channelSecret: envRef("MIGRATED_LINE_SECRET"),
          },
          twitch: {
            enabled: true,
            username: "bot",
            channel: "channel",
            accessToken: envRef("MIGRATED_TWITCH_TOKEN"),
          },
        },
        plugins: {
          entries: {
            "voice-call": {
              enabled: true,
              config: {
                provider: "twilio",
                twilio: {
                  authToken: envRef("MIGRATED_TWILIO_TOKEN"),
                },
              },
            },
          },
        },
      }),
      env: {
        MIGRATED_LINE_TOKEN: "line-token",
        MIGRATED_LINE_SECRET: "line-secret",
        MIGRATED_TWITCH_TOKEN: "twitch-token", // secret-scan-ok
        MIGRATED_TWILIO_TOKEN: "twilio-token", // secret-scan-ok
      },
      agentDirs: ["/tmp/player-one-agent-main"],
      loadAuthStore: emptyAuthStore,
    });

    const channels = snapshot.config.channels as Record<string, Record<string, unknown>>;
    expect(channels.line?.channelAccessToken).toBe("line-token");
    expect(channels.line?.channelSecret).toBe("line-secret");
    expect(channels.twitch?.accessToken).toBe("twitch-token");
    const plugins = snapshot.config.plugins as {
      entries: Record<string, { config: Record<string, Record<string, unknown>> }>;
    };
    expect(plugins.entries["voice-call"]?.config.twilio?.authToken).toBe("twilio-token");
  });
});
