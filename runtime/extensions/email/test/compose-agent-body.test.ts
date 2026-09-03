import { describe, it, expect } from "vitest";
import { composeAgentBody } from "../src/dispatch.js";
import type { NormalisedInboundEmail } from "../src/types.js";

function makeEmail(overrides: Partial<NormalisedInboundEmail> = {}): NormalisedInboundEmail {
  return {
    messageId: "<msg-1@example.com>",
    threadRoot: "<msg-1@example.com>",
    inReplyTo: null,
    references: [],
    from: { address: "alice@example.com", name: "Alice Example" },
    to: [{ address: "us@example.com", name: null }],
    cc: [],
    subject: "Quote request",
    date: new Date("2026-05-12T10:00:00Z"),
    bodyText: "Hi, can you send me a quote?",
    bodyHtml: null,
    strippedBodyText: "Hi, can you send me a quote?",
    attachments: [],
    headers: {},
    authResults: { spf: "pass", dkim: "pass", dmarc: "pass" },
    raw: { source: "imap", accountId: "sales" },
    ...overrides,
  };
}

describe("composeAgentBody", () => {
  it("prepends Subject / From / Auth header to the body when present", () => {
    const body = composeAgentBody(makeEmail());
    expect(body).toBe(
      "Subject: Quote request\n" +
        "From: Alice Example <alice@example.com>\n" +
        "Auth: dmarc=pass spf=pass dkim=pass\n" +
        "\n" +
        "Hi, can you send me a quote?",
    );
  });

  it("uses bare address when sender has no display name", () => {
    const body = composeAgentBody(makeEmail({ from: { address: "alice@example.com", name: null } }));
    expect(body).toContain("From: alice@example.com\n");
    expect(body).not.toContain("<alice@example.com>");
  });

  it("omits Subject line when subject is empty", () => {
    const body = composeAgentBody(makeEmail({ subject: "" }));
    expect(body).not.toMatch(/^Subject:/m);
    expect(body).toContain("From: Alice Example <alice@example.com>");
  });

  it("omits Subject line when subject is whitespace-only", () => {
    const body = composeAgentBody(makeEmail({ subject: "   " }));
    expect(body).not.toMatch(/^Subject:/m);
  });

  it("includes DMARC fail in the header so flows can see auth state", () => {
    const body = composeAgentBody(makeEmail({ authResults: { spf: "pass", dkim: "pass", dmarc: "fail" } }));
    expect(body).toContain("Auth: dmarc=fail spf=pass dkim=pass");
  });

  it("falls back to bodyText when strippedBodyText is empty", () => {
    const body = composeAgentBody(makeEmail({ strippedBodyText: "", bodyText: "raw body" }));
    expect(body.endsWith("raw body")).toBe(true);
  });

  it("returns empty string when both stripped and raw body are empty AND no header fields", () => {
    const body = composeAgentBody(
      makeEmail({
        subject: "",
        from: { address: "", name: null },
        authResults: undefined as unknown as NormalisedInboundEmail["authResults"],
        strippedBodyText: "",
        bodyText: "",
      }),
    );
    expect(body).toBe("");
  });
});
