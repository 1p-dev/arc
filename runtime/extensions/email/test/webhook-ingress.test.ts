import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InboundOutcome } from "../src/inbound/pipeline.js";
import {
  createEmailWebhookHandler,
  defaultEmailWebhookPath,
  extractRawMessage,
} from "../src/inbound/webhook-ingress.js";

const RAW = ["From: Alice <alice@customer.com>", "Subject: hello", "", "body text", ""].join("\r\n");

function request(options: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): IncomingMessage {
  const stream = Readable.from([Buffer.from(options.body ?? "")]) as unknown as IncomingMessage;
  stream.method = options.method ?? "POST";
  stream.url = options.url ?? "/email/inbound";
  stream.headers = options.headers ?? {};
  return stream;
}

function response(): ServerResponse & { body: string; headersSent: boolean } {
  const res = new EventEmitter() as unknown as ServerResponse & { body: string; headersSent: boolean };
  res.statusCode = 200;
  res.body = "";
  res.headersSent = false;
  res.setHeader = vi.fn() as unknown as typeof res.setHeader;
  res.end = ((chunk?: unknown) => {
    res.body = typeof chunk === "string" ? chunk : "";
    return res;
  }) as unknown as typeof res.end;
  return res;
}

const accepted: InboundOutcome = {
  outcome: "accept",
  message: { messageId: "<m@h>" } as InboundOutcome["message"],
  peer: { kind: "direct", id: "alice@customer.com" } as never,
};

describe("defaultEmailWebhookPath", () => {
  it("gives the default account the bare path and every other account its own", () => {
    expect(defaultEmailWebhookPath("default")).toBe("/email/inbound");
    expect(defaultEmailWebhookPath("support")).toBe("/email/inbound/support");
    expect(defaultEmailWebhookPath("a b")).toBe("/email/inbound/a%20b");
  });
});

describe("extractRawMessage", () => {
  it("passes a raw body straight through for rfc822, text and an absent content type", () => {
    for (const contentType of ["message/rfc822", "text/plain; charset=utf-8", undefined]) {
      expect(extractRawMessage(Buffer.from(RAW), contentType).toString()).toBe(RAW);
    }
  });

  it("unwraps a JSON envelope carrying raw or rawBase64", () => {
    expect(extractRawMessage(Buffer.from(JSON.stringify({ raw: RAW })), "application/json").toString()).toBe(RAW);
    expect(
      extractRawMessage(
        Buffer.from(JSON.stringify({ rawBase64: Buffer.from(RAW).toString("base64") })),
        "application/json",
      ).toString(),
    ).toBe(RAW);
  });

  it("refuses a JSON body that carries neither", () => {
    expect(() => extractRawMessage(Buffer.from(JSON.stringify({ text: "hi" })), "application/json")).toThrow(
      /raw \(RFC 5322 text\) or rawBase64/,
    );
    expect(() => extractRawMessage(Buffer.from("not json"), "application/json")).toThrow(/not valid JSON/);
  });
});

