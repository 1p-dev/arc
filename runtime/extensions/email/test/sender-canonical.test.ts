// Regression suite for upstream PR #39625's closure cause: multi-address
// From: header spoofing. The attack is described in detail in
// src/security/sender-canonical.ts.
//
// We test three shapes:
//   1. mailparser's parsed output with TWO entries in From
//   2. single-entry parsed output but raw header string contains extras
//   3. Reply-To / Sender contains an address not in From

import { describe, expect, it } from "vitest";
import {
  blockableAddresses,
  canonicaliseSenders,
  checkAllowList,
  extractRawAddresses,
} from "../src/security/sender-canonical.js";

describe("extractRawAddresses", () => {
  it("picks up bracketed addresses", () => {
    expect(extractRawAddresses("Alice <a@x.com>, Bob <b@y.com>")).toEqual(["a@x.com", "b@y.com"]);
  });

  it("picks up bare addresses", () => {
    expect(extractRawAddresses("a@x.com, b@y.com")).toEqual(["a@x.com", "b@y.com"]);
  });

  it("handles mixed bracketed and bare", () => {
    expect(extractRawAddresses("Alice <a@x.com>, b@y.com")).toEqual(["a@x.com", "b@y.com"]);
  });

  it("lowercases and dedupes", () => {
    expect(extractRawAddresses("A@X.COM, <a@x.com>")).toEqual(["a@x.com"]);
  });

  it("ignores non-email text", () => {
    expect(extractRawAddresses("Just a display name")).toEqual([]);
  });
});

describe("canonicaliseSenders", () => {
  it("captures mailparser-resolved multi-address From as a set", () => {
    const senders = canonicaliseSenders({
      from: [
        { address: "alice@customer.com", name: "Alice" },
        { address: "attacker@evil.biz", name: null },
      ],
    });
    expect(senders.all).toEqual(expect.arrayContaining(["alice@customer.com", "attacker@evil.biz"]));
    expect(senders.primary).toBe("alice@customer.com");
  });

  it("keeps Reply-To addresses in their own bucket, apart from the sender set", () => {
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: null },
      replyTo: { address: "attacker@evil.biz", name: null },
    });
    expect(senders.all).toEqual(["alice@customer.com"]);
    expect(senders.replyTo).toEqual(["attacker@evil.biz"]);
    // The blocklist reads both; the allowlist reads only the sender set.
    expect(blockableAddresses(senders)).toEqual(expect.arrayContaining(["alice@customer.com", "attacker@evil.biz"]));
  });

  it("does not repeat an address that is on both From and Reply-To", () => {
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: null },
      replyTo: { address: "alice@customer.com", name: null },
    });
    expect(senders.all).toEqual(["alice@customer.com"]);
    expect(senders.replyTo).toEqual([]);
    expect(blockableAddresses(senders)).toEqual(["alice@customer.com"]);
  });

  it("falls back to raw Reply-To header text, which is the shape the filter pipeline passes", () => {
    // The filter pipeline hands over `from` and `headers` and never the parsed
    // `replyTo` field, so the raw read is the only one that sees a live mail.
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: "Alice" },
      headers: {
        from: "Alice <alice@customer.com>",
        "reply-to": "Helpful Person <attacker@evil.biz>",
      },
    });
    expect(senders.all).toEqual(["alice@customer.com"]);
    expect(senders.replyTo).toEqual(["attacker@evil.biz"]);
    expect(senders.primary).toBe("alice@customer.com");
  });

  it("picks up every address in a multi-address raw Reply-To", () => {
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: "Alice" },
      headers: { "reply-to": "one@evil.biz, Two <two@evil.biz>" },
    });
    expect(senders.replyTo).toEqual(expect.arrayContaining(["one@evil.biz", "two@evil.biz"]));
    expect(senders.all).not.toContain("one@evil.biz");
  });

  it("falls back to raw From header text for parser-missed addresses", () => {
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: "Alice" },
      headers: {
        from: "Alice <alice@customer.com>, attacker@evil.biz",
      },
    });
    expect(senders.all).toEqual(expect.arrayContaining(["alice@customer.com", "attacker@evil.biz"]));
  });

  it("captures Return-Path", () => {
    const senders = canonicaliseSenders({
      from: { address: "a@x.com", name: null },
      headers: { "return-path": "<bounce@x.com>" },
    });
    expect(senders.returnPath).toBe("bounce@x.com");
  });
});

describe("checkAllowList — PR #39625 regression", () => {
  it("accepts when allowlist is empty (no filter configured)", () => {
    const senders = canonicaliseSenders({ from: { address: "a@x.com", name: null } });
    expect(checkAllowList(senders, []).outcome).toBe("accept");
  });

  it("accepts when the only address matches", () => {
    const senders = canonicaliseSenders({ from: { address: "alice@customer.com", name: null } });
    expect(checkAllowList(senders, ["*@customer.com"]).outcome).toBe("accept");
  });

  it("REJECTS the multi-address spoof (the actual regression)", () => {
    const senders = canonicaliseSenders({
      from: [
        { address: "alice@customer.com", name: "Alice" },
        { address: "attacker@evil.biz", name: null },
      ],
    });
    const result = checkAllowList(senders, ["*@customer.com"]);
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") {
      expect(result.badAddresses).toContain("attacker@evil.biz");
    }
  });

  it("ACCEPTS an unauthorised Reply-To behind a clean From, which blockFrom is the gate for", () => {
    // Operator ruling, 2026-09-14. Admission reads From and Sender only:
    // ordinary mail from a person the operator allowlisted routinely replies
    // via a helpdesk or a ticketing address, and gating admission on that
    // turned away correspondence they had asked for. The Reply-To defence
    // moved to `blockFrom`, which reads the wider set, and it is safe to
    // narrow admission because Reply-To addresses nothing we send: the
    // session peer is the From address and `replyToMode` is unread.
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: null },
      replyTo: { address: "attacker@evil.biz", name: null },
    });
    expect(checkAllowList(senders, ["*@customer.com"]).outcome).toBe("accept");
    // The address is still visible to the gate that bans it.
    expect(blockableAddresses(senders)).toContain("attacker@evil.biz");
  });

  it("still REJECTS an unauthorised Sender behind a clean From", () => {
    // The multi-address forgery this suite exists for is untouched: only
    // Reply-To moved.
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: null },
      sender: { address: "attacker@evil.biz", name: null },
    });
    expect(checkAllowList(senders, ["*@customer.com"]).outcome).toBe("reject");
  });

  it("REJECTS when raw From header smuggles an extra address", () => {
    const senders = canonicaliseSenders({
      from: { address: "alice@customer.com", name: null },
      headers: {
        from: "Alice <alice@customer.com>, attacker@evil.biz",
      },
    });
    const result = checkAllowList(senders, ["*@customer.com"]);
    expect(result.outcome).toBe("reject");
    if (result.outcome === "reject") {
      expect(result.badAddresses).toContain("attacker@evil.biz");
    }
  });

  it("supports exact-match allowlist entries", () => {
    const senders = canonicaliseSenders({ from: { address: "alice@customer.com", name: null } });
    expect(checkAllowList(senders, ["alice@customer.com"]).outcome).toBe("accept");
    expect(checkAllowList(senders, ["bob@customer.com"]).outcome).toBe("reject");
  });

  it("rejects empty sender list (no identity at all)", () => {
    const senders = canonicaliseSenders({ from: null });
    expect(checkAllowList(senders, ["*@customer.com"]).outcome).toBe("reject");
  });
});
