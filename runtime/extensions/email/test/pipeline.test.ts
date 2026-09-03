import { describe, expect, it } from "vitest";
import { DedupeCache } from "../src/inbound/dedupe.js";
import { RateLimiter } from "../src/inbound/filtering.js";
import { processMessage, runInboundPipeline, type PipelineContext } from "../src/inbound/pipeline.js";
import { InMemoryAlertEmitter } from "../src/operator-alerts.js";
import type { NormalisedInboundEmail, ResolvedEmailAccount } from "../src/types.js";

function baseAccount(overrides: Partial<ResolvedEmailAccount["filters"]> = {}): ResolvedEmailAccount {
  return {
    accountId: "support",
    address: "support@example.com",
    displayName: "",
    inbound: {
      mode: "imap",
      imap: {
        host: "h",
        port: 993,
        secure: true,
        user: "u",
        pass: { type: "env", name: "X" },
        pollIntervalMs: 1000,
        useIdle: true,
        idleRefreshMs: 120000,
        folder: "INBOX",
        processExisting: false,
      },
    },
    outbound: {
      smtp: { host: "h", port: 465, secure: true, user: "u", pass: { type: "env", name: "X" } },
      replyToMode: "thread",
      from: "x <x@x.com>",
    },
    quoteStrip: true,
    filters: {
      requireDmarc: "off",
      rejectAutoSubmitted: true,
      rejectListUnsubscribe: false,
      allowFrom: [],
      blockSubject: [],
      blockBody: [],
      attachment: { maxSizeMb: 25, blockExt: [] },
      rateLimit: {},
      ...overrides,
    },
    bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
    resolvedSecrets: { inboundPass: "", outboundPass: "" },
  };
}

function baseMsg(overrides: Partial<NormalisedInboundEmail> = {}): NormalisedInboundEmail {
  return {
    messageId: "m@h",
    threadRoot: "m@h",
    inReplyTo: null,
    references: [],
    from: { address: "alice@customer.com", name: null },
    to: [{ address: "support@example.com", name: null }],
    cc: [],
    subject: "Hello",
    date: new Date(),
    bodyText: "body",
    bodyHtml: null,
    strippedBodyText: "body",
    attachments: [],
    headers: {},
    authResults: { spf: "pass", dkim: "pass", dmarc: "pass" },
    raw: { source: "imap", accountId: "support" },
    ...overrides,
  };
}

function ctx(account: ResolvedEmailAccount = baseAccount()): PipelineContext {
  return {
    account,
    dedupe: new DedupeCache(100),
    rateLimiter: new RateLimiter(undefined, undefined),
    alerts: new InMemoryAlertEmitter(),
  };
}

describe("runInboundPipeline — end-to-end over raw bytes", () => {
  it("accepts a clean DM and derives the sender peer", async () => {
    const raw = `From: alice@customer.com\nTo: support@example.com\nSubject: Hi\nMessage-ID: <fresh@h>\n\nhello`;
    const c = ctx();
    const result = await runInboundPipeline(c, { source: "imap", accountId: "support", raw });
    expect(result.outcome).toBe("accept");
    if (result.outcome === "accept") {
      expect(result.peer).toEqual({
        kind: "dm",
        id: "alice@customer.com",
        address: "alice@customer.com",
      });
    }
  });
});

