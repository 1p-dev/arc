import { describe, expect, it, vi } from "vitest";
import { sendEmail } from "../src/outbound/send.js";
import { InMemoryThreadStore } from "../src/thread-store.js";
import type { SmtpSendInput, SmtpSendResult, SmtpTransport } from "../src/outbound/smtp-adapter.js";
import type { ResolvedEmailAccount } from "../src/types.js";

function makeAccount(): ResolvedEmailAccount {
  return {
    accountId: "support",
    address: "support@example.com",
    displayName: "Example Support",
    inbound: {
      mode: "imap",
      imap: {
        host: "imap.example.com",
        port: 993,
        secure: true,
        user: "support@example.com",
        pass: { type: "env", name: "UNUSED" },
        pollIntervalMs: 20000,
        useIdle: true,
        idleRefreshMs: 120000,
        folder: "INBOX",
        processExisting: false,
      },
    },
    outbound: {
      smtp: {
        host: "smtp.example.com",
        port: 465,
        secure: true,
        user: "support@example.com",
        pass: { type: "env", name: "UNUSED" },
      },
      replyToMode: "thread",
      from: "Example Support <support@example.com>",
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
    resolvedSecrets: { inboundPass: "pw", outboundPass: "pw" },
  };
}

function makeMockTransport(): SmtpTransport & {
  sent: SmtpSendInput[];
} {
  const sent: SmtpSendInput[] = [];
  return {
    sent,
    async send(input): Promise<SmtpSendResult> {
      sent.push(input);
      return {
        messageId: input.headers["Message-ID"] ?? "",
        accepted: input.to.map((t) => t.address),
        rejected: [],
        response: "250 OK",
      };
    },
    async probe() {},
    async close() {},
  };
}

describe("sendEmail", () => {
  it("sets Message-ID, From, and multipart on a fresh thread", async () => {
    const account = makeAccount();
    const transport = makeMockTransport();
    const threadStore = new InMemoryThreadStore();

    const outcome = await sendEmail(
      { account, transport, threadStore },
      {
        sessionKey: "agent:main:email:dm:vip@customer.com",
        to: [{ address: "vip@customer.com" }],
        subject: "Hello",
        body: "Hi **there**.",
      },
    );

    expect(transport.sent.length).toBe(1);
    const sent = transport.sent[0]!;
    expect(sent.from).toBe("Example Support <support@example.com>");
    expect(sent.headers["Message-ID"]).toMatch(/^<.+@example\.com>$/);
    expect(sent.headers["In-Reply-To"]).toBeUndefined();
    expect(sent.headers.References).toBeUndefined();
    expect(sent.text).toBe("Hi **there**.");
    expect(sent.html).toContain("<strong>there</strong>");
    expect(outcome.messageId).toBe(sent.headers["Message-ID"]);
    expect(outcome.smtp.accepted).toEqual(["vip@customer.com"]);
  });

  it("threads a reply: second send has In-Reply-To + References pointing at the first", async () => {
    const account = makeAccount();
    const transport = makeMockTransport();
    const threadStore = new InMemoryThreadStore();

    const first = await sendEmail(
      { account, transport, threadStore },
      {
        sessionKey: "s1",
        to: [{ address: "vip@customer.com" }],
        subject: "Hello",
        body: "one",
      },
    );
    const firstId = first.messageId;

    const second = await sendEmail(
      { account, transport, threadStore },
      {
        sessionKey: "s1",
        to: [{ address: "vip@customer.com" }],
        subject: "Re: Hello",
        body: "two",
      },
    );

    const h = transport.sent[1]!.headers;
    expect(h["In-Reply-To"]).toBe(firstId);
    expect(h.References).toBe(firstId);
    expect(second.messageId).not.toBe(firstId);

    const rec = await threadStore.get("s1");
    expect(rec!.references).toHaveLength(2);
    expect(rec!.root).toBe(firstId.replace(/[<>]/g, ""));
  });

  it("third send builds a full References chain", async () => {
    const account = makeAccount();
    const transport = makeMockTransport();
    const threadStore = new InMemoryThreadStore();
    for (let i = 0; i < 3; i++) {
      await sendEmail(
        { account, transport, threadStore },
        {
          sessionKey: "s-chain",
          to: [{ address: "vip@customer.com" }],
          subject: "chain",
          body: `body ${i}`,
        },
      );
    }
    const third = transport.sent[2]!;
    // References must include the first two Message-IDs in order.
    const prevIds = [transport.sent[0]!.headers["Message-ID"], transport.sent[1]!.headers["Message-ID"]];
    expect(third.headers.References).toBe(prevIds.join(" "));
    expect(third.headers["In-Reply-To"]).toBe(prevIds[1]);
  });

  it("throws with no recipients", async () => {
    const account = makeAccount();
    const transport = makeMockTransport();
    const threadStore = new InMemoryThreadStore();
    await expect(
      sendEmail(
        { account, transport, threadStore },
        { sessionKey: "s", to: [], subject: "x", body: "y" },
      ),
    ).rejects.toThrow(/recipient/);
  });

  it("passes through cc, bcc, extra headers, and attachments", async () => {
    const account = makeAccount();
    const transport = makeMockTransport();
    const threadStore = new InMemoryThreadStore();

    await sendEmail(
      { account, transport, threadStore },
      {
        sessionKey: "s",
        to: [{ address: "a@x.com" }],
        cc: [{ address: "c@x.com" }],
        bcc: [{ address: "b@x.com" }],
        subject: "x",
        body: "hi",
        extraHeaders: { "X-Custom": "yes" },
        attachments: [
          { filename: "note.txt", contentType: "text/plain", content: "hello" },
        ],
      },
    );

    const sent = transport.sent[0]!;
    expect(sent.cc).toEqual([{ address: "c@x.com" }]);
    expect(sent.bcc).toEqual([{ address: "b@x.com" }]);
    expect(sent.headers["X-Custom"]).toBe("yes");
    expect(sent.attachments?.[0]?.filename).toBe("note.txt");
  });
});
