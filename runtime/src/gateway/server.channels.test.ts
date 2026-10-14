import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.js";
import { clearPluginManifestRegistryCache } from "../plugins/manifest-registry.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { setRegistry } from "./server.agent.gateway-server-agent.mocks.js";
import { createRegistry } from "./server.e2e-registry-helpers.js";
import { connectOk, installGatewayTestHooks, rpcReq, startServerWithClient } from "./test-helpers.js";

let readConfigFileSnapshot: typeof import("../config/config.js").readConfigFileSnapshot;
let writeConfigFile: typeof import("../config/config.js").writeConfigFile;

installGatewayTestHooks({ scope: "suite" });

const createStubChannelPlugin = (params: {
  id: ChannelPlugin["id"];
  label: string;
  summary?: Record<string, unknown>;
  logoutCleared?: boolean;
}): ChannelPlugin => ({
  ...createChannelTestPluginBase({
    id: params.id,
    label: params.label,
    config: { isConfigured: async () => false },
  }),
  status: {
    buildChannelSummary: async () => ({
      configured: false,
      ...params.summary,
    }),
  },
  gateway: {
    logoutAccount: async () => ({
      cleared: params.logoutCleared ?? false,
      envToken: false,
    }),
  },
});

const telegramPlugin: ChannelPlugin = {
  ...createStubChannelPlugin({
    id: "telegram",
    label: "Telegram",
    summary: { tokenSource: "none", lastProbeAt: null },
    logoutCleared: true,
  }),
  gateway: {
    logoutAccount: async ({ cfg }) => {
      const nextTelegram = cfg.channels?.telegram ? { ...cfg.channels.telegram } : {};
      delete nextTelegram.botToken;
      await writeConfigFile({
        ...cfg,
        channels: {
          ...cfg.channels,
          telegram: nextTelegram,
        },
      });
      return { cleared: true, envToken: false, loggedOut: true };
    },
  },
};

const defaultRegistry = createRegistry([
  {
    pluginId: "whatsapp",
    source: "test",
    plugin: createStubChannelPlugin({ id: "whatsapp", label: "WhatsApp" }),
  },
  {
    pluginId: "telegram",
    source: "test",
    plugin: telegramPlugin,
  },
  {
    pluginId: "signal",
    source: "test",
    plugin: createStubChannelPlugin({
      id: "signal",
      label: "Signal",
      summary: { lastProbeAt: null },
    }),
  },
]);

let server: Awaited<ReturnType<typeof startServerWithClient>>["server"];
let ws: Awaited<ReturnType<typeof startServerWithClient>>["ws"];

beforeAll(async () => {
  ({ readConfigFileSnapshot, writeConfigFile } = await import("../config/config.js"));
  setRegistry(defaultRegistry);
  const started = await startServerWithClient();
  server = started.server;
  ws = started.ws;
  await connectOk(ws);
});

afterAll(async () => {
  ws.close();
  await server.close();
});