describe("email webhook handler", () => {
  let ingest: ReturnType<typeof vi.fn<(accountId: string, raw: Buffer) => Promise<InboundOutcome>>>;

  beforeEach(() => {
    ingest = vi.fn<(accountId: string, raw: Buffer) => Promise<InboundOutcome>>(async () => accepted);
  });

  function handler(signingSecret?: { type: "env"; name: string }) {
    return createEmailWebhookHandler({ accountId: "support", signingSecret, ingest });
  }

  it("accepts nothing when the account has no signing secret", async () => {
    const res = response();
    await handler()(request({ body: RAW }), res);
    expect(res.statusCode).toBe(503);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("refuses a request with no token, and one with the wrong token", async () => {
    process.env.EMAIL_HOOK_SECRET = "s3cret-value"; // secret-scan-ok -- test fixture
    const route = handler({ type: "env", name: "EMAIL_HOOK_SECRET" });
    const cases: Record<string, string>[] = [{}, { "x-player-one-email-token": "wrong" }];
    for (const headers of cases) {
      const res = response();
      await route(request({ body: RAW, headers }), res);
      expect(res.statusCode).toBe(401);
    }
    expect(ingest).not.toHaveBeenCalled();
  });

  it("ingests a raw message when the token matches, on the header and on the query", async () => {
    process.env.EMAIL_HOOK_SECRET = "s3cret-value"; // secret-scan-ok -- test fixture
    const route = handler({ type: "env", name: "EMAIL_HOOK_SECRET" });

    const headerRes = response();
    await route(request({ body: RAW, headers: { "x-player-one-email-token": "s3cret-value" } }), headerRes);
    expect(headerRes.statusCode).toBe(200);
    expect(JSON.parse(headerRes.body)).toMatchObject({ accountId: "support", outcome: "accept" });

    const queryRes = response();
    await route(request({ body: RAW, url: "/email/inbound/support?token=s3cret-value" }), queryRes);
    expect(queryRes.statusCode).toBe(200);

    expect(ingest).toHaveBeenCalledTimes(2);
    expect(ingest.mock.calls[0]?.[1]?.toString()).toBe(RAW);
  });

  it("takes the token under the header names a relay set up before the rename sends (ruling 45)", async () => {
    process.env.EMAIL_HOOK_SECRET = "s3cret-value"; // secret-scan-ok -- test fixture
    const route = handler({ type: "env", name: "EMAIL_HOOK_SECRET" });
    // Literal on purpose: what an already-configured relay keeps sending.
    for (const name of ["x-easy-email-token", "x-openclaw-email-token"]) {
      const res = response();
      await route(request({ body: RAW, headers: { [name]: "s3cret-value" } }), res);
      expect(res.statusCode, name).toBe(200);
    }
    // The old name is the same check, not a weaker one.
    const wrong = response();
    await route(request({ body: RAW, headers: { "x-easy-email-token": "wrong" } }), wrong);
    expect(wrong.statusCode).toBe(401);
    // Ours is read first: a wrong token under it is not rescued by a right one under the old name.
    const shadowed = response();
    await route(
      request({
        body: RAW,
        headers: { "x-player-one-email-token": "wrong", "x-easy-email-token": "s3cret-value" },
      }),
      shadowed,
    );
    expect(shadowed.statusCode).toBe(401);
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("reports a pipeline rejection with its stage rather than failing the request", async () => {
    process.env.EMAIL_HOOK_SECRET = "s3cret-value"; // secret-scan-ok -- test fixture
    ingest.mockResolvedValue({
      outcome: "reject",
      stage: "filter",
      reason: "sender in blockFrom: eve@spam.example",
      message: { messageId: "<m@h>" },
    } as unknown as InboundOutcome);
    const res = response();
    await handler({ type: "env", name: "EMAIL_HOOK_SECRET" })(
      request({ body: RAW, headers: { "x-player-one-email-token": "s3cret-value" } }),
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ outcome: "reject", stage: "filter" });
  });

  it("logs which rule refused a mail and the sender's domain, never the address", async () => {
    process.env.EMAIL_HOOK_SECRET = "s3cret-value"; // secret-scan-ok -- test fixture
    ingest.mockResolvedValue({
      outcome: "reject",
      stage: "security",
      reason: "sender not in allowFrom: eve@example.net, Mallory <mallory@example.net>",
      message: { messageId: "<m@h>" },
    } as unknown as InboundOutcome);
    const log = vi.fn<(message: string) => void>();
    const route = createEmailWebhookHandler({
      accountId: "support",
      signingSecret: { type: "env", name: "EMAIL_HOOK_SECRET" },
      ingest,
      log,
    });
    const res = response();
    await route(request({ body: RAW, headers: { "x-player-one-email-token": "s3cret-value" } }), res);
    // The caller that signed the request still gets the whole reason back.
    expect(JSON.parse(res.body).reason).toContain("eve@example.net");
    const logged = log.mock.calls.map((call) => call[0]).join("\n");
    expect(logged).toContain("outcome=reject stage=security");
    expect(logged).toContain("sender not in allowFrom: *@example.net, Mallory <*@example.net>");
    expect(logged).not.toMatch(/(?:eve|mallory)@/);

    ingest.mockRejectedValue(new Error("route refused for bob@example.net"));
    await route(request({ body: RAW, headers: { "x-player-one-email-token": "s3cret-value" } }), response());
    expect(log.mock.calls.at(-1)?.[0]).toContain("ingest failed account=support: route refused for *@example.net");
  });

  it("refuses anything but POST, and an empty body", async () => {
    process.env.EMAIL_HOOK_SECRET = "s3cret-value"; // secret-scan-ok -- test fixture
    const route = handler({ type: "env", name: "EMAIL_HOOK_SECRET" });

    const getRes = response();
    await route(request({ method: "GET", body: RAW }), getRes);
    expect(getRes.statusCode).toBe(405);

    const emptyRes = response();
    await route(request({ body: "", headers: { "x-player-one-email-token": "s3cret-value" } }), emptyRes);
    expect(emptyRes.statusCode).toBe(400);
    expect(ingest).not.toHaveBeenCalled();
  });
});
