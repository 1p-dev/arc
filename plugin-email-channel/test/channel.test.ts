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

  it("uses the email adapter's exact, wildcard and case-insensitive admission semantics", async () => {
    const cfg = {
      channels: {
        email: {
          accounts: {
            support: {
              ...exampleCfg.channels.email.accounts.support,
              filters: { allowFrom: ["ALICE@EXAMPLE.COM", "*@github.com"] },
            },
          },
        },
      },
    };
    const account = emailChannelPlugin.config.resolveAccount(cfg as never, "support");
    const result = await emailChannelPlugin.security!.assessInbound!(
      { cfg: cfg as never, accountId: "support", account },
      { senderIds: ["alice@example.com", "notifications@github.com"] }, // pii-ok: public service and example test senders.
    );

    expect(result).toEqual({
      decision: "allow",
      checks: [
        {
          code: "email_sender_allowed",
          status: "pass",
          message: "Every expected sender is admitted by the email account allowlist.",
          evidence: {
            senderCount: 2,
            allowlistEntryCount: 2,
            allowlistConfigured: true,
            selfLoopSenderCount: 0,
          },
        },
      ],
    });
  });

  it("blocks an expected sender that the self-loop guard will reject", async () => {
    const cfg = {
      channels: {
        email: {
          accounts: {
            support: {
              ...exampleCfg.channels.email.accounts.support,
              filters: { allowFrom: ["support@example.com", "alice@example.com"] },
            },
          },
        },
      },
    };
    const account = emailChannelPlugin.config.resolveAccount(cfg as never, "support");
    const result = await emailChannelPlugin.security!.assessInbound!(
      { cfg: cfg as never, accountId: "support", account },
      { senderIds: ["support@example.com", "alice@example.com"] },
    );

    expect(result).toEqual({
      decision: "deny",
      checks: [
        {
          code: "email_sender_self_loop",
          status: "block",
          message:
            "At least one expected sender is the email account's own address and would be dropped by loop prevention.",
          evidence: {
            senderCount: 2,
            allowlistEntryCount: 2,
            allowlistConfigured: true,
            selfLoopSenderCount: 1,
          },
        },
      ],
    });
  });

  it("defers to the account allowlist for a wildcard sender contract", async () => {
    const cfg = {
      channels: {
        email: {
          accounts: {
            support: {
              ...exampleCfg.channels.email.accounts.support,
              filters: { allowFrom: ["*@customer.com"] },
            },
          },
        },
      },
    };
    const account = emailChannelPlugin.config.resolveAccount(cfg as never, "support");
    const result = await emailChannelPlugin.security!.assessInbound!(
      { cfg: cfg as never, accountId: "support", account },
      { senderIds: ["*"] },
    );

    expect(result.decision).toBe("allow");
    expect(result.checks[0]).toMatchObject({
      code: "email_sender_policy_deferred",
      status: "pass",
      evidence: { allowlistEntryCount: 1, allowlistConfigured: true },
    });
  });

  it("blocks a disallowed sender without returning raw identities", async () => {
    const cfg = {
      channels: {
        email: {
          accounts: {
            support: {
              ...exampleCfg.channels.email.accounts.support,
              filters: { allowFrom: ["*@customer.com"] },
            },
          },
        },
      },
    };
    const account = emailChannelPlugin.config.resolveAccount(cfg as never, "support");
    const result = await emailChannelPlugin.security!.assessInbound!(
      { cfg: cfg as never, accountId: "support", account },
      { senderIds: ["notifications@github.com"] }, // pii-ok: public GitHub notification sender used as a test fixture.
    );

    expect(result.decision).toBe("deny");
    expect(result.checks[0]?.code).toBe("email_sender_disallowed");
    expect(JSON.stringify(result)).not.toContain("notifications@github.com"); // pii-ok: public GitHub notification sender.
  });

  it("outbound declares direct delivery and markdown chunking", () => {
    expect(emailChannelPlugin.outbound.deliveryMode).toBe("direct");
    expect(emailChannelPlugin.outbound.chunkerMode).toBe("markdown");
  });

  it("publishes runtime failures through channel status", async () => {
    const account = emailChannelPlugin.config.resolveAccount(exampleCfg as never, "support");
    const snapshot = await emailChannelPlugin.status!.buildAccountSnapshot!({
      account,
      cfg: exampleCfg as never,
    });
    expect(snapshot).toMatchObject({
      accountId: "support",
      configured: true,
      running: false,
      healthState: "stopped",
      lastError: null,
    });

    expect(
      emailChannelPlugin.status!.collectStatusIssues!([
        { ...snapshot, lastError: "agent route unavailable" },
      ]),
    ).toEqual([
      {
        channel: "email",
        accountId: "support",
        kind: "runtime",
        message: "agent route unavailable",
      },
    ]);
  });

  it("reload config prefixes scoped to channels.email", () => {
    expect(emailChannelPlugin.reload.configPrefixes).toEqual(["channels.email"]);
  });
});

describe("lifecycle.onAccountConfigChanged", () => {
  const originalEnv = process.env;
  afterEach(async () => {
    await shutdownEmailChannel();
    setEmailChannelBinding({});
    process.env = originalEnv;
  });

  it("returns early when the named account is missing from the config", async () => {
    await emailChannelPlugin.lifecycle.onAccountConfigChanged({
      prevCfg: {} as never,
      nextCfg: { channels: { email: { accounts: {} } } } as never,
      accountId: "support",
    });
    // No runtime is created when there's nothing to bring up.
    expect(getEmailChannelRuntime()).toBeNull();
  });

  it("creates a runtime and starts the named account when it appears in the config", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    setEmailChannelBinding({ alerts: new InMemoryAlertEmitter() });

    await emailChannelPlugin.lifecycle.onAccountConfigChanged({
      prevCfg: { channels: { email: { accounts: {} } } } as never,
      nextCfg: exampleCfg as never,
      accountId: "support",
    });

    const runtime = getEmailChannelRuntime();
    expect(runtime).not.toBeNull();
    expect(runtime!.listAccountIds()).toEqual(["support"]);
  });

  it("is idempotent across plugin-module re-evaluations (globalThis singleton)", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    setEmailChannelBinding({ alerts: new InMemoryAlertEmitter() });

    await emailChannelPlugin.lifecycle.onAccountConfigChanged({
      prevCfg: { channels: { email: { accounts: {} } } } as never,
      nextCfg: exampleCfg as never,
      accountId: "support",
    });
    const first = getEmailChannelRuntime();

    await emailChannelPlugin.lifecycle.onAccountConfigChanged({
      prevCfg: exampleCfg as never,
      nextCfg: exampleCfg as never,
      accountId: "support",
    });
    const second = getEmailChannelRuntime();

    // The runtime singleton lives on globalThis so the second call to
    // ensureRuntime (and a hypothetical second plugin-module evaluation)
    // reuses the same instance instead of allocating a new one.
    expect(second).toBe(first);
  });
});
