import { describe, expect, it } from "vitest";
import { classifyBounce } from "../src/inbound/bounce-classifier.js";
import type { NormalisedInboundEmail } from "../src/types.js";

function msg(overrides: Partial<NormalisedInboundEmail> = {}): NormalisedInboundEmail {
  return {
    messageId: "m@h",
    threadRoot: "m@h",
    inReplyTo: null,
    references: [],
    from: { address: "someone@x.com", name: null },
    to: [],
    cc: [],
    subject: "",
    date: new Date(),
    bodyText: "",
    bodyHtml: null,
    strippedBodyText: "",
    attachments: [],
    headers: {},
    authResults: { spf: "none", dkim: "none", dmarc: "none" },
    raw: { source: "imap", accountId: "support" },
    ...overrides,
  };
}

describe("classifyBounce", () => {
  it("classifies multipart/report as bounce", () => {
    const m = msg({
      headers: {
        "content-type": 'multipart/report; report-type=delivery-status; boundary="x"',
      },
      bodyText:
        "Delivery to the following recipient failed permanently:\n\n" +
        "Content-Type: message/delivery-status\n\n" +
        "Original-Message-ID: <orig@example.com>\n" +
        "Diagnostic-Code: smtp; 550 5.1.1 user unknown",
    });
    const c = classifyBounce(m);
    expect(c.kind).toBe("bounce");
    if (c.kind === "bounce") {
      expect(c.originalMessageId).toBe("orig@example.com");
      expect(c.diagnosticCode).toContain("550");
    }
  });

  it("classifies mailer-daemon sender as bounce", () => {
    const c = classifyBounce(msg({ from: { address: "mailer-daemon@mail.example.com", name: null } }));
    expect(c.kind).toBe("bounce");
  });

  it("classifies postmaster sender as bounce", () => {
    const c = classifyBounce(msg({ from: { address: "postmaster@relay.example.com", name: null } }));
    expect(c.kind).toBe("bounce");
  });

  it("classifies Return-Path: <> as bounce", () => {
    const c = classifyBounce(msg({ headers: { "return-path": "<>" } }));
    expect(c.kind).toBe("bounce");
  });

  it("classifies Out of Office as autoreply", () => {
    const c = classifyBounce(msg({ subject: "Out of Office: back next week" }));
    expect(c.kind).toBe("autoreply");
  });

  it("classifies Auto-Submitted header as autoreply", () => {
    const c = classifyBounce(msg({ headers: { "auto-submitted": "auto-replied" } }));
    expect(c.kind).toBe("autoreply");
  });

  it("classifies regular mail as delivery", () => {
    const c = classifyBounce(
      msg({
        from: { address: "alice@customer.com", name: "Alice" },
        subject: "Question about invoice",
        bodyText: "Hi, quick question.",
      }),
    );
    expect(c.kind).toBe("delivery");
  });

  it("extracts Diagnostic-Code from body", () => {
    const c = classifyBounce(
      msg({
        from: { address: "mailer-daemon@x.com", name: null },
        bodyText:
          "The message could not be delivered.\n" +
          "Diagnostic-Code: smtp; 554 5.7.1 mailbox full\n" +
          "Final-Recipient: rfc822; a@x.com",
      }),
    );
    expect(c.kind).toBe("bounce");
    if (c.kind === "bounce") {
      expect(c.diagnosticCode).toContain("554");
    }
  });

  it("handles bounce with no diagnostic info", () => {
    const c = classifyBounce(
      msg({
        from: { address: "mailer-daemon@x.com", name: null },
        bodyText: "delivery failed",
      }),
    );
    expect(c.kind).toBe("bounce");
    if (c.kind === "bounce") {
      expect(c.diagnosticCode).toBeNull();
      expect(c.originalMessageId).toBeNull();
    }
  });
});
