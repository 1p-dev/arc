import { describe, expect, it } from "vitest";
import { buildDryRunMessage, dryRunFilters } from "../src/inbound/dry-run.js";
import { RateLimiter, runFilters } from "../src/inbound/filtering.js";
import type { EmailFilterConfig } from "../src/types.js";

function filters(overrides: Partial<EmailFilterConfig> = {}): EmailFilterConfig {
  return {
    requireDmarc: "off",
    rejectAutoSubmitted: true,
    rejectListUnsubscribe: false,
    allowFrom: [],
    blockSubject: [],
    blockBody: [],
    attachment: { maxSizeMb: 25, blockExt: [".exe"] },
    rateLimit: {},
    ...overrides,
  };
}

describe("buildDryRunMessage", () => {
  it("lower-cases the sender, fills the raw From header and defaults every auth verdict to none", () => {
    const message = buildDryRunMessage({ from: "  Alice@Customer.COM ", fromName: "Alice" }, "support");
    expect(message.from.address).toBe("alice@customer.com");
    expect(message.headers.from).toBe("Alice <alice@customer.com>");
    expect(message.authResults).toEqual({ spf: "none", dkim: "none", dmarc: "none" });
  });

  it("pins the auth verdicts the caller asks for, and ignores a value that is not one of them", () => {
    const message = buildDryRunMessage(
      { from: "a@b.com", spf: "softfail", dkim: "fail", dmarc: "quarantine" },
      "support",
    );
    expect(message.authResults).toEqual({ spf: "softfail", dkim: "fail", dmarc: "quarantine" });
    expect(buildDryRunMessage({ from: "a@b.com", spf: "maybe" as never }, "support").authResults.spf).toBe("none");
  });

  it("keeps an explicit From header the caller supplied rather than synthesising over it", () => {
    const message = buildDryRunMessage(
      { from: "alice@customer.com", headers: { From: "Alice <alice@customer.com>, sneaky@spam.example" } },
      "support",
    );
    expect(message.headers.from).toBe("Alice <alice@customer.com>, sneaky@spam.example");
  });
});

describe("dryRunFilters", () => {
  it("answers what the filters would do with a message from X with subject Y", () => {
    const result = dryRunFilters({
      accountId: "support",
      filters: filters({ requireSubject: ["^\\[TICKET-"] }),
      message: { from: "alice@customer.com", subject: "hello" },
    });
    expect(result.outcome).toBe("reject");
    expect(result.stage).toBe("subject-required");
    expect(result.accountId).toBe("support");
    expect(result.message).toEqual({ from: "alice@customer.com", subject: "hello", bodySizeKb: 0, attachments: 0 });
  });

  it("reports all three auth verdicts, whatever the gates are set to", () => {
    const result = dryRunFilters({
      accountId: "support",
      filters: filters(),
      message: { from: "alice@customer.com", spf: "fail", dkim: "pass", dmarc: "quarantine" },
    });
    expect(result.outcome).toBe("accept");
    expect(result.authResults).toEqual({ spf: "fail", dkim: "pass", dmarc: "quarantine" });
    for (const stage of ["dmarc", "spf", "dkim"]) {
      expect(result.stages.find((entry) => entry.stage === stage)?.outcome).toBe("off");
    }
  });

  it("agrees with the live filter on the same message", () => {
    // The whole point of the dry run: if these two ever disagree, the operator
    // is being told about a filter that is not the one running.
    const config = filters({
      allowFrom: ["@customer.com"],
      blockFrom: ["mallory@customer.com"],
      requireSpf: "strict",
      rejectNoReply: true,
      maxBodyKb: 1,
    });
    const cases = [
      { from: "alice@customer.com", spf: "pass" as const, body: "short" },
      { from: "mallory@customer.com", spf: "pass" as const, body: "short" },
      { from: "eve@elsewhere.example", spf: "pass" as const, body: "short" },
      { from: "alice@customer.com", spf: "none" as const, body: "short" },
      { from: "no-reply@customer.com", spf: "pass" as const, body: "short" },
      { from: "alice@customer.com", spf: "pass" as const, body: "x".repeat(4096) },
    ];
    for (const message of cases) {
      const dry = dryRunFilters({ accountId: "support", filters: config, message });
      const live = runFilters(buildDryRunMessage(message, "support"), config, new RateLimiter(undefined, undefined));
      expect(dry.outcome).toBe(live.outcome);
      if (live.outcome === "reject" && dry.outcome === "reject") {
        expect(dry.stage).toBe(live.stage);
        expect(dry.reason).toBe(live.reason);
      }
    }
  });

  it("reports the two sender spans apart, so a rejection names the right address", () => {
    const result = dryRunFilters({
      accountId: "support",
      filters: filters(),
      message: { from: "alice@customer.com", headers: { "reply-to": "desk@helpdesk.example" } },
    });
    expect(result.senders.all).toEqual(["alice@customer.com"]);
    expect(result.senders.replyTo).toEqual(["desk@helpdesk.example"]);
    expect(result.senders.primary).toBe("alice@customer.com");
  });

  it("counts an attachment and a body size so the size gates can be tested without a real file", () => {
    const result = dryRunFilters({
      accountId: "support",
      filters: filters(),
      message: {
        from: "alice@customer.com",
        body: "x".repeat(2048),
        attachments: [{ filename: "payload.exe", sizeBytes: 10 }],
      },
    });
    expect(result.message.bodySizeKb).toBe(2);
    expect(result.message.attachments).toBe(1);
    expect(result.outcome).toBe("reject");
    expect(result.stage).toBe("attachment");
  });
});
