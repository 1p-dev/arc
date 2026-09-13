// The battery: raw fixture mails driven through the whole inbound pipeline.
//
// Every other suite here tests one gate against a hand-built message object.
// This one starts from RFC 5322 bytes, so the header parsing, the
// Authentication-Results reader and the filter gate are all exercised together
// on exactly the text the Brevo probe and the webhook curl put on the wire.
// A fixture that behaves differently here than it does on mai is the bug this
// suite exists to catch.

import { describe, expect, it } from "vitest";
import { DedupeCache } from "../src/inbound/dedupe.js";
import { RateLimiter } from "../src/inbound/filtering.js";
import { runInboundPipeline, type PipelineContext } from "../src/inbound/pipeline.js";
import { InMemoryAlertEmitter } from "../src/operator-alerts.js";
import type { EmailFilterConfig, ResolvedEmailAccount } from "../src/types.js";

function account(filters: Partial<EmailFilterConfig> = {}): ResolvedEmailAccount {
  return {
    accountId: "support",
    address: "support@example.com",
    displayName: "",
    inbound: {
      mode: "webhook",
      webhook: { provider: "generic", path: "/email/inbound/support" },
    },
    outbound: {
      smtp: { host: "h", port: 465, secure: true, user: "u", pass: { type: "env", name: "X" } },
      replyToMode: "thread",
      from: "Support <support@example.com>",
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
      ...filters,
    },
    bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
    resolvedSecrets: { inboundPass: "", outboundPass: "" },
  };
}

function context(filters: Partial<EmailFilterConfig> = {}): PipelineContext {
  return {
    account: account(filters),
    dedupe: new DedupeCache(100),
    rateLimiter: new RateLimiter(undefined, undefined),
    alerts: new InMemoryAlertEmitter(),
  };
}

/**
 * A fixture mail. `auth` is written as a real Authentication-Results header so
 * the pipeline's own parser decides the verdicts, exactly as it does for mail
 * a relay delivered. That is what makes a fail case reproducible without
 * forging a signature.
 */
function fixture(options: {
  id: string;
  from?: string;
  subject?: string;
  body?: string;
  auth?: { spf?: string; dkim?: string; dmarc?: string };
  extraHeaders?: string[];
}): string {
  const lines = [
    `Message-ID: <${options.id}@fixture.local>`,
    `From: ${options.from ?? "Alice <alice@customer.com>"}`,
    "To: Support <support@example.com>",
    `Subject: ${options.subject ?? "Hello there"}`,
    "Date: Sat, 13 Sep 2026 10:00:00 +0000",
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
  ];
  if (options.auth) {
    const parts = [
      `spf=${options.auth.spf ?? "none"}`,
      `dkim=${options.auth.dkim ?? "none"}`,
      `dmarc=${options.auth.dmarc ?? "none"}`,
    ];
    lines.push(`Authentication-Results: mx.example.com; ${parts.join("; ")}`);
  }
  lines.push(...(options.extraHeaders ?? []));
  lines.push("", options.body ?? "Please could you take a look at this.", "");
  return lines.join("\r\n");
}

async function run(ctx: PipelineContext, raw: string) {
  return runInboundPipeline(ctx, { source: "webhook", accountId: "support", raw });
}

