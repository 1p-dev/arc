import { describe, expect, it } from "vitest";
import {
  describeAuthenticationResults,
  normaliseInbound,
  parseAuthenticationResults,
} from "../src/inbound/normalise.js";

const SIMPLE_EMAIL = `From: Alice <alice@customer.com>
To: Support <support@example.com>
Cc: Bob <bob@customer.com>
Subject: Invoice issue
Message-ID: <abc@customer.com>
Date: Mon, 13 Apr 2026 10:00:00 +0000
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8
Authentication-Results: example.com; spf=pass smtp.mailfrom=customer.com; dkim=pass header.d=customer.com; dmarc=pass (policy=none)

Hi team,

Our invoice #123 is wrong.

Thanks,
Alice
`;

const REPLY_EMAIL = `From: Alice <alice@customer.com>
To: support@example.com
Subject: Re: Invoice issue
Message-ID: <def@customer.com>
In-Reply-To: <abc@customer.com>
References: <abc@customer.com>
Date: Mon, 13 Apr 2026 10:05:00 +0000
Content-Type: text/plain

Any update?
`;

describe("normaliseInbound", () => {
  it("extracts core fields from a simple email", async () => {
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw: SIMPLE_EMAIL });
    expect(msg.messageId).toBe("abc@customer.com");
    expect(msg.subject).toBe("Invoice issue");
    expect(msg.from).toEqual({ address: "alice@customer.com", name: "Alice" });
    expect(msg.to).toEqual([{ address: "support@example.com", name: "Support" }]);
    expect(msg.cc).toEqual([{ address: "bob@customer.com", name: "Bob" }]);
    expect(msg.bodyText).toContain("invoice #123 is wrong");
  });

  it("gives a Message-ID-less email a STABLE synthetic id", async () => {
    // The placeholder used to be now+Math.random, which contradicted its own
    // "stable identifier for dedupe" comment -- the same malformed email got
    // a new identity on every normalise. It is content-derived now (and the
    // weak-randomness ratchet, temp-path-guard, bans the old idiom).
    const noId = SIMPLE_EMAIL.replace(/^Message-ID:.*\n/m, "");
    const first = await normaliseInbound({ source: "imap", accountId: "support", raw: noId });
    const second = await normaliseInbound({ source: "imap", accountId: "support", raw: noId });
    expect(first.messageId).toMatch(/^no-id\.[0-9a-f]{24}@unknown$/);
    expect(second.messageId).toBe(first.messageId);
    // ...and it really is derived from the content, not a constant.
    const different = await normaliseInbound({
      source: "imap",
      accountId: "support",
      raw: noId.replace("Invoice issue", "A different subject"),
    });
    expect(different.messageId).not.toBe(first.messageId);
  });

  it("resolves thread root from Message-ID when no chain", async () => {
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw: SIMPLE_EMAIL });
    expect(msg.threadRoot).toBe("abc@customer.com");
    expect(msg.inReplyTo).toBeNull();
    expect(msg.references).toEqual([]);
  });

  it("resolves thread root from References[0] on a reply", async () => {
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw: REPLY_EMAIL });
    expect(msg.messageId).toBe("def@customer.com");
    expect(msg.inReplyTo).toBe("abc@customer.com");
    expect(msg.references).toEqual(["abc@customer.com"]);
    expect(msg.threadRoot).toBe("abc@customer.com");
  });

  it("lower-cases addresses", async () => {
    const raw = SIMPLE_EMAIL.replace("alice@customer.com", "ALICE@Customer.COM");
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw });
    expect(msg.from.address).toBe("alice@customer.com");
  });

  it("synthesises a message id for emails without one", async () => {
    const raw = SIMPLE_EMAIL.replace(/Message-ID: <.+>\n/, "");
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw });
    expect(msg.messageId).toMatch(/no-id\..+@unknown/);
    expect(msg.threadRoot).toBe(msg.messageId);
  });

  it("parses Authentication-Results for SPF/DKIM/DMARC", async () => {
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw: SIMPLE_EMAIL });
    expect(msg.authResults.spf).toBe("pass");
    expect(msg.authResults.dkim).toBe("pass");
    expect(msg.authResults.dmarc).toBe("pass");
  });

  it("defaults auth results to 'none' when header missing", async () => {
    const raw = SIMPLE_EMAIL.replace(/Authentication-Results: .+\n/, "");
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw });
    expect(msg.authResults.spf).toBe("none");
    expect(msg.authResults.dkim).toBe("none");
    expect(msg.authResults.dmarc).toBe("none");
  });

  it("carries source metadata", async () => {
    const msg = await normaliseInbound({ source: "webhook", accountId: "billing", raw: SIMPLE_EMAIL });
    expect(msg.raw.source).toBe("webhook");
    expect(msg.raw.accountId).toBe("billing");
  });
});

