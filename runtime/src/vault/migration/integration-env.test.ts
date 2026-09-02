import { describe, expect, it } from "vitest";
import { discoverIntegrationEnvironmentCandidates } from "./integration-env.js";

describe("integration environment vault discovery", () => {
  it("discovers environment-auto-enabled core channels", () => {
    const discovered = discoverIntegrationEnvironmentCandidates({
      env: {
        DISCORD_BOT_TOKEN: "discord-token", // secret-scan-ok
        SLACK_BOT_TOKEN: "slack-token",
      },
      config: {},
    });

    expect(discovered.unknown).toEqual([]);
    expect(discovered.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceName: "DISCORD_BOT_TOKEN",
          consumers: ["channel:discord"],
          configTargets: ["channels.discord.token"],
          authProfileProviders: [],
          shareWithTrustedAgents: false,
        }),
        expect.objectContaining({
          sourceName: "SLACK_BOT_TOKEN",
          consumers: ["channel:slack"],
          configTargets: ["channels.slack.botToken"],
        }),
      ]),
    );
    expect(JSON.stringify(discovered)).not.toContain("discord-token");
    expect(JSON.stringify(discovered)).not.toContain("slack-token");
  });

  it("discovers configured extension channels and defers dormant ones", () => {
    const discovered = discoverIntegrationEnvironmentCandidates({
      env: {
        LINE_CHANNEL_ACCESS_TOKEN: "line-token",
        LINE_CHANNEL_SECRET: "line-secret",
        NOSTR_PRIVATE_KEY: "nostr-key",
      },
      config: {
        channels: {
          line: { enabled: true },
        },
      },
    });

    expect(discovered.candidates.map((candidate) => candidate.sourceName).toSorted()).toEqual([
      "LINE_CHANNEL_ACCESS_TOKEN",
      "LINE_CHANNEL_SECRET",
    ]);
    expect(discovered.unknown).toEqual([
      expect.objectContaining({
        sourceName: "NOSTR_PRIVATE_KEY",
        status: "review-required",
      }),
    ]);
  });

  it("discovers global and account-scoped Matrix environment credentials", () => {
    const discovered = discoverIntegrationEnvironmentCandidates({
      env: {
        MATRIX_HOMESERVER: "https://matrix.example.test",
        MATRIX_ACCESS_TOKEN: "global-token", // secret-scan-ok
        MATRIX_OPS_X2D_PROD_HOMESERVER: "https://matrix.example.test",
        MATRIX_OPS_X2D_PROD_USER_ID: "@bot:example.test",
        MATRIX_OPS_X2D_PROD_PASSWORD: "named-password", // secret-scan-ok
      },
    });

    expect(discovered.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceName: "MATRIX_ACCESS_TOKEN",
          configTargets: ["channels.matrix.accessToken"],
        }),
        expect.objectContaining({
          sourceName: "MATRIX_OPS_X2D_PROD_PASSWORD",
          kind: "password",
          configTargets: ["channels.matrix.accounts.ops-prod.password"],
        }),
      ]),
    );
  });

  it("migrates Synology's token-bearing incoming webhook only for an active channel", () => {
    const discovered = discoverIntegrationEnvironmentCandidates({
      env: {
        SYNOLOGY_CHAT_TOKEN: "synology-token", // secret-scan-ok
        SYNOLOGY_CHAT_INCOMING_URL: "https://nas.example.test/webapi/entry.cgi?token=secret",
      },
      config: { channels: { "synology-chat": { enabled: true } } },
    });

    expect(discovered.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceName: "SYNOLOGY_CHAT_INCOMING_URL",
          kind: "secret-text",
          configTargets: ["channels.synology-chat.incomingUrl"],
          consumers: ["channel:synology-chat"],
        }),
      ]),
    );
  });

  it("discovers observed Claude web-session fallbacks without creating model auth profiles", () => {
    const discovered = discoverIntegrationEnvironmentCandidates({
      env: {
        CLAUDE_AI_SESSION_KEY: "sk-ant-primary",
        CLAUDE_WEB_COOKIE: "sessionKey=sk-ant-cookie",
      },
    });

    expect(discovered.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceName: "CLAUDE_AI_SESSION_KEY",
          providers: ["anthropic-web-session"],
          consumers: ["provider-usage:anthropic"],
          precedence: 0,
          authProfileProviders: [],
        }),
        expect.objectContaining({
          sourceName: "CLAUDE_WEB_COOKIE",
          kind: "credential-bundle",
          precedence: 2,
        }),
      ]),
    );
    expect(JSON.stringify(discovered)).not.toContain("sk-ant-primary");
    expect(JSON.stringify(discovered)).not.toContain("sk-ant-cookie");
  });

  it("keeps process and config environment values as separate collision candidates", () => {
    const discovered = discoverIntegrationEnvironmentCandidates({
      env: { TELEGRAM_BOT_TOKEN: "process-token" }, // secret-scan-ok
      config: { env: { vars: { TELEGRAM_BOT_TOKEN: "config-token" } } }, // secret-scan-ok
    });

    expect(discovered.candidates.map((candidate) => candidate.sourceId).toSorted()).toEqual([
      "config-env:TELEGRAM_BOT_TOKEN",
      "process-env:TELEGRAM_BOT_TOKEN",
    ]);
  });

  it("discovers only the active voice-call provider environment credential", () => {
    const discovered = discoverIntegrationEnvironmentCandidates({
      env: {
        TELNYX_API_KEY: "unused-telnyx-key", // secret-scan-ok
        TWILIO_AUTH_TOKEN: "active-twilio-token", // secret-scan-ok
      },
      config: {
        plugins: {
          entries: {
            "voice-call": {
              enabled: true,
              config: { provider: "twilio" },
            },
          },
        },
      },
    });

    expect(discovered.candidates).toEqual([
      expect.objectContaining({
        sourceName: "TWILIO_AUTH_TOKEN",
        consumers: ["plugin:voice-call"],
        configTargets: ["plugins.entries.voice-call.config.twilio.authToken"],
      }),
    ]);
    expect(discovered.unknown).toEqual([
      expect.objectContaining({ sourceName: "TELNYX_API_KEY", status: "review-required" }),
    ]);
  });
});
