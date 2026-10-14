// What an account without a live IMAP socket reports about itself.
//
// The gateway's health monitor reads `connected` and nothing else to decide an
// account is disconnected. An account with no IMAP monitor never sets it, so it
// kept the `false` that startAccount seeds before the transport is up, and the
// monitor restarted it every ten minutes and then parked it as
// restart-exhausted. Both accounts on mai were hit on 2026-09-13: "probe"
// (webhook mode) and "operator-slug", whose IMAP block had been removed from the
// config, leaving it send-only.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmailChannelRuntime, type EmailAccountRuntimeStatus } from "../src/host-wiring.js";
import type { ImapFailureNotice } from "../src/inbound/imap-failure-notice.js";
import { InMemoryAlertEmitter } from "../src/operator-alerts.js";
import type { SmtpSendInput, SmtpSendResult, SmtpTransport } from "../src/outbound/smtp-adapter.js";
import { InMemoryThreadStore } from "../src/thread-store.js";
import type { EmailChannelConfig } from "../src/types.js";

const routeRegistry = vi.hoisted(() => ({
  registered: [] as string[],
  outcome: { registered: true, reason: null as string | null },
  unregisterCalls: 0,
}));

vi.mock("player-one/plugin-sdk/webhook-ingress", () => ({
  normalizePluginHttpPath: (path: string | null, fallback: string) => path ?? fallback,
  registerPluginHttpRoute: (params: {
    path: string;
    onOutcome?: (outcome: { registered: boolean; path: string | null; reason: string | null }) => void;
  }) => {
    params.onOutcome?.({
      registered: routeRegistry.outcome.registered,
      path: params.path,
      reason: routeRegistry.outcome.reason,
    });
    if (routeRegistry.outcome.registered) {
      routeRegistry.registered.push(params.path);
    }
    return () => {
      routeRegistry.unregisterCalls += 1;
    };
  },
}));

function fakeTransport(): SmtpTransport {
  return {
    async send(input: SmtpSendInput): Promise<SmtpSendResult> {
      return {
        messageId: input.headers["Message-ID"] ?? "",
        accepted: input.to.map((t) => t.address),
        rejected: [],
        response: "250 OK",
      };
    },
    async probe() {},
    async close() {},
  };
}

function outbound() {
  return {
    smtp: {
      host: "smtp.example.com",
      port: 465,
      secure: true,
      user: "ops@example.com",
      pass: { type: "env" as const, name: "EMAIL_PASS" },
    },
    replyToMode: "thread" as const,
    from: "Ops <ops@example.com>",
  };
}

function filters() {
  return {
    requireDmarc: "off" as const,
    rejectAutoSubmitted: true,
    rejectListUnsubscribe: false,
    allowFrom: [],
    blockSubject: [],
    blockBody: [],
    attachment: { maxSizeMb: 25, blockExt: [] },
    rateLimit: {},
  };
}

function accountShell() {
  return {
    address: "ops@example.com",
    displayName: "Ops",
    auth: { mode: "password" as const },
    outbound: outbound(),
    quoteStrip: true,
    filters: filters(),
    bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
    preserveSubaddress: false,
  };
}

function webhookConfig(): EmailChannelConfig {
  return {
    defaultAccount: "probe",
    accounts: {
      probe: {
        ...accountShell(),
        inbound: {
          mode: "webhook",
          unclaimed: "agent",
          webhook: { provider: "generic", path: "/email/inbound/probe" },
        },
      },
    },
  } as unknown as EmailChannelConfig;
}

function sendOnlyConfig(): EmailChannelConfig {
  return {
    defaultAccount: "operator-slug",
    accounts: {
      operator-slug: accountShell(),
    },
  } as unknown as EmailChannelConfig;
}

function createRuntime(channelConfig: EmailChannelConfig): EmailChannelRuntime {
  return new EmailChannelRuntime({
    channelConfig,
    agentIdFor: () => "main",
    alerts: new InMemoryAlertEmitter(),
    transportFor: () => fakeTransport(),
    threadStoreFor: () => new InMemoryThreadStore(),
    stateDir: mkdtempSync(join(tmpdir(), "email-inbound-health-")),
    notifyImapFailure: null,
  });
}

async function withEnv(fn: () => Promise<void>): Promise<void> {
  const original = process.env.EMAIL_PASS;
  process.env.EMAIL_PASS = "pw";
  try {
    await fn();
  } finally {
    if (original === undefined) delete process.env.EMAIL_PASS;
    else process.env.EMAIL_PASS = original;
  }
}

