// Smoke test for the ChannelPlugin SDK glue. Validates that the exported
// emailChannelPlugin object has the mandatory ChannelPlugin shape and that
// its config adapter works against a representative PlayerOneConfig slice.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_ID,
  emailChannelPlugin,
  getEmailChannelRuntime,
  setEmailChannelBinding,
  shutdownEmailChannel,
} from "../src/channel.js";
import { EmailChannelRuntime } from "../src/host-wiring.js";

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
    expect(emailChannelPlugin.gateway?.startAccount).toBeInstanceOf(Function);
    expect(emailChannelPlugin.gateway?.stopAccount).toBeInstanceOf(Function);
    expect("lifecycle" in emailChannelPlugin).toBe(false);
  });

  it("config.listAccountIds reads the email slice from PlayerOneConfig", () => {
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

  it("does not retain invalid raw config in the public config error graph", () => {
    const canary = "PRIVATE_EXEC_COMMAND";
    const invalid = {
      channels: {
        email: {
          accounts: {
            support: {
              address: "not-an-email",
              outbound: {
                smtp: {
                  host: "smtp.example.com",
                  user: "support@example.com",
                  pass: { type: "exec", cmd: canary },
                },
                from: "Support <support@example.com>",
              },
            },
          },
        },
      },
    };

    // The lenient parse (#501) degrades the invalid account to a stub instead
    // of failing the whole channel; the privacy property carries over: nothing
    // from the raw account config — the exec command especially — may survive
    // into the public stub or any error text.
    const stub = emailChannelPlugin.config.resolveAccount(invalid as never, "support");
    expect(stub.configInvalid).toBe(true);
    expect(JSON.stringify(stub)).not.toContain(canary);
    expect(emailChannelPlugin.config.unconfiguredReason?.(stub)).toBe(
      "Email account configuration is invalid. Check the account settings, then save again.",
    );

    // A channel-level shape failure still fails whole-channel, still safely.
    const brokenChannel = { channels: { email: { accounts: canary } } };
    try {
      emailChannelPlugin.config.resolveAccount(brokenChannel as never, "support");
      throw new Error("expected invalid email config to fail");
    } catch (error) {
      expect(error).toMatchObject({
        message: "Email channel configuration is invalid. Check the account settings, then save again.",
      });
      expect(error).not.toHaveProperty("cause");
      expect(String(error)).not.toContain(canary);
    }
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
      { account },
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
      { account },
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
    const result = await emailChannelPlugin.security!.assessInbound!({ account }, { senderIds: ["*"] });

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
      { account },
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

  it("exposes the restart-exhausted notice hook and stays quiet with no account runtime", async () => {
    // The gateway calls this when it parks an account. With no runtime
    // singleton yet (nothing has started) it must resolve, not throw.
    expect(emailChannelPlugin.gateway?.notifyRestartExhausted).toBeInstanceOf(Function);
    await expect(
      emailChannelPlugin.gateway!.notifyRestartExhausted!({
        cfg: exampleCfg as never,
        accountId: "support",
        account: emailChannelPlugin.config.resolveAccount(exampleCfg as never, "support"),
        diagnostic: "gave up after 3 restarts",
      }),
    ).resolves.toBeUndefined();
  });

  it("publishes runtime failures through channel status", async () => {
    const account = emailChannelPlugin.config.resolveAccount(exampleCfg as never, "support");
    const snapshot = await emailChannelPlugin.status!.buildAccountSnapshot!({
      account,
      runtime: {
        accountId: "support",
        running: true,
        connected: false,
        reconnectAttempts: 3,
        restartPending: true,
        healthState: "cooldown",
        lastError: "IMAP connection timed out",
      },
    });
    expect(snapshot).toMatchObject({
      accountId: "support",
      configured: true,
      running: true,
      connected: false,
      reconnectAttempts: 3,
      restartPending: true,
      healthState: "cooldown",
      lastError: "IMAP connection timed out",
    });

    expect(
      emailChannelPlugin.status!.collectStatusIssues!([{ ...snapshot, lastError: "agent route unavailable" }]),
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

describe("gateway account lifecycle", () => {
  const originalEnv = process.env;
  const makeContext = (abortSignal: AbortSignal, setStatus: ReturnType<typeof vi.fn>) => ({
    cfg: exampleCfg,
    accountId: "support",
    account: emailChannelPlugin.config.resolveAccount(exampleCfg as never, "support"),
    runtime: {},
    abortSignal,
    getStatus: () => ({ accountId: "support" }),
    setStatus,
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await shutdownEmailChannel();
    setEmailChannelBinding({});
    process.env = originalEnv;
  });

  it("keeps the gateway task alive until abort and cleans up even without a stop hook", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    const controller = new AbortController();
    const setStatus = vi.fn();
    const start = vi
      .spyOn(EmailChannelRuntime.prototype, "startAccount")
      .mockImplementation(async (_accountId, statusSink) => {
        statusSink?.({
          running: true,
          connected: false,
          healthState: "connecting",
          lastError: null,
          reconnectAttempts: 0,
          nextRetryAt: null,
          failureKind: null,
          lastConnectedAt: null,
          lastInboundAt: null,
          lastOutboundAt: null,
        });
      });
    const wait = vi.spyOn(EmailChannelRuntime.prototype, "waitForAccountCompletion").mockImplementation(
      async (_accountId, signal) =>
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
    );
    const stop = vi.spyOn(EmailChannelRuntime.prototype, "stopAccount").mockResolvedValue();
    const ctx = makeContext(controller.signal, setStatus) as never;

    let settled = false;
    const task = emailChannelPlugin.gateway!.startAccount!(ctx).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());

    expect(start).toHaveBeenCalledWith("support", expect.any(Function));
    expect(settled).toBe(false);
    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "support",
        running: true,
        healthState: "connecting",
      }),
    );

    controller.abort();
    await task;

    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith("support");
    expect(settled).toBe(true);
    expect(getEmailChannelRuntime()).not.toBeNull();
  });

  it("does not expose raw account-start errors through status or the thrown error graph", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    const canary = "PRIVATE_PROVIDER_RESPONSE";
    const setStatus = vi.fn();
    vi.spyOn(EmailChannelRuntime.prototype, "startAccount").mockRejectedValue(new Error(canary));

    const result = emailChannelPlugin.gateway!.startAccount!(
      makeContext(new AbortController().signal, setStatus) as never,
    );
    await expect(result).rejects.toMatchObject({
      message: "Email account could not start. Check its configuration and credentials, then save or reconnect it.",
    });
    await result.catch((error: Error & { cause?: unknown }) => {
      expect(error).not.toHaveProperty("cause");
      expect(String(error)).not.toContain(canary);
    });
    expect(JSON.stringify(setStatus.mock.calls)).not.toContain(canary);
  });

  it("explicit stop is idempotent after the aborted owner cleaned up", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    const controller = new AbortController();
    controller.abort();
    const setStatus = vi.fn();
    vi.spyOn(EmailChannelRuntime.prototype, "startAccount").mockResolvedValue();
    vi.spyOn(EmailChannelRuntime.prototype, "waitForAccountCompletion").mockResolvedValue();
    const stop = vi.spyOn(EmailChannelRuntime.prototype, "stopAccount").mockResolvedValue();
    const ctx = makeContext(controller.signal, setStatus) as never;

    await emailChannelPlugin.gateway!.startAccount!(ctx);
    await emailChannelPlugin.gateway!.stopAccount!(ctx);

    expect(stop).toHaveBeenCalledTimes(2);
    expect(setStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accountId: "support",
        running: false,
        healthState: "stopped",
      }),
    );
  });

  it("keeps terminal SMTP ownership until gateway abort, then cleans it up", async () => {
    process.env = { ...originalEnv, EMAIL_PASS: "pw" };
    const controller = new AbortController();
    const setStatus = vi.fn();
    vi.spyOn(EmailChannelRuntime.prototype, "startAccount").mockImplementation(async (_accountId, statusSink) => {
      statusSink?.({
        running: false,
        connected: false,
        healthState: "logged-out",
        lastError: "IMAP authentication failed; update the account credentials.",
        reconnectAttempts: 0,
        nextRetryAt: null,
        failureKind: "authentication",
        lastConnectedAt: null,
        lastInboundAt: null,
        lastOutboundAt: null,
      });
    });
    vi.spyOn(EmailChannelRuntime.prototype, "waitForAccountCompletion").mockImplementation(
      async (_accountId, signal) =>
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
    );
    const stop = vi.spyOn(EmailChannelRuntime.prototype, "stopAccount").mockResolvedValue();

    const task = emailChannelPlugin.gateway!.startAccount!(makeContext(controller.signal, setStatus) as never);

    await vi.waitFor(() =>
      expect(setStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({
          accountId: "support",
          running: false,
          healthState: "logged-out",
        }),
      ),
    );

    expect(stop).not.toHaveBeenCalled();
    expect(getEmailChannelRuntime()).not.toBeNull();

    controller.abort();
    await task;
    expect(stop).toHaveBeenCalledOnce();
  });

  it("treats a Google Workspace oauth2 account with no smtp block as configured in both isConfigured and status snapshot", () => {
    const gmailCfg = {
      channels: {
        email: {
          accounts: {
            gmail: {
              address: "jane@example.com",
              auth: {
                mode: "oauth2",
                provider: "google-workspace",
                connectionRef: {
                  source: "connection",
                  provider: "player-one",
                  adapter: "google-workspace",
                  id: "itm_google",
                },
              },
              outbound: { from: "Jane <jane@example.com>" },
            },
          },
        },
      },
    };
    const account = emailChannelPlugin.config.resolveAccount(gmailCfg as never, "gmail");
    expect(emailChannelPlugin.config.isConfigured!(account)).toBe(true);
    expect(emailChannelPlugin.status!.buildAccountSnapshot!({ account })).toMatchObject({
      accountId: "gmail",
      configured: true,
    });
  });
});
