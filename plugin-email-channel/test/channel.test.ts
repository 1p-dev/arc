// Smoke test for the ChannelPlugin SDK glue. Validates that the exported
// emailChannelPlugin object has the mandatory ChannelPlugin shape and that
// its config adapter works against a representative OpenClawConfig slice.

import { afterEach, describe, expect, it } from "vitest";
import {
  CHANNEL_ID,
  emailChannelPlugin,
  getEmailChannelRuntime,
  setEmailChannelBinding,
  shutdownEmailChannel,
} from "../src/channel.js";
import { InMemoryAlertEmitter } from "../src/operator-alerts.js";

const exampleCfg = {
  channels: {
    email: {
      defaultAccount: "support",
      accounts: {
        support: {
          address: "support@example.com",
          inbound: {
            mode: "imap",
            imap: {
              host: "imap.example.com",
              user: "support@example.com",
              pass: { type: "env", name: "EMAIL_PASS" },
            },
          },
          outbound: {
            smtp: {
              host: "smtp.example.com",
              user: "support@example.com",
              pass: { type: "env", name: "EMAIL_PASS" },
            },
            from: "Support <support@example.com>",
          },
        },
      },
    },
  },
};

describe("emailChannelPlugin — SDK shape", () => {
  afterEach(async () => {
    await shutdownEmailChannel();
    setEmailChannelBinding({});
  });

  it("has the mandatory ChannelPlugin fields", () => {
    expect(emailChannelPlugin.id).toBe(CHANNEL_ID);
    expect(emailChannelPlugin.meta.label).toBe("Email");
    expect(emailChannelPlugin.meta.id).toBe(CHANNEL_ID);
    expect(emailChannelPlugin.capabilities.chatTypes).toContain("direct");
    expect(emailChannelPlugin.capabilities.threads).toBe(true);
    expect(emailChannelPlugin.config.listAccountIds).toBeInstanceOf(Function);
    expect(emailChannelPlugin.config.resolveAccount).toBeInstanceOf(Function);
  });

  it("config.listAccountIds reads the email slice from OpenClawConfig", () => {
    expect(emailChannelPlugin.config.listAccountIds(exampleCfg as never)).toEqual(["support"]);
  });

  it("config.resolveAccount returns a ResolvedEmailAccount without secrets", () => {
    const acc = emailChannelPlugin.config.resolveAccount(exampleCfg as never, "support");
    expect(acc.accountId).toBe("support");
    expect(acc.address).toBe("support@example.com");
    // Secrets are empty at config-adapter resolution time; the runtime
    // resolves them async in start().
    expect(acc.resolvedSecrets.inboundPass).toBe("");
    expect(acc.resolvedSecrets.outboundPass).toBe("");
  });

  it("config.defaultAccountId respects the cfg setting", () => {
    expect(emailChannelPlugin.config.defaultAccountId!(exampleCfg as never)).toBe("support");
  });

  it("config.resolveAllowFrom reads filter allowlist", () => {
    const cfg = {
      channels: {
        email: {
          accounts: {
            support: {
              ...exampleCfg.channels.email.accounts.support,
              filters: {
                allowFrom: ["*@customer.com"],
              },
            },
          },
        },
      },
    };
    const allowFrom = emailChannelPlugin.config.resolveAllowFrom!({
      cfg: cfg as never,
      accountId: "support",
    });
    expect(allowFrom).toEqual(["*@customer.com"]);
  });

  it("outbound declares direct delivery and markdown chunking", () => {
    expect(emailChannelPlugin.outbound.deliveryMode).toBe("direct");
    expect(emailChannelPlugin.outbound.chunkerMode).toBe("markdown");
  });

  it("reload config prefixes scoped to channels.email", () => {
    expect(emailChannelPlugin.reload.configPrefixes).toEqual(["channels.email"]);
  });
});

describe("lifecycle.runStartupMaintenance", () => {
  const originalEnv = process.env;
  afterEach(async () => {
    await shutdownEmailChannel();
    setEmailChannelBinding({});
    process.env = originalEnv;
  });

  it("skips startup when no accounts are configured", async () => {
    const logs: string[] = [];
    await emailChannelPlugin.lifecycle.runStartupMaintenance({
      cfg: { channels: { email: { accounts: {} } } } as never,
      log: { info: (m) => logs.push(m) },
    });
    expect(getEmailChannelRuntime()).toBeNull();
    expect(logs.some((l) => l.includes("no accounts configured"))).toBe(true);
  });

  it("boots the runtime when at least one account is configured", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    const alerts = new InMemoryAlertEmitter();
    setEmailChannelBinding({
      alerts,
      // Use an ImapClientFactory-less path: host-wiring ImapMonitor will try
      // to connect to imap.example.com and fail; the onMonitorError hook
      // catches that so startup still succeeds.
    });

    const logs: string[] = [];
    const warnings: string[] = [];
    await emailChannelPlugin.lifecycle.runStartupMaintenance({
      cfg: exampleCfg as never,
      log: { info: (m) => logs.push(m), warn: (w) => warnings.push(w) },
    });

    const runtime = getEmailChannelRuntime();
    expect(runtime).not.toBeNull();
    expect(runtime!.listAccountIds()).toEqual(["support"]);
    expect(logs.some((l) => l.includes("started with 1 account"))).toBe(true);
  });

  it("is idempotent (second call reuses the singleton)", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    setEmailChannelBinding({ alerts: new InMemoryAlertEmitter() });
    const logs: string[] = [];
    const log = { info: (m: string) => logs.push(m), warn: () => {} };

    await emailChannelPlugin.lifecycle.runStartupMaintenance({ cfg: exampleCfg as never, log });
    const first = getEmailChannelRuntime();
    await emailChannelPlugin.lifecycle.runStartupMaintenance({ cfg: exampleCfg as never, log });
    const second = getEmailChannelRuntime();
    expect(second).toBe(first);
    expect(logs.some((l) => l.includes("already started"))).toBe(true);
  });
});