describe("an account with no IMAP monitor reports its own health", () => {
  beforeEach(() => {
    routeRegistry.registered.length = 0;
    routeRegistry.outcome = { registered: true, reason: null };
    routeRegistry.unregisterCalls = 0;
  });

  it("reports a webhook account connected once its route is bound", async () => {
    await withEnv(async () => {
      const rt = createRuntime(webhookConfig());
      await rt.startAccount("probe");
      const status = rt.getAccountStatus("probe");
      expect(routeRegistry.registered).toEqual(["/email/inbound/probe"]);
      expect(status.running).toBe(true);
      expect(status.connected).toBe(true);
      expect(status.healthState).toBe("connected");
      expect(status.lastError).toBeNull();
      await rt.stop();
    });
  });

  it("reports a webhook account NOT connected when its route was refused", async () => {
    await withEnv(async () => {
      routeRegistry.outcome = { registered: false, reason: "route already owned by proxy" };
      const rt = createRuntime(webhookConfig());
      await rt.startAccount("probe");
      const status = rt.getAccountStatus("probe");
      expect(status.connected).toBe(false);
      expect(status.healthState).toBe("error");
      expect(status.lastError).toContain("route already owned by proxy");
      await rt.stop();
    });
  });

  it("reports a send-only account connected: there is no connection to lose", async () => {
    await withEnv(async () => {
      const rt = createRuntime(sendOnlyConfig());
      await rt.startAccount("operator-slug");
      const status = rt.getAccountStatus("operator-slug");
      expect(status.running).toBe(true);
      expect(status.connected).toBe(true);
      expect(status.healthState).toBe("connected");
      await rt.stop();
    });
  });

  it("publishes the connected state to the gateway's status sink, not only to itself", async () => {
    // The health monitor reads what the sink published, so a status that is
    // right in the runtime and never published is still the outage.
    await withEnv(async () => {
      const published: EmailAccountRuntimeStatus[] = [];
      const rt = createRuntime(webhookConfig());
      await rt.startAccount("probe", (status) => published.push(status));
      expect(published.length).toBeGreaterThan(0);
      expect(published.at(-1)?.connected).toBe(true);
      expect(published.at(-1)?.healthState).toBe("connected");
      await rt.stop();
    });
  });

  it("tears the route down with the account", async () => {
    await withEnv(async () => {
      const rt = createRuntime(webhookConfig());
      await rt.startAccount("probe");
      await rt.stopAccount("probe");
      expect(routeRegistry.unregisterCalls).toBe(1);
      expect(rt.getAccountStatus("probe").connected).toBe(false);
      expect(rt.getAccountStatus("probe").healthState).toBe("stopped");
    });
  });
});

describe("the notice when the gateway parks the account", () => {
  function createNoticedRuntime(notices: ImapFailureNotice[]): EmailChannelRuntime {
    return new EmailChannelRuntime({
      channelConfig: sendOnlyConfig(),
      agentIdFor: () => "main",
      alerts: new InMemoryAlertEmitter(),
      transportFor: () => fakeTransport(),
      threadStoreFor: () => new InMemoryThreadStore(),
      stateDir: mkdtempSync(join(tmpdir(), "email-park-notice-")),
      notifyImapFailure: async (notice) => {
        notices.push(notice);
      },
    });
  }

  it("says it once, in the operator's chat, naming the address and the diagnostic", async () => {
    await withEnv(async () => {
      const notices: ImapFailureNotice[] = [];
      const rt = createNoticedRuntime(notices);
      await rt.startAccount("operator-slug");
      await rt.noticeRestartExhausted("operator-slug", "health monitor exhausted 3 consecutive restart attempts", 0);

      expect(notices).toHaveLength(1);
      expect(notices[0]!.parked).toBe(true);
      expect(notices[0]!.address).toBe("ops@example.com");
      expect(notices[0]!.text).toContain("ops@example.com");
      expect(notices[0]!.text).toContain("automatic restarts have been given up on");
      expect(notices[0]!.text).toContain("health monitor exhausted 3 consecutive restart attempts");
      // Never names IMAP: the gateway parks webhook and send-only accounts too.
      expect(notices[0]!.text).not.toContain("IMAP");
      await rt.stop();
    });
  });

  it("does not repeat the same park", async () => {
    await withEnv(async () => {
      const notices: ImapFailureNotice[] = [];
      const rt = createNoticedRuntime(notices);
      await rt.startAccount("operator-slug");
      await rt.noticeRestartExhausted("operator-slug", "gave up", 0);
      await rt.noticeRestartExhausted("operator-slug", "gave up", 0);
      expect(notices).toHaveLength(1);
      await rt.stop();
    });
  });

  it("says a later park again", async () => {
    await withEnv(async () => {
      const notices: ImapFailureNotice[] = [];
      const rt = createNoticedRuntime(notices);
      await rt.startAccount("operator-slug");
      await rt.noticeRestartExhausted("operator-slug", "gave up", 0);
      await rt.noticeRestartExhausted("operator-slug", "gave up again", 10 * 60_000);
      expect(notices).toHaveLength(2);
      await rt.stop();
    });
  });

  it("forgets the episode when delivery fails, so the next park tries again", async () => {
    await withEnv(async () => {
      const errors: Error[] = [];
      let attempts = 0;
      const rt = new EmailChannelRuntime({
        channelConfig: sendOnlyConfig(),
        agentIdFor: () => "main",
        alerts: new InMemoryAlertEmitter(),
        transportFor: () => fakeTransport(),
        threadStoreFor: () => new InMemoryThreadStore(),
        stateDir: mkdtempSync(join(tmpdir(), "email-park-notice-fail-")),
        onMonitorError: (err) => errors.push(err),
        notifyImapFailure: async () => {
          attempts += 1;
          throw new Error("chat unavailable");
        },
      });
      await rt.startAccount("operator-slug");
      await rt.noticeRestartExhausted("operator-slug", "gave up", 0);
      await rt.noticeRestartExhausted("operator-slug", "gave up", 0);
      expect(attempts).toBe(2);
      expect(errors.map((err) => err.message)).toEqual(["chat unavailable", "chat unavailable"]);
      await rt.stop();
    });
  });

  it("stays silent when the notice is switched off", async () => {
    await withEnv(async () => {
      const rt = createRuntime(sendOnlyConfig());
      await rt.startAccount("operator-slug");
      await expect(rt.noticeRestartExhausted("operator-slug", "gave up", 0)).resolves.toBeUndefined();
      await rt.stop();
    });
  });
});
