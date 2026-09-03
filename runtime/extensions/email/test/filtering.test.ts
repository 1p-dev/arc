import { describe, expect, it } from "vitest";
import { RateLimiter, runFilters } from "../src/inbound/filtering.js";
import type { EmailFilterConfig, NormalisedInboundEmail } from "../src/types.js";

function baseMsg(overrides: Partial<NormalisedInboundEmail> = {}): NormalisedInboundEmail {
  return {
    messageId: "test@h",
    threadRoot: "test@h",
    inReplyTo: null,
    references: [],
    from: { address: "alice@customer.com", name: "Alice" },
    to: [{ address: "support@example.com", name: null }],
    cc: [],
    subject: "Hello",
    date: new Date(),
    bodyText: "Just a regular note.",
    bodyHtml: null,
    strippedBodyText: "Just a regular note.",
    attachments: [],
    headers: {},
    authResults: { spf: "pass", dkim: "pass", dmarc: "pass" },
    raw: { source: "imap", accountId: "support" },
    ...overrides,
  };
}

function baseFilters(overrides: Partial<EmailFilterConfig> = {}): EmailFilterConfig {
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

describe("runFilters — ordered stages", () => {
  it("accepts a clean message by default", () => {
    const result = runFilters(baseMsg(), baseFilters(), new RateLimiter(undefined, undefined));
    expect(result.outcome).toBe("accept");
  });

  it("rejects at sender stage when allowlist mismatches", () => {
    const result = runFilters(
      baseMsg({ from: { address: "stranger@evil.biz", name: null } }),
      baseFilters({ allowFrom: ["*@customer.com"] }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("sender");
  });

  it("rejects at dmarc stage", () => {
    const result = runFilters(
      baseMsg({ authResults: { spf: "pass", dkim: "pass", dmarc: "fail" } }),
      baseFilters({ requireDmarc: "strict" }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("dmarc");
  });

  it("rejects Auto-Submitted: auto-replied", () => {
    const result = runFilters(
      baseMsg({ headers: { "auto-submitted": "auto-replied" } }),
      baseFilters(),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("autosubmitted");
  });

  it("rejects Precedence: bulk", () => {
    const result = runFilters(
      baseMsg({ headers: { precedence: "bulk" } }),
      baseFilters(),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("autosubmitted");
  });

  it("accepts Auto-Submitted: no", () => {
    const result = runFilters(
      baseMsg({ headers: { "auto-submitted": "no" } }),
      baseFilters(),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("accept");
  });

  it("rejects when List-Unsubscribe present and configured", () => {
    const result = runFilters(
      baseMsg({ headers: { "list-unsubscribe": "<mailto:unsub@x.com>" } }),
      baseFilters({ rejectListUnsubscribe: true }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("list-unsubscribe");
  });

  it("rejects by subject regex", () => {
    const result = runFilters(
      baseMsg({ subject: "[SPAM] buy more" }),
      baseFilters({ blockSubject: ["^\\[SPAM\\]"] }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("subject");
  });

  it("rejects by body regex", () => {
    const result = runFilters(
      baseMsg({ bodyText: "Buy cheap viagra now!" }),
      baseFilters({ blockBody: ["(?i)viagra"] }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("body");
  });

  it("rejects oversized attachment", () => {
    const result = runFilters(
      baseMsg({
        attachments: [
          {
            filename: "big.bin",
            contentType: "application/octet-stream",
            sizeBytes: 100 * 1024 * 1024,
            contentId: null,
          },
        ],
      }),
      baseFilters({ attachment: { maxSizeMb: 25, blockExt: [] } }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") expect(result.stage).toBe("attachment");
  });

  it("rejects blocked extension", () => {
    const result = runFilters(
      baseMsg({
        attachments: [
          { filename: "invoice.exe", contentType: "application/octet-stream", sizeBytes: 1024, contentId: null },
        ],
      }),
      baseFilters({ attachment: { maxSizeMb: 25, blockExt: [".exe"] } }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("reject");
  });

  it("survives invalid regex in config without throwing", () => {
    const result = runFilters(
      baseMsg({ subject: "normal" }),
      baseFilters({ blockSubject: ["[unclosed"] }),
      new RateLimiter(undefined, undefined),
    );
    expect(result.outcome).toBe("accept");
  });
});

describe("RateLimiter", () => {
  it("allows within window", () => {
    const rl = new RateLimiter({ count: 3, windowMs: 1000 }, undefined, () => 0);
    expect(rl.check("a@x.com").allowed).toBe(true);
    expect(rl.check("a@x.com").allowed).toBe(true);
    expect(rl.check("a@x.com").allowed).toBe(true);
    expect(rl.check("a@x.com").allowed).toBe(false);
  });

  it("resets after the window elapses", () => {
    let now = 0;
    const rl = new RateLimiter({ count: 2, windowMs: 1000 }, undefined, () => now);
    expect(rl.check("a@x.com").allowed).toBe(true);
    expect(rl.check("a@x.com").allowed).toBe(true);
    expect(rl.check("a@x.com").allowed).toBe(false);
    now = 2000;
    expect(rl.check("a@x.com").allowed).toBe(true);
  });

  it("enforces per-domain cap across senders", () => {
    const rl = new RateLimiter(undefined, { count: 2, windowMs: 1000 }, () => 0);
    expect(rl.check("a@evil.biz").allowed).toBe(true);
    expect(rl.check("b@evil.biz").allowed).toBe(true);
    expect(rl.check("c@evil.biz").allowed).toBe(false);
  });
});
