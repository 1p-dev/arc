import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../../../src/plugins/runtime/types.js";
import { createStartAccountContext } from "../../../test/helpers/extensions/start-account-context.js";
import type { ResolvedDiscordAccount } from "./accounts.js";
import type { PlayerOneConfig } from "./runtime-api.js";
let discordPlugin: typeof import("./channel.js").discordPlugin;
let setDiscordRuntime: typeof import("./runtime.js").setDiscordRuntime;

const probeDiscordMock = vi.hoisted(() => vi.fn());
const monitorDiscordProviderMock = vi.hoisted(() => vi.fn());
const auditDiscordChannelPermissionsMock = vi.hoisted(() => vi.fn());

vi.mock("./probe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./probe.js")>();
  return {
    ...actual,
    probeDiscord: probeDiscordMock,
  };
});

vi.mock("./monitor/provider.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./monitor/provider.runtime.js")>();
  return {
    ...actual,
    monitorDiscordProvider: monitorDiscordProviderMock,
  };
});

vi.mock("./audit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./audit.js")>();
  return {
    ...actual,
    auditDiscordChannelPermissions: auditDiscordChannelPermissionsMock,
  };
});

function createCfg(): PlayerOneConfig {
  return {
    channels: {
      discord: {
        enabled: true,
        token: "discord-token",
      },
    },
  } as PlayerOneConfig;
}

function resolveAccount(cfg: PlayerOneConfig): ResolvedDiscordAccount {
  return discordPlugin.config.resolveAccount(cfg, "default") as ResolvedDiscordAccount;
}

function startDiscordAccount(cfg: PlayerOneConfig) {
  return discordPlugin.gateway!.startAccount!(
    createStartAccountContext({
      account: resolveAccount(cfg),
      cfg,
    }),
  );
}

function installDiscordRuntime(discord: Record<string, unknown>) {
  setDiscordRuntime({
    channel: {
      discord,
    },
    logging: {
      shouldLogVerbose: () => false,
    },
  } as unknown as PluginRuntime);
}

afterEach(() => {
  probeDiscordMock.mockReset();
  monitorDiscordProviderMock.mockReset();
  auditDiscordChannelPermissionsMock.mockReset();
});

beforeEach(async () => {
  vi.useRealTimers();
  vi.resetModules();
  ({ discordPlugin } = await import("./channel.js"));
  ({ setDiscordRuntime } = await import("./runtime.js"));
});