describe("inbound battery: raw fixtures through the whole pipeline", () => {
  it("accepts a clean mail with every gate off", async () => {
    const outcome = await run(context(), fixture({ id: "clean" }));
    expect(outcome.outcome).toBe("accept");
  });

  it("reads the auth verdicts off the Authentication-Results header", async () => {
    const outcome = await run(context(), fixture({ id: "auth", auth: { spf: "fail", dkim: "fail", dmarc: "fail" } }));
    expect(outcome.outcome).toBe("accept");
    expect(outcome.message.authResults).toEqual({ spf: "fail", dkim: "fail", dmarc: "fail" });
  });

  const authCases: Array<{
    name: string;
    filters: Partial<EmailFilterConfig>;
    auth: { spf?: string; dkim?: string; dmarc?: string };
    expect: "accept" | "reject";
    stage?: string;
  }> = [
    {
      name: "spf pass under requireSpf strict",
      filters: { requireSpf: "strict" },
      auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
      expect: "accept",
    },
    {
      name: "spf fail under requireSpf not-fail",
      filters: { requireSpf: "not-fail" },
      auth: { spf: "fail", dkim: "pass", dmarc: "pass" },
      expect: "reject",
      stage: "filter",
    },
    {
      name: "dkim fail under requireDkim not-fail",
      filters: { requireDkim: "not-fail" },
      auth: { spf: "pass", dkim: "fail", dmarc: "pass" },
      expect: "reject",
      stage: "filter",
    },
    {
      name: "dmarc fail under requireDmarc not-fail is a security reject",
      filters: { requireDmarc: "not-fail" },
      auth: { spf: "fail", dkim: "fail", dmarc: "fail" },
      expect: "reject",
      stage: "security",
    },
    {
      name: "no Authentication-Results at all under requireSpf strict",
      filters: { requireSpf: "strict" },
      auth: {},
      expect: "reject",
      stage: "filter",
    },
  ];

  for (const testCase of authCases) {
    it(testCase.name, async () => {
      const outcome = await run(
        context(testCase.filters),
        fixture({ id: testCase.name.replace(/\W+/g, "-"), auth: testCase.auth }),
      );
      expect(outcome.outcome).toBe(testCase.expect);
      if (testCase.expect === "reject" && outcome.outcome === "reject") {
        expect(outcome.stage).toBe(testCase.stage);
      }
    });
  }

  it("rejects a no-reply sender when rejectNoReply is on and accepts it when it is off", async () => {
    const raw = fixture({ id: "noreply", from: "Shop <no-reply@shop.example>" });
    expect((await run(context({ rejectNoReply: true }), raw)).outcome).toBe("reject");
    expect((await run(context(), raw)).outcome).toBe("accept");
  });

  it("rejects bulk mail on Precedence and on List-Id when rejectBulk is on", async () => {
    const precedence = fixture({
      id: "bulk-precedence",
      extraHeaders: ["Precedence: bulk"],
    });
    const listId = fixture({
      id: "bulk-listid",
      extraHeaders: ["List-Id: Announcements <announce.example.com>"],
    });
    // rejectAutoSubmitted is off so the bulk gate is the one under test.
    expect((await run(context({ rejectAutoSubmitted: false, rejectBulk: true }), precedence)).outcome).toBe("reject");
    expect((await run(context({ rejectAutoSubmitted: false, rejectBulk: true }), listId)).outcome).toBe("reject");
    expect((await run(context({ rejectAutoSubmitted: false }), listId)).outcome).toBe("accept");
  });

  it("rejects real list mail on List-Unsubscribe when rejectListUnsubscribe is on", async () => {
    // The header only reaches the filter through mailparser's folded `list`
    // object, so this fixture is the one that proves the gate works on mail
    // rather than on a hand-built message.
    const raw = fixture({
      id: "listunsub",
      extraHeaders: ["List-Unsubscribe: <mailto:leave@list.example>, <https://list.example/leave>"],
    });
    expect((await run(context({ rejectListUnsubscribe: true }), raw)).outcome).toBe("reject");
    expect((await run(context(), raw)).outcome).toBe("accept");
  });

  it("blocks a banned Reply-To on real headers, while allowFrom still admits the mail", async () => {
    const raw = fixture({
      id: "replyto",
      from: "Alice <alice@customer.com>",
      extraHeaders: ["Reply-To: Helpful <banned@spam.example>"],
    });
    expect((await run(context({ blockFrom: ["banned@spam.example"] }), raw)).outcome).toBe("reject");
    // Admission reads From and Sender only, so the off-list Reply-To does not
    // turn away a mail from an allowlisted sender.
    expect((await run(context({ allowFrom: ["@customer.com"] }), raw)).outcome).toBe("accept");
    expect((await run(context(), raw)).outcome).toBe("accept");
  });

  it("applies allowFrom and blockFrom in that order on real headers", async () => {
    const raw = fixture({ id: "gated", from: "Alice <alice@customer.com>" });
    expect((await run(context({ allowFrom: ["@customer.com"] }), raw)).outcome).toBe("accept");
    expect((await run(context({ allowFrom: ["@other.example"] }), raw)).outcome).toBe("reject");
    expect((await run(context({ allowFrom: ["@customer.com"], blockFrom: ["alice@customer.com"] }), raw)).outcome).toBe(
      "reject",
    );
  });

  it("applies requireSubject and maxBodyKb", async () => {
    const wrongSubject = fixture({ id: "subj", subject: "hello" });
    expect((await run(context({ requireSubject: ["^\\[TICKET-"] }), wrongSubject)).outcome).toBe("reject");
    const rightSubject = fixture({ id: "subj-ok", subject: "[TICKET-7] door" });
    expect((await run(context({ requireSubject: ["^\\[TICKET-"] }), rightSubject)).outcome).toBe("accept");

    const big = fixture({ id: "big", body: "x".repeat(4096) });
    expect((await run(context({ maxBodyKb: 1 }), big)).outcome).toBe("reject");
    expect((await run(context({ maxBodyKb: 64 }), big)).outcome).toBe("accept");
  });

  it("leaves every fixture accepted when no option is configured, which is the invariant", async () => {
    // The same fixtures that each trip a gate above, with a default filter
    // block: an account nobody reconfigured sees no change at all.
    const raws = [
      fixture({ id: "inv-1", from: "Shop <no-reply@shop.example>" }),
      fixture({ id: "inv-2", extraHeaders: ["List-Id: Announcements <announce.example.com>"] }),
      fixture({ id: "inv-3", subject: "anything at all" }),
      fixture({ id: "inv-4", body: "x".repeat(200_000) }),
      fixture({ id: "inv-5", auth: { spf: "fail", dkim: "fail", dmarc: "fail" } }),
      fixture({ id: "inv-6", from: "Mallory <mallory@spam.example>" }),
      fixture({ id: "inv-7", extraHeaders: ["List-Unsubscribe: <mailto:leave@list.example>"] }),
      fixture({ id: "inv-8", extraHeaders: ["Reply-To: Someone Else <else@elsewhere.example>"] }),
    ];
    for (const raw of raws) {
      expect((await run(context(), raw)).outcome).toBe("accept");
    }
  });
});