describe("processMessage", () => {
  it("accepts a clean message and emits no alerts", async () => {
    const c = ctx();
    const r = await processMessage(c, baseMsg());
    expect(r.outcome).toBe("accept");
    expect((c.alerts as InMemoryAlertEmitter).alerts).toHaveLength(0);
  });

  it("classifies bounce and emits operator alert — no agent dispatch", async () => {
    const c = ctx();
    const r = await processMessage(
      c,
      baseMsg({
        from: { address: "mailer-daemon@example.com", name: null },
        subject: "Delivery Status Notification (Failure)",
        bodyText:
          "Delivery failure\n" +
          "Content-Type: message/delivery-status\n\n" +
          "Original-Message-ID: <orig@example.com>\n" +
          "Diagnostic-Code: smtp; 550 user unknown",
      }),
    );
    expect(r.outcome).toBe("bounce");
    const alerts = (c.alerts as InMemoryAlertEmitter).alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.kind).toBe("bounce");
    expect(alerts[0]!.originalOutboundMessageId).toBe("orig@example.com");
    expect(alerts[0]!.markTaskFailed).toBe(true);
  });

  it("dedupes a repeated message", async () => {
    const c = ctx();
    const first = await processMessage(c, baseMsg());
    expect(first.outcome).toBe("accept");
    const second = await processMessage(c, baseMsg());
    expect(second.outcome).toBe("reject");
    if (second.outcome === "reject") expect(second.stage).toBe("dedupe");
  });

  it("emits security-reject alert when allowlist fails", async () => {
    const c = ctx(baseAccount({ allowFrom: ["*@customer.com"] }));
    const r = await processMessage(c, baseMsg({ from: { address: "stranger@evil.biz", name: null } }));
    expect(r.outcome).toBe("reject");
    if (r.outcome === "reject") expect(r.stage).toBe("security");
    const alerts = (c.alerts as InMemoryAlertEmitter).alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.kind).toBe("security-reject");
  });

  it("emits filter-reject alert for subject regex match", async () => {
    const c = ctx(baseAccount({ blockSubject: ["^\\[SPAM\\]"] }));
    const r = await processMessage(c, baseMsg({ subject: "[SPAM] buy more" }));
    expect(r.outcome).toBe("reject");
    if (r.outcome === "reject") expect(r.stage).toBe("filter");
    const alerts = (c.alerts as InMemoryAlertEmitter).alerts;
    expect(alerts[0]!.kind).toBe("filter-reject");
    expect(alerts[0]!.details?.stage).toBe("subject");
  });

  it("surfaces bounce alert even with empty reason when diagnostic code missing", async () => {
    const c = ctx();
    const r = await processMessage(
      c,
      baseMsg({
        from: { address: "postmaster@relay.example.com", name: null },
        bodyText: "bounce without structure",
      }),
    );
    expect(r.outcome).toBe("bounce");
    const alerts = (c.alerts as InMemoryAlertEmitter).alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.reason).toContain("delivery failed");
  });

  it("auto-reply carries the sender peer but remains marked autoreply", async () => {
    const c = ctx();
    const r = await processMessage(
      c,
      baseMsg({
        subject: "Out of Office: back Monday",
      }),
    );
    expect(r.outcome).toBe("autoreply");
    if (r.outcome === "autoreply") {
      expect(r.peer).toMatchObject({ kind: "dm", id: "alice@customer.com" });
    }
  });

  describe("self-loop drop", () => {
    it("rejects an inbound where From equals the account address (forward bounce-back)", async () => {
      const c = ctx();
      const r = await processMessage(
        c,
        baseMsg({
          messageId: "loop-1@h",
          from: { address: "support@example.com", name: null },
          subject: "Re: ticket",
          bodyText: "anything",
        }),
      );
      expect(r.outcome).toBe("reject");
      if (r.outcome === "reject") {
        expect(r.stage).toBe("self-loop");
      }
    });

    it("self-loop comparison is case-insensitive", async () => {
      const c = ctx();
      const r = await processMessage(
        c,
        baseMsg({
          messageId: "loop-2@h",
          from: { address: "Support@Example.COM", name: null },
        }),
      );
      expect(r.outcome).toBe("reject");
      if (r.outcome === "reject") expect(r.stage).toBe("self-loop");
    });

    it("does NOT reject mail FROM a different sender TO the account", async () => {
      const c = ctx();
      const r = await processMessage(
        c,
        baseMsg({
          messageId: "ok-1@h",
          from: { address: "alice@customer.com", name: null },
        }),
      );
      expect(r.outcome).toBe("accept");
    });

    it("self-loop drop fires BEFORE dedupe so a future legitimate message with the same id still passes", async () => {
      const c = ctx();
      const a = await processMessage(
        c,
        baseMsg({ messageId: "lp@h", from: { address: "support@example.com", name: null } }),
      );
      const b = await processMessage(
        c,
        baseMsg({ messageId: "lp@h", from: { address: "support@example.com", name: null } }),
      );
      expect(a.outcome === "reject" && a.stage === "self-loop").toBe(true);
      expect(b.outcome === "reject" && b.stage === "self-loop").toBe(true);
      const ok = await processMessage(
        c,
        baseMsg({ messageId: "lp@h", from: { address: "alice@customer.com", name: null } }),
      );
      expect(ok.outcome).toBe("accept");
    });

    it("self-loop drop does NOT generate an operator alert (silent loop-prevention)", async () => {
      const c = ctx();
      await processMessage(c, baseMsg({ messageId: "silent@h", from: { address: "support@example.com", name: null } }));
      expect((c.alerts as InMemoryAlertEmitter).alerts).toHaveLength(0);
    });
  });

  it("NEVER silently drops anything — rejected messages always generate an alert", async () => {
    const c = ctx(baseAccount({ allowFrom: ["*@customer.com"], blockSubject: ["^\\[SPAM\\]"] }));
    // Security reject
    await processMessage(c, baseMsg({ messageId: "1@h", bodyText: "a", from: { address: "x@evil.biz", name: null } }));
    // Filter reject
    await processMessage(c, baseMsg({ messageId: "2@h", bodyText: "b", subject: "[SPAM] noise" }));
    // Bounce
    await processMessage(
      c,
      baseMsg({
        messageId: "3@h",
        bodyText: "c",
        from: { address: "mailer-daemon@x.com", name: null },
      }),
    );
    const alerts = (c.alerts as InMemoryAlertEmitter).alerts;
    expect(alerts.map((a) => a.kind).sort()).toEqual(["bounce", "filter-reject", "security-reject"]);
  });
});
