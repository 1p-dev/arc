import { describe, expect, it } from "vitest";
import { buildSessionKey, derivePeer } from "../src/route/session-key.js";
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
      requireDmarc: "none",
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

  it("reply with References → thread by root", () => {
    const p = derivePeer(
      msg({
        messageId: "reply@h",
        threadRoot: "root@h",
        references: ["root@h"],
        inReplyTo: "root@h",
      }),
      account(),
    );
    expect(p.kind).toBe("thread");
    if (p.kind === "thread") {
      expect(p.id).toBe("root@h");
      expect(p.root).toBe("root@h");
    }
  });

  it("List-Id present → list peer (beats DM)", () => {
    const p = derivePeer(msg({ headers: { "list-id": "support.example.com <sup.list.example.com>" } }), account());
    expect(p.kind).toBe("list");
    if (p.kind === "list") expect(p.id).toBe("sup.list.example.com");
  });

  it("List-Id present → list peer (beats thread)", () => {
    const p = derivePeer(
      msg({
        messageId: "reply@h",
        threadRoot: "root@h",
        references: ["root@h"],
        inReplyTo: "root@h",
        headers: { "list-id": "<list.example.com>" },
      }),
      account(),
    );
    expect(p.kind).toBe("list");
  });
});

describe("buildSessionKey", () => {
  it("formats DM key", () => {
    expect(
      buildSessionKey({ kind: "dm", id: "alice@customer.com", address: "alice@customer.com" }, { agentId: "main" }),
    ).toBe("agent:main:email:dm:alice@customer.com");
  });

  it("formats thread key", () => {
    expect(
      buildSessionKey({ kind: "thread", id: "root@h", root: "root@h" }, { agentId: "support" }),
    ).toBe("agent:support:email:thread:root@h");
  });

  it("formats list key", () => {
    expect(buildSessionKey({ kind: "list", id: "list.example.com" }, { agentId: "main" })).toBe(
      "agent:main:email:list:list.example.com",
    );
  });
});