describe("discordPlugin outbound", () => {
  it("forwards mediaLocalRoots to sendMessageDiscord", async () => {
    const sendMessageDiscord = vi.fn(async () => ({ messageId: "m1" }));
    installDiscordRuntime({
      sendMessageDiscord,
    });

    const result = await discordPlugin.outbound!.sendMedia!({
      cfg: {} as PlayerOneConfig,
      to: "channel:123",
      text: "hi",
      mediaUrl: "/tmp/image.png",
      mediaLocalRoots: ["/tmp/agent-root"],
      accountId: "work",
    });

    expect(sendMessageDiscord).toHaveBeenCalledWith(
      "channel:123",
      "hi",
      expect.objectContaining({
        mediaUrl: "/tmp/image.png",
        mediaLocalRoots: ["/tmp/agent-root"],
      }),
    );
    expect(result).toMatchObject({ channel: "discord", messageId: "m1" });
  });

  // The plugin's own outbound is what the gateway delivers through. It had no
  // payload sender, so an operator question's choices and an exec approval's
  // Once, Always and No reached Discord as their text alone, while the
  // adapter that drew them (`discordOutbound`) was reached only by tests. The
  // Slack plugin had the same gap (#904).
  it("sends a payload's buttons as Discord components, its text above them", async () => {
    const sendComponentMessage = vi.fn(async () => ({ messageId: "m-question", channelId: "dm-1" }));
    const sendMessageDiscord = vi.fn(async () => ({ messageId: "m-text", channelId: "dm-1" }));
    installDiscordRuntime({ sendComponentMessage, sendMessageDiscord });

    const result = await discordPlugin.outbound!.sendPayload!({
      cfg: {} as PlayerOneConfig,
      to: "user:1100000000000000001",
      text: "",
      payload: {
        text: "Ship the release?",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [
                { label: "Ship it", value: "opr:op_1:0" },
                { label: "Hold", value: "opr:op_1:1" },
              ],
            },
          ],
        },
      },
      accountId: "default",
    });

    expect(sendMessageDiscord).not.toHaveBeenCalled();
    expect(sendComponentMessage).toHaveBeenCalledTimes(1);
    expect(sendComponentMessage).toHaveBeenCalledWith(
      "user:1100000000000000001",
      {
        text: "Ship the release?",
        blocks: [
          {
            type: "actions",
            buttons: [
              { label: "Ship it", style: "secondary", callbackData: "opr:op_1:0" },
              { label: "Hold", style: "secondary", callbackData: "opr:op_1:1" },
            ],
          },
        ],
      },
      expect.objectContaining({ accountId: "default" }),
    );
    expect(result).toMatchObject({ channel: "discord", messageId: "m-question" });
  });

  it("sends a payload with nothing to draw as components as its text", async () => {
    const sendComponentMessage = vi.fn(async () => ({ messageId: "m-components", channelId: "c-1" }));
    const sendMessageDiscord = vi.fn(async () => ({ messageId: "m-text", channelId: "c-1" }));
    installDiscordRuntime({ sendComponentMessage, sendMessageDiscord });

    const result = await discordPlugin.outbound!.sendPayload!({
      cfg: {} as PlayerOneConfig,
      to: "channel:123",
      text: "",
      payload: { text: "Pick one", interactive: { blocks: [{ type: "buttons", buttons: [] }] } },
      accountId: "default",
    });

    expect(sendComponentMessage).not.toHaveBeenCalled();
    expect(sendMessageDiscord).toHaveBeenCalledWith(
      "channel:123",
      "Pick one",
      expect.objectContaining({ verbose: false }),
    );
    expect(result).toMatchObject({ channel: "discord", messageId: "m-text" });
  });

  it("uses direct Discord probe helpers for status probes", async () => {
    const runtimeProbeDiscord = vi.fn(async () => {
      throw new Error("runtime Discord probe should not be used");
    });
    installDiscordRuntime({
      probeDiscord: runtimeProbeDiscord,
    });
    probeDiscordMock.mockResolvedValue({
      ok: true,
      bot: { username: "Bob" },
      application: {
        intents: {
          messageContent: "limited",
          guildMembers: "disabled",
          presence: "disabled",
        },
      },
      elapsedMs: 1,
    });

    const cfg = createCfg();
    const account = resolveAccount(cfg);

    await discordPlugin.status!.probeAccount!({
      account,
      timeoutMs: 5000,
      cfg,
    });

    expect(probeDiscordMock).toHaveBeenCalledWith("discord-token", 5000, {
      includeApplication: true,
    });
    expect(runtimeProbeDiscord).not.toHaveBeenCalled();
  });

  it("uses direct Discord startup helpers before monitoring", async () => {
    const runtimeProbeDiscord = vi.fn(async () => {
      throw new Error("runtime Discord probe should not be used");
    });
    const runtimeMonitorDiscordProvider = vi.fn(async () => {
      throw new Error("runtime Discord monitor should not be used");
    });
    installDiscordRuntime({
      probeDiscord: runtimeProbeDiscord,
      monitorDiscordProvider: runtimeMonitorDiscordProvider,
    });
    probeDiscordMock.mockResolvedValue({
      ok: true,
      bot: { username: "Bob" },
      application: {
        intents: {
          messageContent: "limited",
          guildMembers: "disabled",
          presence: "disabled",
        },
      },
      elapsedMs: 1,
    });
    monitorDiscordProviderMock.mockResolvedValue(undefined);

    const cfg = createCfg();
    await startDiscordAccount(cfg);

    expect(probeDiscordMock).toHaveBeenCalledWith("discord-token", 2500, {
      includeApplication: true,
    });
    expect(monitorDiscordProviderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "discord-token",
        accountId: "default",
      }),
    );
    expect(runtimeProbeDiscord).not.toHaveBeenCalled();
    expect(runtimeMonitorDiscordProvider).not.toHaveBeenCalled();
  });
});

