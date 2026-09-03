import { describe, expect, it } from "vitest";
import { derivePeer } from "../src/route/session-key.js";
import type { NormalisedInboundEmail, ResolvedEmailAccount } from "../src/types.js";

function account(overrides: Partial<ResolvedEmailAccount> = {}): ResolvedEmailAccount {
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
    },
    bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
    resolvedSecrets: { inboundPass: "", outboundPass: "" },
    ...overrides,
  };
}

function msg(overrides: Partial<NormalisedInboundEmail>): NormalisedInboundEmail {
  return {
    messageId: "m@h",
    threadRoot: "m@h",
    inReplyTo: null,
    references: [],
    from: { address: "alice@customer.com", name: null },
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

describe("derivePeer", () => {
  it("fresh mail → DM by From address", () => {
    const p = derivePeer(msg({}), account());
    expect(p.kind).toBe("dm");
    if (p.kind === "dm") expect(p.id).toBe("alice@customer.com");
  });

  it("fresh mail with +subaddress → stripped by default", () => {
    const p = derivePeer(msg({ from: { address: "alice+work@customer.com", name: null } }), account());
    expect(p.kind).toBe("dm");
    if (p.kind === "dm") expect(p.id).toBe("alice@customer.com");
  });

  it("fresh mail with +subaddress → preserved when configured", () => {
    const acc = account();
    (acc as unknown as { preserveSubaddress: boolean }).preserveSubaddress = true;
    const p = derivePeer(msg({ from: { address: "alice+work@customer.com", name: null } }), acc);
    if (p.kind === "dm") expect(p.id).toBe("alice+work@customer.com");
  });

  it("keeps different senders separate inside the same thread and list", () => {
    const shared = {
      messageId: "reply@h",
      threadRoot: "root@h",
      references: ["root@h"],
      inReplyTo: "root@h",
      headers: { "list-id": "<list.example.com>" },
    };
    const alice = derivePeer(
      msg({ ...shared, from: { address: "alice@example.com", name: null } }),
      account(),
    );
    const bob = derivePeer(
      msg({ ...shared, from: { address: "bob@example.com", name: null } }),
      account(),
    );
    expect(alice).toEqual({ kind: "dm", id: "alice@example.com", address: "alice@example.com" });
    expect(bob).toEqual({ kind: "dm", id: "bob@example.com", address: "bob@example.com" });
  });

  it("keeps the same sender stable independently of authentication assurance", () => {
    const passing = derivePeer(msg({}), account());
    const failing = derivePeer(
      msg({ authResults: { spf: "fail", dkim: "fail", dmarc: "fail" } }),
      account(),
    );
    expect(passing.id).toBe("alice@customer.com");
    expect(failing).toEqual(passing);
  });

  it("gives each missing-From dispatch a fresh unidentified peer", () => {
    const missing = msg({
      from: { address: "", name: null },
    });
    const first = derivePeer(missing, account());
    const second = derivePeer(missing, account());
    expect(first.id).toMatch(/^unidentified-[0-9a-f-]+$/);
    expect(second.id).toMatch(/^unidentified-[0-9a-f-]+$/);
    expect(first.id).not.toBe(second.id);
    expect(first.address).toBe("");
  });
});
