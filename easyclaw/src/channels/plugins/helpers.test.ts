import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { ChannelPlugin } from "./types.js";
import {
  buildAccountScopedDmSecurityPolicy,
  formatPairingApproveHint,
  parseOptionalDelimitedEntries,
  resolveChannelDefaultAccountId,
} from "./helpers.js";

function cfgWithChannel(channelKey: string, accounts?: Record<string, unknown>): OpenClawConfig {
  return {
    channels: {
      [channelKey]: accounts ? { accounts } : {},
    },
  } as unknown as OpenClawConfig;
}

describe("buildAccountScopedDmSecurityPolicy", () => {
  it("builds top-level dm policy paths when no account config exists", () => {
    expect(
      buildAccountScopedDmSecurityPolicy({
        cfg: cfgWithChannel("telegram"),
        channelKey: "telegram",
        fallbackAccountId: "default",
        policy: "pairing",
        allowFrom: ["123"],
        policyPathSuffix: "dmPolicy",
      }),
    ).toEqual({
      policy: "pairing",
      allowFrom: ["123"],
      policyPath: "channels.telegram.dmPolicy",
      allowFromPath: "channels.telegram.",
      approveHint: formatPairingApproveHint("telegram"),
      normalizeEntry: undefined,
    });
  });

  it("uses account-scoped paths when account config exists", () => {
    expect(
      buildAccountScopedDmSecurityPolicy({
        cfg: cfgWithChannel("signal", { work: {} }),
        channelKey: "signal",
        accountId: "work",
        fallbackAccountId: "default",
        policy: "allowlist",
        allowFrom: ["+12125551212"],
        policyPathSuffix: "dmPolicy",
      }),
    ).toEqual({
      policy: "allowlist",
      allowFrom: ["+12125551212"],
      policyPath: "channels.signal.accounts.work.dmPolicy",
      allowFromPath: "channels.signal.accounts.work.",
      approveHint: formatPairingApproveHint("signal"),
      normalizeEntry: undefined,
    });
  });

  it("supports nested dm paths without explicit policyPath", () => {
    expect(
      buildAccountScopedDmSecurityPolicy({
        cfg: cfgWithChannel("discord", { work: {} }),
        channelKey: "discord",
        accountId: "work",
        policy: "pairing",
        allowFrom: [],
        allowFromPathSuffix: "dm.",
      }),
    ).toEqual({
      policy: "pairing",
      allowFrom: [],
      policyPath: undefined,
      allowFromPath: "channels.discord.accounts.work.dm.",
      approveHint: formatPairingApproveHint("discord"),
      normalizeEntry: undefined,
    });
  });

  it("supports custom defaults and approve hints", () => {
    expect(
      buildAccountScopedDmSecurityPolicy({
        cfg: cfgWithChannel("synology-chat"),
        channelKey: "synology-chat",
        fallbackAccountId: "default",
        allowFrom: ["user-1"],
        defaultPolicy: "allowlist",
        policyPathSuffix: "dmPolicy",
        approveHint: "openclaw pairing approve synology-chat <code>",
      }),
    ).toEqual({
      policy: "allowlist",
      allowFrom: ["user-1"],
      policyPath: "channels.synology-chat.dmPolicy",
      allowFromPath: "channels.synology-chat.",
      approveHint: "openclaw pairing approve synology-chat <code>",
      normalizeEntry: undefined,
    });
  });
});

describe("resolveChannelDefaultAccountId", () => {
  function makePlugin(config: {
    listAccountIds: (cfg: OpenClawConfig) => string[];
    defaultAccountId?: (cfg: OpenClawConfig) => string;
  }): ChannelPlugin<unknown> {
    // The helper only reaches into plugin.config -- the rest of the
    // ChannelPlugin surface is irrelevant for these cases.
    return { config } as unknown as ChannelPlugin<unknown>;
  }

  it("uses the plugin-provided defaultAccountId when it returns a value", () => {
    const plugin = makePlugin({
      listAccountIds: () => ["alpha", "beta"],
      defaultAccountId: () => "beta",
    });
    expect(resolveChannelDefaultAccountId({ plugin, cfg: {} as OpenClawConfig })).toBe("beta");
  });

  it("falls back to first listed account when defaultAccountId is absent", () => {
    const plugin = makePlugin({ listAccountIds: () => ["only"] });
    expect(resolveChannelDefaultAccountId({ plugin, cfg: {} as OpenClawConfig })).toBe("only");
  });

  it("treats a throw from defaultAccountId as 'no default' instead of propagating", () => {
    // Regression for the gateway restart loop on ai.host.example.com (gateway 0.2.89):
    // the email plugin throws "no email accounts configured" instead of
    // returning undefined when there are no accounts. Periodic
    // channel-health-monitor snapshots fired this on a timer and the unhandled
    // rejection killed the gateway process.
    const plugin = makePlugin({
      listAccountIds: () => ["fallback"],
      defaultAccountId: () => {
        throw new Error("no email accounts configured");
      },
    });
    expect(resolveChannelDefaultAccountId({ plugin, cfg: {} as OpenClawConfig })).toBe(
      "fallback",
    );
  });

  it("falls through to DEFAULT_ACCOUNT_ID when throw AND no listed accounts", () => {
    const plugin = makePlugin({
      listAccountIds: () => [],
      defaultAccountId: () => {
        throw new Error("no email accounts configured");
      },
    });
    // DEFAULT_ACCOUNT_ID is the routing/session-key sentinel ("default").
    expect(resolveChannelDefaultAccountId({ plugin, cfg: {} as OpenClawConfig })).toBe("default");
  });
});

describe("parseOptionalDelimitedEntries", () => {
  it("returns undefined for empty input", () => {
    expect(parseOptionalDelimitedEntries("  ")).toBeUndefined();
  });

  it("splits comma, newline, and semicolon separated entries", () => {
    expect(parseOptionalDelimitedEntries("alpha, beta\ngamma; delta")).toEqual([
      "alpha",
      "beta",
      "gamma",
      "delta",
    ]);
  });
});