describe("gateway server channels", () => {
  test("channels.status returns snapshot without probe", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
    setRegistry(defaultRegistry);
    const res = await rpcReq<{
      channels?: Record<
        string,
        {
          configured?: boolean;
          tokenSource?: string;
          probe?: unknown;
          lastProbeAt?: unknown;
          linked?: boolean;
        }
      >;
    }>(ws, "channels.status", { probe: false, timeoutMs: 2000 });
    expect(res.ok).toBe(true);
    const telegram = res.payload?.channels?.telegram;
    const signal = res.payload?.channels?.signal;
    expect(res.payload?.channels?.whatsapp).toBeTruthy();
    expect(telegram?.configured).toBe(false);
    expect(telegram?.tokenSource).toBe("none");
    expect(telegram?.probe).toBeUndefined();
    expect(telegram?.lastProbeAt).toBeNull();
    expect(signal?.configured).toBe(false);
    expect(signal?.probe).toBeUndefined();
    expect(signal?.lastProbeAt).toBeNull();
  });

  test("channels.status exposes built-in setup options before plugin registration", async () => {
    const whatsappOnlyRegistry = createRegistry([
      {
        pluginId: "whatsapp",
        source: "test",
        plugin: createStubChannelPlugin({ id: "whatsapp", label: "WhatsApp" }),
      },
    ]);
    setRegistry(whatsappOnlyRegistry);

    try {
      const res = await rpcReq<{
        channelOrder?: string[];
        channelLabels?: Record<string, string>;
        channels?: Record<string, { configured?: boolean }>;
        channelAccounts?: Record<string, unknown[]>;
        channelDefaultAccountId?: Record<string, string>;
      }>(ws, "channels.status", { probe: false, timeoutMs: 2000 });

      expect(res.ok).toBe(true);
      expect(res.payload?.channelOrder).toContain("telegram");
      expect(res.payload?.channelLabels?.telegram).toBe("Telegram");
      expect(res.payload?.channels?.telegram).toEqual({ configured: false });
      expect(res.payload?.channelAccounts?.telegram).toEqual([]);
      expect(res.payload?.channelDefaultAccountId?.telegram).toBe("default");
    } finally {
      setRegistry(defaultRegistry);
    }
  });

  /**
   * One channel's resolver throwing must not take the page down.
   *
   * mai, task #91, still live on the 0.3.229 candidate: a wrong-typed field in
   * `channels.nostr` threw `TypeError: a.trim is not a function` out of the
   * nostr resolver, and `channels.status` -- the Channels page's ONLY status
   * source -- failed whole. Every other channel's block went with it, which is
   * why the email channel's state in the same delta read had to come from the
   * journal and the filesystem instead.
   */
  test("channels.status answers for every other channel when one channel's resolver throws", async () => {
    const brokenPlugin: ChannelPlugin = {
      ...createStubChannelPlugin({ id: "nostr" as ChannelPlugin["id"], label: "Nostr" }),
      config: {
        ...createStubChannelPlugin({ id: "nostr" as ChannelPlugin["id"], label: "Nostr" }).config,
        listAccountIds: () => {
          throw new TypeError("a.trim is not a function");
        },
      },
    };
    const registryWithBrokenChannel = createRegistry([
      {
        pluginId: "whatsapp",
        source: "test",
        plugin: createStubChannelPlugin({ id: "whatsapp", label: "WhatsApp" }),
      },
      { pluginId: "nostr", source: "test", plugin: brokenPlugin },
      { pluginId: "telegram", source: "test", plugin: telegramPlugin },
    ]);
    setRegistry(registryWithBrokenChannel);

    try {
      const res = await rpcReq<{
        channels?: Record<string, { configured?: boolean; available?: boolean; lastError?: string }>;
        channelAccounts?: Record<string, unknown[]>;
      }>(ws, "channels.status", { probe: false, timeoutMs: 2000 });

      expect(res.ok).toBe(true);
      // The bad channel reports its own error, in its own block.
      expect(res.payload?.channels?.nostr).toMatchObject({
        configured: false,
        available: false,
        lastError: expect.stringContaining("a.trim is not a function"),
      });
      expect(res.payload?.channelAccounts?.nostr).toEqual([]);
      // And every other channel still answers.
      expect(res.payload?.channels?.whatsapp).toBeTruthy();
      expect(res.payload?.channels?.telegram?.configured).toBe(false);
    } finally {
      setRegistry(defaultRegistry);
    }
  });

  test("channels.status exposes failed channel plugins with an actionable error", async () => {
    const failedRegistry = createRegistry([]);
    failedRegistry.plugins.push({
      id: "email",
      name: "Email",
      source: "test/email/index.js",
      origin: "global",
      enabled: true,
      status: "error",
      error: "Cannot find module 'mail-runtime'\nstack detail",
      toolNames: [],
      hookNames: [],
      declaredChannelIds: ["email"],
      channelIds: [],
      providerIds: [],
      speechProviderIds: [],
      mediaUnderstandingProviderIds: [],
      imageGenerationProviderIds: [],
      webSearchProviderIds: [],
      gatewayMethods: [],
      cliCommands: [],
      services: [],
      commands: [],
      httpRoutes: 0,
      hookCount: 0,
      configSchema: true,
    });
    setRegistry(failedRegistry);

    try {
      const res = await rpcReq<{
        channelOrder?: string[];
        channelLabels?: Record<string, string>;
        channels?: Record<string, { configured?: boolean; available?: boolean; lastError?: string }>;
      }>(ws, "channels.status", { probe: false, timeoutMs: 2000 });

      expect(res.ok).toBe(true);
      expect(res.payload?.channelOrder).toContain("email");
      expect(res.payload?.channelLabels?.email).toBe("Email");
      expect(res.payload?.channels?.email).toEqual({
        configured: false,
        available: false,
        lastError: "Channel plugin failed to load: Cannot find module 'mail-runtime'",
      });
    } finally {
      setRegistry(defaultRegistry);
    }
  });

  /**
   * #760: a channel kept out by plugin settings read as a plain "not set up"
   * card, so the page offered a Set up that could never work. The loader's
   * reason reaches the card as a code, and only the gate setup can lift carries
   * the config change that lifts it.
   */
  test("channels.status says which plugin setting keeps a channel off, and names the change that lifts it", async () => {
    const disabledRecord = (
      id: string,
      origin: "bundled" | "global",
      reason: string,
    ): NonNullable<ReturnType<typeof createRegistry>>["plugins"][number] => ({
      id,
      name: id,
      source: `test/${id}/index.js`,
      origin,
      enabled: false,
      status: "disabled",
      error: reason,
      toolNames: [],
      hookNames: [],
      declaredChannelIds: [id],
      channelIds: [],
      providerIds: [],
      speechProviderIds: [],
      mediaUnderstandingProviderIds: [],
      imageGenerationProviderIds: [],
      webSearchProviderIds: [],
      gatewayMethods: [],
      cliCommands: [],
      services: [],
      commands: [],
      httpRoutes: 0,
      hookCount: 0,
      configSchema: true,
    });
    const gatedRegistry = createRegistry([
      {
        pluginId: "whatsapp",
        source: "test",
        plugin: createStubChannelPlugin({ id: "whatsapp", label: "WhatsApp" }),
      },
    ]);
    gatedRegistry.plugins.push(
      disabledRecord("telegram", "bundled", "not in allowlist"),
      disabledRecord("signal", "bundled", "blocked by denylist"),
      disabledRecord("discord", "bundled", "disabled in config"),
      disabledRecord("slack", "bundled", "plugins disabled"),
      disabledRecord("googlechat", "global", "not in allowlist"),
      // The ordinary state of a bundled channel nobody has set up yet: setup
      // itself switches it on, so it is no gate.
      disabledRecord("irc", "bundled", "bundled (disabled by default)"),
      // A loaded plugin serves this channel, so a second, disabled copy says nothing.
      disabledRecord("whatsapp", "bundled", "not in allowlist"),
    );
    setRegistry(gatedRegistry);

    try {
      const res = await rpcReq<{ channels?: Record<string, Record<string, unknown>> }>(ws, "channels.status", {
        probe: false,
        timeoutMs: 2000,
      });

      expect(res.ok).toBe(true);
      const channels = res.payload?.channels ?? {};
      expect(channels.telegram).toEqual({
        configured: false,
        available: false,
        disabledReason: "not_in_allowlist",
        enablePatch: { channels: { telegram: { enabled: true } } },
      });
      expect(channels.signal).toEqual({ configured: false, available: false, disabledReason: "denylist" });
      expect(channels.discord).toEqual({
        configured: false,
        available: false,
        disabledReason: "disabled_in_config",
      });
      expect(channels.slack).toEqual({ configured: false, available: false, disabledReason: "plugins_disabled" });
      // channels.<id>.enabled lifts the allowlist for a bundled channel only.
      expect(channels.googlechat).toEqual({
        configured: false,
        available: false,
        disabledReason: "not_in_allowlist",
      });
      expect(channels.irc).toEqual({ configured: false });
      expect(channels.whatsapp?.disabledReason).toBeUndefined();
      expect(channels.whatsapp?.available).not.toBe(false);
    } finally {
      setRegistry(defaultRegistry);
    }
  });

  /**
   * #760 as reported, and as mai showed after the first fix: the gateway loads
   * only the plugins in its startup scope, so Telegram kept out by the
   * allowlist before anyone set it up leaves no plugin record at all. Its gate
   * comes from the plugin manifests, decided by the same enable rule.
   */
  test("channels.status names the gate on a channel whose plugin the startup scope never loaded", async () => {
    const whatsappOnlyRegistry = createRegistry([
      {
        pluginId: "whatsapp",
        source: "test",
        plugin: createStubChannelPlugin({ id: "whatsapp", label: "WhatsApp" }),
      },
    ]);
    setRegistry(whatsappOnlyRegistry);
    // The suite boots with an empty bundled-extensions dir; put one bundled
    // Telegram manifest in it for this case.
    const bundledDir = process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR ?? "";
    const telegramDir = path.join(bundledDir, "telegram");
    await fs.mkdir(telegramDir, { recursive: true });
    await fs.writeFile(path.join(telegramDir, "index.js"), "export default {};\n");
    await fs.writeFile(
      path.join(telegramDir, "1p.plugin.json"),
      JSON.stringify({ id: "telegram", channels: ["telegram"], configSchema: { type: "object", properties: {} } }),
    );
    clearPluginManifestRegistryCache();
    await writeConfigFile({ plugins: { allow: ["whatsapp", "slack"] } });

    try {
      const res = await rpcReq<{ channels?: Record<string, Record<string, unknown>> }>(ws, "channels.status", {
        probe: false,
        timeoutMs: 2000,
      });

      expect(res.ok).toBe(true);
      const channels = res.payload?.channels ?? {};
      // Bundled, kept out by the allowlist alone: setup can switch it on.
      expect(channels.telegram).toEqual({
        configured: false,
        available: false,
        disabledReason: "not_in_allowlist",
        enablePatch: { channels: { telegram: { enabled: true } } },
      });
      // A loaded plugin serves WhatsApp; nothing is said about a gate.
      expect(channels.whatsapp?.disabledReason).toBeUndefined();
    } finally {
      await writeConfigFile({});
      await fs.rm(telegramDir, { recursive: true, force: true });
      clearPluginManifestRegistryCache();
      setRegistry(defaultRegistry);
    }
  });

  test("channels.logout reports no session when missing", async () => {
    setRegistry(defaultRegistry);
    const res = await rpcReq<{ cleared?: boolean; channel?: string }>(ws, "channels.logout", {
      channel: "whatsapp",
    });
    expect(res.ok).toBe(true);
    expect(res.payload?.channel).toBe("whatsapp");
    expect(res.payload?.cleared).toBe(false);
  });

  test("channels.logout clears telegram bot token from config", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
    setRegistry(defaultRegistry);
    await writeConfigFile({
      channels: {
        telegram: {
          botToken: "123:abc",
          groups: { "*": { requireMention: false } },
        },
      },
    });
    const res = await rpcReq<{
      cleared?: boolean;
      envToken?: boolean;
      channel?: string;
    }>(ws, "channels.logout", { channel: "telegram" });
    expect(res.ok).toBe(true);
    expect(res.payload?.channel).toBe("telegram");
    expect(res.payload?.cleared).toBe(true);
    expect(res.payload?.envToken).toBe(false);

    const snap = await readConfigFileSnapshot();
    expect(snap.valid).toBe(true);
    expect(snap.config?.channels?.telegram?.botToken).toBeUndefined();
    expect(snap.config?.channels?.telegram?.groups?.["*"]?.requireMention).toBe(false);
  });
});
