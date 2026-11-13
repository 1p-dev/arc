import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

const callGateway = vi.fn();

vi.mock("../gateway/call.js", () => ({
  callGateway,
}));

vi.mock("../utils/message-channel.js", () => ({
  GATEWAY_CLIENT_MODES: { CLI: "cli" },
  GATEWAY_CLIENT_NAMES: { CLI: "cli" },
}));

let resolveCommandSecretRefsViaGateway: typeof import("./command-secret-gateway.js").resolveCommandSecretRefsViaGateway;

beforeEach(async () => {
  vi.resetModules();
  ({ resolveCommandSecretRefsViaGateway } = await import("./command-secret-gateway.js"));
  callGateway.mockReset();
});

// The sample targets are cron.webhookToken (a fixed path) and skills.entries.*.apiKey
// (a wildcard). They were talk.apiKey and talk.providers.*.apiKey until Talk's own
// key was retired for the provider's connection (one-provider-connection, phase 6).
describe("resolveCommandSecretRefsViaGateway", () => {
  function makeTalkApiKeySecretRefConfig(envKey: string): PlayerOneConfig {
    return {
      cron: {
        webhookToken: { source: "env", provider: "default", id: envKey },
      },
    } as PlayerOneConfig;
  }

  async function withEnvValue(envKey: string, value: string | undefined, fn: () => Promise<void>): Promise<void> {
    const priorValue = process.env[envKey];
    if (value === undefined) {
      delete process.env[envKey];
    } else {
      process.env[envKey] = value;
    }
    try {
      await fn();
    } finally {
      if (priorValue === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = priorValue;
      }
    }
  }

  async function resolveTalkApiKey(params: {
    envKey: string;
    commandName?: string;
    mode?: "enforce_resolved" | "read_only_status";
  }) {
    return resolveCommandSecretRefsViaGateway({
      config: makeTalkApiKeySecretRefConfig(params.envKey),
      commandName: params.commandName ?? "memory status",
      targetIds: new Set(["cron.webhookToken"]),
      mode: params.mode,
    });
  }

  function expectTalkApiKeySecretRef(result: Awaited<ReturnType<typeof resolveTalkApiKey>>, envKey: string) {
    expect(result.resolvedConfig.cron?.webhookToken).toEqual({
      source: "env",
      provider: "default",
      id: envKey,
    });
  }

  it("returns config unchanged when no target SecretRefs are configured", async () => {
    const config = {
      cron: {
        webhookToken: "plain", // pragma: allowlist secret
      },
    } as PlayerOneConfig;
    const result = await resolveCommandSecretRefsViaGateway({
      config,
      commandName: "memory status",
      targetIds: new Set(["cron.webhookToken"]),
    });
    expect(result.resolvedConfig).toEqual(config);
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("skips gateway resolution when all configured target refs are inactive", async () => {
    const config = {
      gateway: {
        auth: {
          mode: "token",
          password: { source: "env", provider: "default", id: "INACTIVE_GATEWAY_PASSWORD" },
        },
      },
    } as unknown as PlayerOneConfig;

    const result = await resolveCommandSecretRefsViaGateway({
      config,
      commandName: "status",
      targetIds: new Set(["gateway.auth.password"]),
    });

    expect(callGateway).not.toHaveBeenCalled();
    expect(result.resolvedConfig).toEqual(config);
    expect(result.diagnostics).toEqual([expect.stringContaining("gateway.auth.password")]);
  });

  it("hydrates requested SecretRef targets from gateway snapshot assignments", async () => {
    callGateway.mockResolvedValueOnce({
      assignments: [
        {
          path: "cron.webhookToken",
          pathSegments: ["cron", "webhookToken"],
          value: "sk-live",
        },
      ],
      diagnostics: [],
    });
    const config = {
      cron: {
        webhookToken: { source: "env", provider: "default", id: "TALK_API_KEY" },
      },
    } as PlayerOneConfig;
    const result = await resolveCommandSecretRefsViaGateway({
      config,
      commandName: "memory status",
      targetIds: new Set(["cron.webhookToken"]),
    });
    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        method: "secrets.resolve",
        requiredMethods: ["secrets.resolve"],
        params: {
          commandName: "memory status",
          targetIds: ["cron.webhookToken"],
        },
      }),
    );
    expect(result.resolvedConfig.cron?.webhookToken).toBe("sk-live");
  });

  it("enforces unresolved checks only for allowed paths when provided", async () => {
    callGateway.mockResolvedValueOnce({
      assignments: [
        {
          path: "channels.discord.accounts.ops.token",
          pathSegments: ["channels", "discord", "accounts", "ops", "token"],
          value: "ops-token",
        },
      ],
      diagnostics: [],
    });

    const result = await resolveCommandSecretRefsViaGateway({
      config: {
        channels: {
          discord: {
            accounts: {
              ops: {
                token: { source: "env", provider: "default", id: "DISCORD_OPS_TOKEN" },
              },
              chat: {
                token: { source: "env", provider: "default", id: "DISCORD_CHAT_TOKEN" },
              },
            },
          },
        },
      } as PlayerOneConfig,
      commandName: "message",
      targetIds: new Set(["channels.discord.accounts.*.token"]),
      allowedPaths: new Set(["channels.discord.accounts.ops.token"]),
    });

    expect(result.resolvedConfig.channels?.discord?.accounts?.ops?.token).toBe("ops-token");
    expect(result.targetStatesByPath).toEqual({
      "channels.discord.accounts.ops.token": "resolved_gateway",
    });
    expect(result.hadUnresolvedTargets).toBe(false);
  });

  it("fails fast when gateway-backed resolution is unavailable", async () => {
    const envKey = "TALK_API_KEY_FAILFAST";
    const priorValue = process.env[envKey];
    delete process.env[envKey];
    callGateway.mockRejectedValueOnce(new Error("gateway closed"));
    try {
      await expect(
        resolveCommandSecretRefsViaGateway({
          config: {
            cron: {
              webhookToken: { source: "env", provider: "default", id: envKey },
            },
          } as PlayerOneConfig,
          commandName: "memory status",
          targetIds: new Set(["cron.webhookToken"]),
        }),
      ).rejects.toThrow(/failed to resolve secrets from the active gateway snapshot/i);
    } finally {
      if (priorValue === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = priorValue;
      }
    }
  });

  it("falls back to local resolution when gateway secrets.resolve is unavailable", async () => {
    const priorValue = process.env.TALK_API_KEY;
    process.env.TALK_API_KEY = "local-fallback-key"; // pragma: allowlist secret
    callGateway.mockRejectedValueOnce(new Error("gateway closed"));
    try {
      const result = await resolveCommandSecretRefsViaGateway({
        config: {
          cron: {
            webhookToken: { source: "env", provider: "default", id: "TALK_API_KEY" },
          },
          secrets: {
            providers: {
              default: { source: "env" },
            },
          },
        } as PlayerOneConfig,
        commandName: "memory status",
        targetIds: new Set(["cron.webhookToken"]),
      });

      expect(result.resolvedConfig.cron?.webhookToken).toBe("local-fallback-key");
      expect(result.diagnostics.some((entry) => entry.includes("gateway secrets.resolve unavailable"))).toBe(true);
      expect(result.diagnostics.some((entry) => entry.includes("resolved command secrets locally"))).toBe(true);
    } finally {
      if (priorValue === undefined) {
        delete process.env.TALK_API_KEY;
      } else {
        process.env.TALK_API_KEY = priorValue;
      }
    }
  });

  it("resolves no retired web search or web fetch key: they run on the provider's connection", async () => {
    const config = {
      tools: {
        web: {
          search: { gemini: { apiKey: { source: "env", provider: "default", id: "RETIRED_SEARCH_KEY" } } },
          fetch: { firecrawl: { apiKey: { source: "env", provider: "default", id: "RETIRED_FETCH_KEY" } } },
        },
      },
    } as unknown as PlayerOneConfig;

    const result = await resolveCommandSecretRefsViaGateway({
      config,
      commandName: "agent",
      targetIds: new Set(["tools.web.search.gemini.apiKey", "tools.web.fetch.firecrawl.apiKey"]),
    });

    expect(callGateway).not.toHaveBeenCalled();
    expect(result.resolvedConfig).toBe(config);
    expect(result.targetStatesByPath).toEqual({});
  });

  it("returns a version-skew hint when gateway does not support secrets.resolve", async () => {
    const envKey = "TALK_API_KEY_UNSUPPORTED";
    callGateway.mockRejectedValueOnce(new Error("unknown method: secrets.resolve"));
    await withEnvValue(envKey, undefined, async () => {
      await expect(resolveTalkApiKey({ envKey })).rejects.toThrow(/does not support secrets\.resolve/i);
    });
  });

  it("returns a version-skew hint when required-method capability check fails", async () => {
    const envKey = "TALK_API_KEY_REQUIRED_METHOD";
    callGateway.mockRejectedValueOnce(
      new Error('active gateway does not support required method "secrets.resolve" for "secrets.resolve".'),
    );
    await withEnvValue(envKey, undefined, async () => {
      await expect(resolveTalkApiKey({ envKey })).rejects.toThrow(/does not support secrets\.resolve/i);
    });
  });

  it("fails when gateway returns an invalid secrets.resolve payload", async () => {
    callGateway.mockResolvedValueOnce({
      assignments: "not-an-array",
      diagnostics: [],
    });
    await expect(
      resolveCommandSecretRefsViaGateway({
        config: {
          cron: {
            webhookToken: { source: "env", provider: "default", id: "TALK_API_KEY" },
          },
        } as PlayerOneConfig,
        commandName: "memory status",
        targetIds: new Set(["cron.webhookToken"]),
      }),
    ).rejects.toThrow(/invalid secrets\.resolve payload/i);
  });

  it("fails when gateway assignment path does not exist in local config", async () => {
    callGateway.mockResolvedValueOnce({
      assignments: [
        {
          path: "skills.entries.elevenlabs.apiKey",
          pathSegments: ["skills", "entries", "elevenlabs", "apiKey"],
          value: "sk-live",
        },
      ],
      diagnostics: [],
    });
    await expect(
      resolveCommandSecretRefsViaGateway({
        config: {
          cron: {
            webhookToken: { source: "env", provider: "default", id: "TALK_API_KEY" },
          },
        } as PlayerOneConfig,
        commandName: "memory status",
        targetIds: new Set(["cron.webhookToken"]),
      }),
    ).rejects.toThrow(/Path segment does not exist/i);
  });

  it("fails when configured refs remain unresolved after gateway assignments are applied", async () => {
    const envKey = "TALK_API_KEY_STRICT_UNRESOLVED";
    callGateway.mockResolvedValueOnce({
      assignments: [],
      diagnostics: [],
    });

    await withEnvValue(envKey, undefined, async () => {
      await expect(resolveTalkApiKey({ envKey })).rejects.toThrow(
        /cron\.webhookToken is unresolved in the active runtime snapshot/i,
      );
    });
  });

  it("allows unresolved refs when gateway diagnostics mark the target as inactive", async () => {
    callGateway.mockResolvedValueOnce({
      assignments: [],
      diagnostics: [
        "cron.webhookToken: secret ref is configured on an inactive surface; skipping command-time assignment.",
      ],
    });

    const result = await resolveTalkApiKey({ envKey: "TALK_API_KEY" });

    expectTalkApiKeySecretRef(result, "TALK_API_KEY");
    expect(result.diagnostics).toEqual([
      "cron.webhookToken: secret ref is configured on an inactive surface; skipping command-time assignment.",
    ]);
  });

  it("uses inactiveRefPaths from structured response without parsing diagnostic text", async () => {
    callGateway.mockResolvedValueOnce({
      assignments: [],
      diagnostics: ["talk api key inactive"],
      inactiveRefPaths: ["cron.webhookToken"],
    });

    const result = await resolveTalkApiKey({ envKey: "TALK_API_KEY" });

    expectTalkApiKeySecretRef(result, "TALK_API_KEY");
    expect(result.diagnostics).toEqual(["talk api key inactive"]);
  });

  it("allows unresolved wildcard refs when gateway marks concrete paths inactive", async () => {
    callGateway.mockResolvedValueOnce({
      assignments: [],
      diagnostics: ["talk provider ref inactive"],
      inactiveRefPaths: ["skills.entries.elevenlabs.apiKey"],
    });

    const config = {
      skills: {
        entries: {
          elevenlabs: { apiKey: { source: "env", provider: "default", id: "MISSING_TALK_PROVIDER_KEY" } },
        },
      },
    } as unknown as PlayerOneConfig;

    const result = await resolveCommandSecretRefsViaGateway({
      config,
      commandName: "talk",
      targetIds: new Set(["skills.entries.*.apiKey"]),
    });

    expect(result.resolvedConfig.skills?.entries?.elevenlabs?.apiKey).toEqual({
      source: "env",
      provider: "default",
      id: "MISSING_TALK_PROVIDER_KEY",
    });
    expect(result.diagnostics).toEqual(["talk provider ref inactive"]);
  });

  it("degrades unresolved refs in read-only status mode instead of throwing", async () => {
    const envKey = "TALK_API_KEY_SUMMARY_MISSING";
    callGateway.mockResolvedValueOnce({
      assignments: [],
      diagnostics: [],
    });
    await withEnvValue(envKey, undefined, async () => {
      const result = await resolveTalkApiKey({
        envKey,
        commandName: "status",
        mode: "read_only_status",
      });
      expect(result.resolvedConfig.cron?.webhookToken).toBeUndefined();
      expect(result.hadUnresolvedTargets).toBe(true);
      expect(result.targetStatesByPath["cron.webhookToken"]).toBe("unresolved");
      expect(
        result.diagnostics.some((entry) => entry.includes("cron.webhookToken is unavailable in this command path")),
      ).toBe(true);
    });
  });

  it("accepts legacy summary mode as a read-only alias", async () => {
    const envKey = "TALK_API_KEY_LEGACY_SUMMARY_MISSING";
    callGateway.mockResolvedValueOnce({
      assignments: [],
      diagnostics: [],
    });
    await withEnvValue(envKey, undefined, async () => {
      const result = await resolveCommandSecretRefsViaGateway({
        config: makeTalkApiKeySecretRefConfig(envKey),
        commandName: "status",
        targetIds: new Set(["cron.webhookToken"]),
        mode: "summary",
      });
      expect(result.resolvedConfig.cron?.webhookToken).toBeUndefined();
      expect(result.hadUnresolvedTargets).toBe(true);
      expect(result.targetStatesByPath["cron.webhookToken"]).toBe("unresolved");
    });
  });

  it("uses targeted local fallback after an incomplete gateway snapshot", async () => {
    const envKey = "TALK_API_KEY_PARTIAL_GATEWAY";
    callGateway.mockResolvedValueOnce({
      assignments: [],
      diagnostics: [],
    });
    await withEnvValue(envKey, "recovered-locally", async () => {
      const result = await resolveTalkApiKey({
        envKey,
        commandName: "status",
        mode: "read_only_status",
      });
      expect(result.resolvedConfig.cron?.webhookToken).toBe("recovered-locally");
      expect(result.hadUnresolvedTargets).toBe(false);
      expect(result.targetStatesByPath["cron.webhookToken"]).toBe("resolved_local");
      expect(
        result.diagnostics.some((entry) =>
          entry.includes("resolved 1 secret path locally after the gateway snapshot was incomplete"),
        ),
      ).toBe(true);
    });
  });

  it("limits strict local fallback analysis to unresolved gateway paths", async () => {
    const gatewayResolvedKey = "TALK_API_KEY_PARTIAL_GATEWAY_RESOLVED";
    const locallyRecoveredKey = "TALK_API_KEY_PARTIAL_GATEWAY_LOCAL";
    const priorGatewayResolvedValue = process.env[gatewayResolvedKey];
    const priorLocallyRecoveredValue = process.env[locallyRecoveredKey];
    delete process.env[gatewayResolvedKey];
    process.env[locallyRecoveredKey] = "recovered-locally";
    callGateway.mockResolvedValueOnce({
      assignments: [
        {
          path: "cron.webhookToken",
          pathSegments: ["cron", "webhookToken"],
          value: "resolved-by-gateway",
        },
      ],
      diagnostics: [],
    });

    try {
      const result = await resolveCommandSecretRefsViaGateway({
        config: {
          cron: {
            webhookToken: { source: "env", provider: "default", id: gatewayResolvedKey },
          },
          skills: {
            entries: {
              elevenlabs: {
                apiKey: { source: "env", provider: "default", id: locallyRecoveredKey },
              },
            },
          },
        } as PlayerOneConfig,
        commandName: "message send",
        targetIds: new Set(["cron.webhookToken", "skills.entries.*.apiKey"]),
      });

      expect(result.resolvedConfig.cron?.webhookToken).toBe("resolved-by-gateway");
      expect(result.resolvedConfig.skills?.entries?.elevenlabs?.apiKey).toBe("recovered-locally");
      expect(result.hadUnresolvedTargets).toBe(false);
      expect(result.targetStatesByPath["cron.webhookToken"]).toBe("resolved_gateway");
      expect(result.targetStatesByPath["skills.entries.elevenlabs.apiKey"]).toBe("resolved_local");
    } finally {
      if (priorGatewayResolvedValue === undefined) {
        delete process.env[gatewayResolvedKey];
      } else {
        process.env[gatewayResolvedKey] = priorGatewayResolvedValue;
      }
      if (priorLocallyRecoveredValue === undefined) {
        delete process.env[locallyRecoveredKey];
      } else {
        process.env[locallyRecoveredKey] = priorLocallyRecoveredValue;
      }
    }
  });

  it("limits local fallback to targeted refs in read-only modes", async () => {
    const talkEnvKey = "TALK_API_KEY_TARGET_ONLY";
    const gatewayEnvKey = "GATEWAY_PASSWORD_UNRELATED";
    const priorTalkValue = process.env[talkEnvKey];
    const priorGatewayValue = process.env[gatewayEnvKey];
    process.env[talkEnvKey] = "target-only";
    delete process.env[gatewayEnvKey];
    callGateway.mockRejectedValueOnce(new Error("gateway closed"));

    try {
      const result = await resolveCommandSecretRefsViaGateway({
        config: {
          cron: {
            webhookToken: { source: "env", provider: "default", id: talkEnvKey },
          },
          gateway: {
            auth: {
              password: { source: "env", provider: "default", id: gatewayEnvKey },
            },
          },
        } as PlayerOneConfig,
        commandName: "status",
        targetIds: new Set(["cron.webhookToken"]),
        mode: "read_only_status",
      });

      expect(result.resolvedConfig.cron?.webhookToken).toBe("target-only");
      expect(result.hadUnresolvedTargets).toBe(false);
      expect(result.targetStatesByPath["cron.webhookToken"]).toBe("resolved_local");
    } finally {
      if (priorTalkValue === undefined) {
        delete process.env[talkEnvKey];
      } else {
        process.env[talkEnvKey] = priorTalkValue;
      }
      if (priorGatewayValue === undefined) {
        delete process.env[gatewayEnvKey];
      } else {
        process.env[gatewayEnvKey] = priorGatewayValue;
      }
    }
  });

  it("degrades unresolved refs in read-only operational mode", async () => {
    const envKey = "TALK_API_KEY_OPERATIONAL_MISSING";
    const priorValue = process.env[envKey];
    delete process.env[envKey];
    callGateway.mockRejectedValueOnce(new Error("gateway closed"));

    try {
      const result = await resolveCommandSecretRefsViaGateway({
        config: {
          cron: {
            webhookToken: { source: "env", provider: "default", id: envKey },
          },
        } as PlayerOneConfig,
        commandName: "channels resolve",
        targetIds: new Set(["cron.webhookToken"]),
        mode: "read_only_operational",
      });

      expect(result.resolvedConfig.cron?.webhookToken).toBeUndefined();
      expect(result.hadUnresolvedTargets).toBe(true);
      expect(result.targetStatesByPath["cron.webhookToken"]).toBe("unresolved");
      expect(result.diagnostics.some((entry) => entry.includes("attempted local command-secret resolution"))).toBe(
        true,
      );
    } finally {
      if (priorValue === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = priorValue;
      }
    }
  });
});