describe("parseAuthenticationResults", () => {
  it("handles missing header", () => {
    expect(parseAuthenticationResults("")).toEqual({ spf: "none", dkim: "none", dmarc: "none" });
  });

  it("parses simple pass status", () => {
    expect(parseAuthenticationResults("mx; spf=pass smtp.mailfrom=x; dkim=pass; dmarc=pass")).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
    });
  });

  it("parses dmarc fail and keeps other mechanisms default", () => {
    expect(parseAuthenticationResults("mx; dmarc=fail")).toEqual({
      spf: "none",
      dkim: "none",
      dmarc: "fail",
    });
  });

  it("ignores unknown mechanism values", () => {
    expect(parseAuthenticationResults("mx; spf=gibberish")).toEqual({
      spf: "none",
      dkim: "none",
      dmarc: "none",
    });
  });
});

describe("only the topmost Authentication-Results counts", () => {
  it("never merges a lower header into the receiving server's verdict", async () => {
    const raw = SIMPLE_EMAIL.replace(
      /Authentication-Results: .+\n/,
      "Authentication-Results: mx.google.com; spf=fail smtp.mailfrom=evil.example; dkim=none; dmarc=fail header.from=customer.com\n" +
        "Authentication-Results: evil.example; spf=pass; dkim=pass; dmarc=pass\n",
    );
    const msg = await normaliseInbound({ source: "imap", accountId: "support", raw });
    expect(msg.authResults).toEqual({ spf: "fail", dkim: "none", dmarc: "fail" });
    expect(msg.authHeader).toMatchObject({ present: true, authServId: "mx.google.com", arc: "none", malformed: false });
  });

  it("ignores verdicts quoted inside a comment", () => {
    expect(parseAuthenticationResults("mx.google.com; arc=pass (i=1 dmarc=pass); dmarc=fail")).toMatchObject({
      dmarc: "fail",
    });
    expect(
      parseAuthenticationResults("mx.google.com; dmarc=fail; arc=pass (i=1 spf=pass dkim=pass dmarc=pass)"),
    ).toEqual({ spf: "none", dkim: "none", dmarc: "fail" });
  });

  it("names who wrote the header, and reads its ARC verdict", () => {
    expect(describeAuthenticationResults(null)).toEqual({ present: false, authServId: null, arc: "none" });
    expect(describeAuthenticationResults("MX.Google.com; arc=pass (i=1); dmarc=fail")).toEqual({
      present: true,
      authServId: "mx.google.com",
      arc: "pass",
    });
    // Microsoft 365 starts with a result and names no authserv-id.
    expect(
      describeAuthenticationResults(
        "spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=customer.com; dkim=pass header.d=customer.com;dmarc=pass action=none header.from=customer.com;compauth=pass reason=100",
      ),
    ).toEqual({ present: true, authServId: null, arc: "none" });
    expect(describeAuthenticationResults("mx.example 1; arc=fail; dmarc=pass").arc).toBe("fail");
  });
});
