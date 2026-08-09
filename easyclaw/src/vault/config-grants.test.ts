import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { collectConfigVaultGrantTargets, reconcileConfigVaultGrants } from "./config-grants.js";

const vaultRef = (id: string) => ({ source: "vault", provider: "easy", id });
const asConfig = (value: unknown): OpenClawConfig => value as OpenClawConfig;
const context = {
  principalType: "operator",
  principalId: "test",
  operator: true,
  consumer: "test",
  purpose: "test",
} as const;

describe("collectConfigVaultGrantTargets", () => {
  it("uses the runtime consumer mapping for providers, channels and channel accounts", () => {
    const targets = collectConfigVaultGrantTargets(
      asConfig({
        plugins: {
          entries: {
            tavily: { enabled: true, config: { webSearch: { apiKey: vaultRef("item-tavily") } } },
            "voice-call": {
              enabled: true,
              config: { twilio: { authToken: vaultRef("item-voice-call") } },
            },
          },
        },
        channels: {
          slack: {
            botToken: vaultRef("item-bot"),
            accounts: { work: { appToken: vaultRef("item-work-app") } },
          },
        },
      }),
    );

    expect(targets).toEqual([
      {
        itemId: "item-work-app",
        principalId: "channel:slack:work",
        configPath: "channels.slack.accounts.work.appToken",
      },
      {
        itemId: "item-bot",
        principalId: "channel:slack",
        configPath: "channels.slack.botToken",
      },
      {
        itemId: "item-voice-call",
        principalId: "plugin:voice-call",
        configPath: "plugins.entries.voice-call.config.twilio.authToken",
      },
      {
        itemId: "item-tavily",
        principalId: "provider:tavily",
        configPath: "plugins.entries.tavily.config.webSearch.apiKey",
      },
    ]);
  });

  it("ignores inline, non-native and unregistered config values", () => {
    const targets = collectConfigVaultGrantTargets(
      asConfig({
        channels: {
          slack: {
            botToken: "inline-token", // secret-scan-ok: fixture asserting inline values are skipped
            appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
          },
        },
        gateway: { unknownCredential: vaultRef("item-unknown") },
      }),
    );

    expect(targets).toEqual([]);
  });

  it("deduplicates one item and principal referenced by several registered paths", () => {
    const targets = collectConfigVaultGrantTargets(
      asConfig({
        channels: {
          slack: {
            botToken: vaultRef("same"),
            appToken: vaultRef("same"),
          },
        },
      }),
    );

    expect(targets).toHaveLength(1);
  });
});