describe("discordPlugin security", () => {
  it("prefers top-level dmPolicy and allowFrom over legacy nested dm fields", () => {
    const resolveDmPolicy = discordPlugin.security?.resolveDmPolicy;
    if (!resolveDmPolicy) {
      throw new Error("resolveDmPolicy unavailable");
    }

    const cfg = {
      channels: {
        discord: {
          dmPolicy: "allowlist",
          allowFrom: ["user:111111111"],
          dm: { policy: "disabled", allowFrom: ["222222222"] },
        },
      },
    } as PlayerOneConfig;

    const result = resolveDmPolicy({
      cfg,
      account: discordPlugin.config.resolveAccount(cfg, "default") as ResolvedDiscordAccount,
    });
    if (!result) {
      throw new Error("discord resolveDmPolicy returned null");
    }

    expect(result.policy).toBe("allowlist");
    expect(result.allowFrom).toEqual(["user:111111111"]);
    expect(result.policyPath).toBe("channels.discord.dmPolicy");
    expect(result.allowFromPath).toBe("channels.discord.");
  });

  it("resolves account-scoped dmPolicy and allowFrom paths", () => {
    const resolveDmPolicy = discordPlugin.security?.resolveDmPolicy;
    if (!resolveDmPolicy) {
      throw new Error("resolveDmPolicy unavailable");
    }

    const cfg = {
      channels: {
        discord: {
          dmPolicy: "pairing",
          accounts: {
            work: {
              dmPolicy: "allowlist",
              allowFrom: ["123456789"],
            },
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveDmPolicy({
      cfg,
      accountId: "work",
      account: discordPlugin.config.resolveAccount(cfg, "work") as ResolvedDiscordAccount,
    });
    if (!result) {
      throw new Error("discord resolveDmPolicy returned null");
    }

    expect(result.policy).toBe("allowlist");
    expect(result.allowFrom).toEqual(["123456789"]);
    expect(result.policyPath).toBe("channels.discord.accounts.work.dmPolicy");
    expect(result.allowFromPath).toBe("channels.discord.accounts.work.");
  });

  it("prefers top-level allowFrom over legacy nested dm.allowFrom on the config adapter", () => {
    const resolveAllowFrom = discordPlugin.config.resolveAllowFrom;
    if (!resolveAllowFrom) {
      throw new Error("discord resolveAllowFrom unavailable");
    }

    const topCfg = {
      channels: {
        discord: {
          allowFrom: ["111111111"],
          dm: { allowFrom: ["222222222"] },
        },
      },
    } as PlayerOneConfig;
    const legacyCfg = {
      channels: {
        discord: {
          dm: { allowFrom: ["222222222"] },
        },
      },
    } as PlayerOneConfig;

    expect(resolveAllowFrom({ cfg: topCfg, accountId: "default" })).toEqual(["111111111"]);
    expect(resolveAllowFrom({ cfg: legacyCfg, accountId: "default" })).toEqual(["222222222"]);
  });

  it("normalizes dm allowlist entries with trimmed prefixes and mentions", () => {
    const resolveDmPolicy = discordPlugin.security?.resolveDmPolicy;
    if (!resolveDmPolicy) {
      throw new Error("resolveDmPolicy unavailable");
    }

    const cfg = {
      channels: {
        discord: {
          token: "discord-token",
          dm: { policy: "allowlist", allowFrom: ["  discord:<@!123456789>  "] },
        },
      },
    } as PlayerOneConfig;

    const result = resolveDmPolicy({
      cfg,
      account: discordPlugin.config.resolveAccount(cfg, "default") as ResolvedDiscordAccount,
    });
    if (!result) {
      throw new Error("discord resolveDmPolicy returned null");
    }

    expect(result.policy).toBe("allowlist");
    expect(result.allowFrom).toEqual(["  discord:<@!123456789>  "]);
    expect(result.normalizeEntry?.("  discord:<@!123456789>  ")).toBe("123456789");
    expect(result.normalizeEntry?.("  user:987654321  ")).toBe("987654321");
  });
});

describe("discordPlugin groups", () => {
  it("uses plugin-owned group policy resolvers", () => {
    const cfg = {
      channels: {
        discord: {
          token: "discord-test",
          guilds: {
            guild1: {
              requireMention: false,
              tools: { allow: ["message.guild"] },
              channels: {
                "123": {
                  requireMention: true,
                  tools: { allow: ["message.channel"] },
                },
              },
            },
          },
        },
      },
    } as PlayerOneConfig;

    expect(
      discordPlugin.groups?.resolveRequireMention?.({
        cfg,
        groupSpace: "guild1",
        groupId: "123",
      }),
    ).toBe(true);
    expect(
      discordPlugin.groups?.resolveToolPolicy?.({
        cfg,
        groupSpace: "guild1",
        groupId: "123",
      }),
    ).toEqual({ allow: ["message.channel"] });
  });

  it("resolves notification target addresses via its real resolveNotificationTarget hook", () => {
    const resolve = discordPlugin.messaging?.resolveNotificationTarget;
    expect(resolve).toBeTypeOf("function");
    expect(resolve?.({ user_id: "123456789012345678" })).toBe("user:123456789012345678");
    expect(resolve?.({ user_id: "user:123456789012345678" })).toBe("user:123456789012345678");
    expect(resolve?.({ chat_id: "channel:999", user_id: "123456789012345678" })).toBe("channel:999");
    expect(resolve?.({ user_id: "   " })).toBeUndefined();
    expect(discordPlugin.messaging?.notificationAddressFields).toEqual([expect.objectContaining({ key: "user_id" })]);
  });
});
