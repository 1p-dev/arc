import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { parseInboundUnclaimedPolicy, resolveInboundUnclaimedPolicy } from "./inbound-unclaimed.js";

function cfg(channels: unknown): PlayerOneConfig {
  return { channels } as unknown as PlayerOneConfig;
}

describe("inbound.unclaimed", () => {
  it("is agent when nothing is configured, which is what every account did before the setting existed", () => {
    expect(resolveInboundUnclaimedPolicy({ cfg: cfg(undefined), channel: "telegram" })).toBe("agent");
    expect(resolveInboundUnclaimedPolicy({ cfg: cfg({}), channel: "telegram", accountId: "main" })).toBe("agent");
    expect(
      resolveInboundUnclaimedPolicy({
        cfg: cfg({ telegram: { accounts: { main: {} } } }),
        channel: "telegram",
        accountId: "main",
      }),
    ).toBe("agent");
  });

  it("reads the account's own value", () => {
    const config = cfg({ telegram: { accounts: { main: { inbound: { unclaimed: "none" } } } } });
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "telegram", accountId: "main" })).toBe("none");
  });

  it("falls back to the channel-wide value when the account does not set one", () => {
    const config = cfg({
      telegram: { inbound: { unclaimed: "none" }, accounts: { main: {}, other: { inbound: {} } } },
    });
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "telegram", accountId: "main" })).toBe("none");
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "telegram", accountId: "other" })).toBe("none");
  });

  it("prefers the account over the channel", () => {
    const config = cfg({
      telegram: { inbound: { unclaimed: "none" }, accounts: { main: { inbound: { unclaimed: "agent" } } } },
    });
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "telegram", accountId: "main" })).toBe("agent");
  });

  it("resolves the default account id when no account is named", () => {
    const config = cfg({ email: { accounts: { default: { inbound: { unclaimed: "none" } } } } });
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "email" })).toBe("none");
  });

  it("reads an unrecognised value as agent, because the setting can only silence an account", () => {
    const config = cfg({ telegram: { accounts: { main: { inbound: { unclaimed: "nobody" } } } } });
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "telegram", accountId: "main" })).toBe("agent");
    expect(parseInboundUnclaimedPolicy("nobody")).toBeUndefined();
    expect(parseInboundUnclaimedPolicy(null)).toBeUndefined();
    expect(parseInboundUnclaimedPolicy(" NONE ")).toBe("none");
  });

  it("is agent for a channel with no section, and for a missing channel name", () => {
    const config = cfg({ telegram: { accounts: { main: { inbound: { unclaimed: "none" } } } } });
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "slack", accountId: "main" })).toBe("agent");
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: undefined })).toBe("agent");
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "  " })).toBe("agent");
  });

  it("matches the channel section case-insensitively, as the hook context reports it lower case", () => {
    const config = cfg({ telegram: { accounts: { main: { inbound: { unclaimed: "none" } } } } });
    expect(resolveInboundUnclaimedPolicy({ cfg: config, channel: "Telegram", accountId: "main" })).toBe("none");
  });
});