describe("reconcileConfigVaultGrants", () => {
  const config = asConfig({
    plugins: {
      entries: { tavily: { config: { webSearch: { apiKey: vaultRef("item-tavily") } } } },
    },
  });

  it("does not initialize Vault when config has no native refs", async () => {
    const getService = vi.fn(async () => {
      throw new Error("Vault should not be initialized");
    });

    const result = await reconcileConfigVaultGrants({
      getService,
      context,
      config: {},
    });

    expect(getService).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: [], alreadyGranted: 0, blocked: [], failures: [] });
  });

  it("adds a missing integration use grant", async () => {
    const grantItem = vi.fn().mockResolvedValue(undefined);
    const service = {
      listItemGrants: vi.fn().mockResolvedValue([
        {
          principalType: "project",
          principalId: "project-a",
          effect: "allow",
          actions: ["discover", "use"],
        },
      ]),
      grantItem,
    } as never;

    const result = await reconcileConfigVaultGrants({
      getService: async () => service,
      context,
      config,
    });

    expect(grantItem).toHaveBeenCalledWith(context, {
      itemId: "item-tavily",
      principalType: "integration",
      principalId: "provider:tavily",
      projectId: null,
      actions: ["use"],
    });
    expect(result.granted).toHaveLength(1);
    expect(result.blocked).toEqual([]);
    expect(result.failures).toEqual([]);
  });

  it("is idempotent when the integration use grant already exists", async () => {
    const grantItem = vi.fn();
    const service = {
      listItemGrants: vi.fn().mockResolvedValue([
        {
          principalType: "integration",
          principalId: "provider:tavily",
          effect: "allow",
          actions: ["use"],
        },
      ]),
      grantItem,
    } as never;

    const result = await reconcileConfigVaultGrants({
      getService: async () => service,
      context,
      config,
    });

    expect(grantItem).not.toHaveBeenCalled();
    expect(result.alreadyGranted).toBe(1);
  });

  it("honors a currently active expiring integration grant", async () => {
    const grantItem = vi.fn();
    const service = {
      listItemGrants: vi.fn().mockResolvedValue([
        {
          principalType: "integration",
          principalId: "provider:tavily",
          effect: "allow",
          actions: ["use"],
          expiresAt: Date.now() + 60_000,
        },
      ]),
      grantItem,
    } as never;

    const result = await reconcileConfigVaultGrants({
      getService: async () => service,
      context,
      config,
    });

    expect(grantItem).not.toHaveBeenCalled();
    expect(result.alreadyGranted).toBe(1);
    expect(result.blocked).toEqual([]);
  });

  it.each([
    ["project-scoped", { effect: "allow", actions: ["use"], projectId: "project-a" }],
    ["expired", { effect: "allow", actions: ["use"], expiresAt: Date.now() - 60_000 }],
    ["use-denied", { effect: "deny", actions: ["use"] }],
    ["missing-use", { effect: "allow", actions: ["discover"] }],
  ])("does not override %s integration policy", async (_label, policy) => {
    const grantItem = vi.fn();
    const warn = vi.fn();
    const service = {
      listItemGrants: vi.fn().mockResolvedValue([
        {
          principalType: "integration",
          principalId: "provider:tavily",
          ...policy,
        },
      ]),
      grantItem,
    } as never;

    const result = await reconcileConfigVaultGrants({
      getService: async () => service,
      context,
      config,
      logger: { info: vi.fn(), warn },
    });

    expect(grantItem).not.toHaveBeenCalled();
    expect(result.alreadyGranted).toBe(0);
    expect(result.granted).toEqual([]);
    expect(result.blocked).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("existing integration policy"));
  });

  it("does not report an allow as sufficient when an active use deny also exists", async () => {
    const grantItem = vi.fn();
    const service = {
      listItemGrants: vi.fn().mockResolvedValue([
        {
          principalType: "integration",
          principalId: "provider:tavily",
          effect: "allow",
          actions: ["use"],
        },
        {
          principalType: "integration",
          principalId: "provider:tavily",
          effect: "deny",
          actions: ["use"],
        },
      ]),
      grantItem,
    } as never;

    const result = await reconcileConfigVaultGrants({
      getService: async () => service,
      context,
      config,
    });

    expect(grantItem).not.toHaveBeenCalled();
    expect(result.alreadyGranted).toBe(0);
    expect(result.blocked).toHaveLength(1);
  });

  it("reconciles new refs on a later invocation in the same process", async () => {
    const grantItem = vi.fn().mockResolvedValue(undefined);
    const listItemGrants = vi.fn().mockResolvedValue([]);
    const service = { listItemGrants, grantItem } as never;

    await reconcileConfigVaultGrants({ getService: async () => service, context, config });
    await reconcileConfigVaultGrants({
      getService: async () => service,
      context,
      config: asConfig({
        ...config,
        channels: { slack: { botToken: vaultRef("item-added-after-start") } },
      }),
    });

    expect(grantItem).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        itemId: "item-added-after-start",
        principalId: "channel:slack",
      }),
    );
  });

  it("records one failure and continues reconciling the remaining refs", async () => {
    const grantItem = vi.fn().mockResolvedValue(undefined);
    const service = {
      listItemGrants: vi
        .fn()
        .mockRejectedValueOnce(new Error("item revoked"))
        .mockResolvedValueOnce([]),
      grantItem,
    } as never;
    const multiConfig = asConfig({
      channels: {
        slack: {
          botToken: vaultRef("item-revoked"),
          appToken: vaultRef("item-ok"),
        },
      },
    });

    const result = await reconcileConfigVaultGrants({
      getService: async () => service,
      context,
      config: multiConfig,
    });

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.error).toContain("item revoked");
    expect(result.granted).toHaveLength(1);
  });
});
