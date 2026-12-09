import { simpleParser } from "mailparser";
import { describe, expect, it, vi } from "vitest";
import { EmailOAuthTokenError, createConnectionAccessTokenProvider } from "../src/auth/access-token.js";
import {
  GMAIL_API_MESSAGES_URL,
  GMAIL_API_SEND_URL,
  GMAIL_API_UPLOAD_URL,
  GmailApiSendError,
  createGmailApiTransport,
  isGmailApiOutboundAccount,
} from "../src/outbound/gmail-api-adapter.js";
import { sendEmail } from "../src/outbound/send.js";
import type { OutboundTransportSendInput } from "../src/outbound/smtp-adapter.js";
import { InMemoryThreadStore } from "../src/thread-store.js";
import type { EmailAccessTokenProvider, ResolvedEmailAccount } from "../src/types.js";

const GOOGLE_REF = {
  source: "connection" as const,
  provider: "player-one" as const,
  adapter: "google-workspace" as const,
  id: "itm_google_1",
};

function googleAccount(overrides: Partial<ResolvedEmailAccount> = {}): ResolvedEmailAccount {
  return {
    accountId: "gmail",
    address: "sender@example.com",
    displayName: "Sender",
    auth: {
      mode: "oauth2",
      provider: "google-workspace",
      connectionRef: GOOGLE_REF,
    },
    outbound: {
      replyToMode: "thread",
      from: "Sender <sender@example.com>",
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

function sampleInput(overrides: Partial<OutboundTransportSendInput> = {}): OutboundTransportSendInput {
  return {
    from: "Sender <sender@example.com>",
    to: [{ address: "alice@example.com", name: "Alice" }],
    cc: [{ address: "bob@example.com" }],
    bcc: [{ address: "secret-bcc@example.com" }],
    subject: "Quarterly report",
    text: "Plain body with **markdown**.",
    html: '<p>HTML body</p><img src="cid:picture-1@player-one">',
    headers: {
      "Message-ID": "<msg-42@example.com>",
      "In-Reply-To": "<msg-41@example.com>",
      References: "<msg-40@example.com> <msg-41@example.com>",
      "X-Custom-Header": "arc-test",
    },
    attachments: [
      {
        filename: "report.txt",
        contentType: "text/plain",
        content: Buffer.from("quarterly-data-bytes"),
      },
      {
        filename: "chart.png",
        contentType: "image/png",
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        cid: "picture-1@player-one",
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("isGmailApiOutboundAccount", () => {
  it("selects Gmail API only for google-workspace oauth2 accounts", () => {
    expect(isGmailApiOutboundAccount(googleAccount())).toBe(true);
    expect(
      isGmailApiOutboundAccount(
        googleAccount({
          auth: {
            mode: "oauth2",
            provider: "microsoft-365",
            connectionRef: { source: "connection", provider: "player-one", adapter: "microsoft-365", id: "itm_m365" },
          },
        }),
      ),
    ).toBe(false);
    expect(isGmailApiOutboundAccount(googleAccount({ auth: { mode: "password" } }))).toBe(false);
    expect(isGmailApiOutboundAccount(googleAccount({ auth: undefined }))).toBe(false);
  });
});

describe("createGmailApiTransport — RFC 822 round-trip and endpoints", () => {
  it("round-trips threading headers, text+HTML, Bcc, attachment and inline cid picture through MailComposer", async () => {
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({ url: String(url), init: init ?? {} });
      return jsonResponse({ id: "gmail-msg-1", threadId: "gmail-thr-1" });
    });
    const accessToken: EmailAccessTokenProvider = vi.fn(async () => ({
      accessToken: "short-lived-token-1", // secret-scan-ok: test fixture
      expiresAt: Date.now() + 3_600_000,
    }));

    const transport = createGmailApiTransport(googleAccount(), {
      accessToken,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const input = sampleInput({ threadId: "gmail-thr-0" });
    const result = await transport.send(input);

    expect(accessToken).toHaveBeenCalledWith({ renew: false, purpose: "send" });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(GMAIL_API_SEND_URL);
    expect(captured[0]!.init.method).toBe("POST");
    const headers = captured[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer short-lived-token-1");
    expect(headers["Content-Type"]).toContain("application/json");

    const reqJson = JSON.parse(String(captured[0]!.init.body)) as { raw: string; threadId?: string };
    expect(reqJson.threadId).toBe("gmail-thr-0");
    // Base64url encoding must not contain +, / or = padding.
    expect(reqJson.raw).not.toMatch(/[+/=]/);

    // Parse the sent RFC 822 bytes back with mailparser.
    const rawBuffer = Buffer.from(reqJson.raw, "base64url");
    const parsed = await simpleParser(rawBuffer, { keepCidLinks: true });
    expect(parsed.messageId).toBe("<msg-42@example.com>");
    expect(parsed.inReplyTo).toBe("<msg-41@example.com>");
    expect(parsed.references).toEqual(["<msg-40@example.com>", "<msg-41@example.com>"]);
    expect(parsed.headers.get("x-custom-header")).toBe("arc-test");
    expect(parsed.subject).toBe("Quarterly report");
    expect(parsed.from?.text).toContain("sender@example.com");
    const addressText = (field: typeof parsed.to) =>
      Array.isArray(field) ? field.map((v) => v.text).join(",") : (field?.text ?? "");
    expect(addressText(parsed.to)).toContain("alice@example.com");
    expect(addressText(parsed.cc)).toContain("bob@example.com");
    expect(addressText(parsed.bcc)).toContain("secret-bcc@example.com");
    expect(parsed.text).toContain("Plain body with **markdown**.");
    expect(parsed.html).toContain("<p>HTML body</p>");
    expect(parsed.html).toContain("cid:picture-1@player-one");

    expect(parsed.attachments).toHaveLength(2);
    const regular = parsed.attachments.find((a) => a.filename === "report.txt");
    const inline = parsed.attachments.find((a) => a.filename === "chart.png");
    expect(regular?.content.toString("utf8")).toBe("quarterly-data-bytes");
    expect(inline?.cid).toBe("picture-1@player-one");
    expect(inline?.contentDisposition).toBe("inline");
    expect(inline?.content).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // Return value matches RFC Message-ID and lists every recipient as accepted.
    expect(result).toEqual({
      messageId: "<msg-42@example.com>",
      accepted: ["alice@example.com", "bob@example.com", "secret-bcc@example.com"],
      rejected: [],
      response: "250 Gmail API id=gmail-msg-1",
      threadId: "gmail-thr-1",
    });
  });

  it("uses uploadType=media when raw RFC 822 exceeds the JSON threshold and no threadId is set", async () => {
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({ url: String(url), init: init ?? {} });
      return jsonResponse({ id: "gmail-big-1", threadId: "gmail-thr-big" });
    });
    const transport = createGmailApiTransport(googleAccount(), {
      accessToken: async () => ({ accessToken: "tok", expiresAt: Date.now() + 60_000 }), // secret-scan-ok: fixture
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      jsonMaxBytes: 128,
    });

    await transport.send(sampleInput({ threadId: undefined }));
    expect(captured[0]!.url).toBe(`${GMAIL_API_UPLOAD_URL}?uploadType=media`);
    expect((captured[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe("message/rfc822");

    const parsed = await simpleParser(Buffer.from(captured[0]!.init.body as Uint8Array));
    expect(parsed.messageId).toBe("<msg-42@example.com>");
    expect(parsed.attachments).toHaveLength(2);
  });

  it("uses uploadType=multipart with threadId metadata and RFC 822 body when over threshold with a threadId", async () => {
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({ url: String(url), init: init ?? {} });
      return jsonResponse({ id: "gmail-big-2", threadId: "gmail-thr-existing" });
    });
    const transport = createGmailApiTransport(googleAccount(), {
      accessToken: async () => ({ accessToken: "tok", expiresAt: Date.now() + 60_000 }), // secret-scan-ok: fixture
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      jsonMaxBytes: 128,
    });

    await transport.send(sampleInput({ threadId: "gmail-thr-existing" }));
    expect(captured[0]!.url).toBe(`${GMAIL_API_UPLOAD_URL}?uploadType=multipart`);
    const contentType = (captured[0]!.init.headers as Record<string, string>)["Content-Type"] ?? "";
    const boundaryMatch = contentType.match(/^multipart\/related; boundary=(.+)$/);
    expect(boundaryMatch).not.toBeNull();
    const boundary = boundaryMatch![1]!;
    const rawBody = Buffer.from(captured[0]!.init.body as Uint8Array).toString("latin1");
    const parts = rawBody.split(`--${boundary}`).slice(1, -1);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain("Content-Type: application/json; charset=UTF-8");
    expect(JSON.parse(parts[0]!.split("\r\n\r\n")[1]!.trim())).toEqual({ threadId: "gmail-thr-existing" });

    const rfc822Part = parts[1]!.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, "");
    const parsed = await simpleParser(Buffer.from(rfc822Part, "latin1"));
    expect(parsed.messageId).toBe("<msg-42@example.com>");
    expect(parsed.subject).toBe("Quarterly report");
  });

  it("threads consecutive sends through sendEmail by storing and forwarding Gmail threadId", async () => {
    const seenPayloads: Array<{ raw: string; threadId?: string }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      seenPayloads.push(JSON.parse(String(init?.body)) as { raw: string; threadId?: string });
      return jsonResponse({ id: `msg-${seenPayloads.length}`, threadId: "gmail-thread-99" });
    });
    const account = googleAccount();
    const transport = createGmailApiTransport(account, {
      accessToken: async () => ({ accessToken: "tok", expiresAt: Date.now() + 60_000 }), // secret-scan-ok: fixture
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const threadStore = new InMemoryThreadStore();

    const first = await sendEmail(
      { account, transport, threadStore },
      { sessionKey: "s-gmail", to: [{ address: "alice@example.com" }], subject: "Hi", body: "First" },
    );
    expect(seenPayloads[0]!.threadId).toBeUndefined();
    expect((await threadStore.get("s-gmail"))?.gmailThreadId).toBe("gmail-thread-99");

    const second = await sendEmail(
      { account, transport, threadStore },
      { sessionKey: "s-gmail", to: [{ address: "alice@example.com" }], subject: "Re: Hi", body: "Second" },
    );
    expect(seenPayloads[1]!.threadId).toBe("gmail-thread-99");
    const parsedSecond = await simpleParser(Buffer.from(seenPayloads[1]!.raw, "base64url"));
    expect(parsedSecond.inReplyTo).toBe(first.messageId);
    expect(parsedSecond.messageId).toBe(second.messageId);
  });
});

describe("createGmailApiTransport — token renewal, probe, errors and secret safety", () => {
  it("retries once with renew=true on HTTP 401 and succeeds with the fresh token", async () => {
    const tokens = ["stale-tok", "fresh-tok"]; // secret-scan-ok: test fixture
    const accessToken = vi.fn(async ({ renew }: { renew: boolean }) => ({
      accessToken: renew ? tokens[1]! : tokens[0]!,
      expiresAt: Date.now() + 3_600_000,
    }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: { code: 401, message: "Invalid Credentials" } }, 401))
      .mockResolvedValueOnce(jsonResponse({ id: "gmail-ok", threadId: "thr-ok" }, 200));

    const transport = createGmailApiTransport(googleAccount(), {
      accessToken,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const result = await transport.send(sampleInput());
    expect(result.threadId).toBe("thr-ok");
    expect(accessToken).toHaveBeenNthCalledWith(1, { renew: false, purpose: "send" });
    expect(accessToken).toHaveBeenNthCalledWith(2, { renew: true, purpose: "send" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses before any network request when the connection lacks a send-capable scope", async () => {
    const fetchMock = vi.fn();
    const account = googleAccount();
    const accessToken = createConnectionAccessTokenProvider(account, () => ({
      mailboxAccessToken: async () => {
        throw Object.assign(
          new Error(
            "Google Workspace connection lacks permission to send; needs to be reconnected with sending allowed",
          ),
          { code: "missing_capability" },
        );
      },
    }));

    const transport = createGmailApiTransport(account, {
      accessToken,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    await expect(transport.send(sampleInput())).rejects.toMatchObject({
      name: "GmailApiSendError",
      code: "GMAIL_SCOPE_MISSING",
      message:
        "Gmail refused the send: the connection lacks permission to send; reconnect Google with sending allowed.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("probes healthy for a gmail.send-only connection without calling users/me/profile", async () => {
    const fetchMock = vi.fn();
    const mailboxAccessToken = vi.fn(async ({ purpose }: { purpose?: string }) => {
      if (purpose !== "send") {
        throw new Error("Google Workspace connection needs to be reconnected with the inbox option on");
      }
      return { accessToken: "send-only-tok", expiresAt: Date.now() + 3_600_000 }; // secret-scan-ok: fixture
    });
    const account = googleAccount();
    const accessToken = createConnectionAccessTokenProvider(account, () => ({ mailboxAccessToken }));
    const transport = createGmailApiTransport(account, {
      accessToken,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await expect(transport.probe()).resolves.toBeUndefined();
    expect(mailboxAccessToken).toHaveBeenCalledWith({ connectionRef: GOOGLE_REF, purpose: "send" });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(transport.close()).resolves.toBeUndefined();
  });

  it("maps HTTP, token and network failures to plain typed sentences and never leaks tokens, response bodies or logs", async () => {
    const tokenCanary = "CANARY_BEARER_TOKEN_DO_NOT_LEAK_991"; // secret-scan-ok: test canary
    const bodyCanary = "GOOGLE_INTERNAL_BODY_DO_NOT_LEAK_772";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const cases: Array<{
        name: string;
        fetchImpl: () => Promise<Response>;
        expectedCode: string;
        expectedMessage: RegExp;
      }> = [
        {
          name: "401 after retry",
          fetchImpl: async () => jsonResponse({ error: { message: `${bodyCanary} ${tokenCanary}` } }, 401),
          expectedCode: "GMAIL_AUTH_FAILED",
          expectedMessage: /needs to be reconnected/i,
        },
        {
          name: "403 insufficientPermissions",
          fetchImpl: async () =>
            jsonResponse({ error: { message: bodyCanary, errors: [{ reason: "insufficientPermissions" }] } }, 403),
          expectedCode: "GMAIL_SCOPE_MISSING",
          expectedMessage: /lacks permission to send; reconnect Google with sending allowed/i,
        },
        {
          name: "403 accessNotConfigured",
          fetchImpl: async () =>
            jsonResponse({ error: { message: bodyCanary, errors: [{ reason: "accessNotConfigured" }] } }, 403),
          expectedCode: "GMAIL_API_DISABLED",
          expectedMessage: /Gmail API is not enabled/i,
        },
        {
          name: "403 rateLimitExceeded",
          fetchImpl: async () =>
            jsonResponse({ error: { message: bodyCanary, errors: [{ reason: "rateLimitExceeded" }] } }, 403),
          expectedCode: "GMAIL_RATE_LIMITED",
          expectedMessage: /rate limit or sending quota/i,
        },
        {
          name: "429 rate limited",
          fetchImpl: async () => jsonResponse({ error: { message: bodyCanary } }, 429),
          expectedCode: "GMAIL_RATE_LIMITED",
          expectedMessage: /HTTP 429/,
        },
        {
          name: "400 invalid message",
          fetchImpl: async () => jsonResponse({ error: { message: bodyCanary } }, 400),
          expectedCode: "GMAIL_BAD_REQUEST",
          expectedMessage: /HTTP 400/,
        },
        {
          name: "503 server error",
          fetchImpl: async () => new Response(bodyCanary, { status: 503 }),
          expectedCode: "GMAIL_SERVER_ERROR",
          expectedMessage: /temporary server error \(HTTP 503\)/i,
        },
        {
          name: "network ENETUNREACH",
          fetchImpl: async () => {
            throw Object.assign(new TypeError(`fetch failed ${tokenCanary} ${bodyCanary}`), {
              cause: Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }),
            });
          },
          expectedCode: "GMAIL_NETWORK_ERROR",
          expectedMessage: /^Gmail's API could not be reached \(network error ENETUNREACH\)\.$/,
        },
      ];

      for (const c of cases) {
        const transport = createGmailApiTransport(googleAccount(), {
          accessToken: async () => ({ accessToken: tokenCanary, expiresAt: Date.now() + 60_000 }),
          fetch: vi.fn(c.fetchImpl) as unknown as typeof globalThis.fetch,
        });
        let caught: unknown;
        try {
          await transport.send(sampleInput());
        } catch (err) {
          caught = err;
        }
        expect(caught, c.name).toBeInstanceOf(GmailApiSendError);
        const sendErr = caught as GmailApiSendError;
        expect(sendErr.code, c.name).toBe(c.expectedCode);
        expect(sendErr.message, c.name).toMatch(c.expectedMessage);
        const serialised = `${sendErr.message} ${String((sendErr as { cause?: unknown }).cause ?? "")}`;
        expect(serialised, c.name).not.toContain(tokenCanary);
        expect(serialised, c.name).not.toContain(bodyCanary);
        expect(serialised.toLowerCase(), c.name).not.toContain("ports blocked");
      }

      // Also verify revoked connection from EmailOAuthTokenError maps cleanly without leaking.
      const revokedTransport = createGmailApiTransport(googleAccount(), {
        accessToken: async () => {
          throw new EmailOAuthTokenError("OAUTH_RECONNECT_REQUIRED", "sender@example.com");
        },
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      });
      await expect(revokedTransport.send(sampleInput())).rejects.toMatchObject({
        code: "GMAIL_AUTH_FAILED",
        message: "Gmail refused the send: the Google connection needs to be reconnected.",
      });

      const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errSpy.mock.calls].flat().join(" ");
      expect(allLogs).not.toContain(tokenCanary);
      expect(allLogs).not.toContain(bodyCanary);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("stops after exactly one forced 401 refresh and leaks neither token when retry also returns 401", async () => {
    const tokenA = "ya29.attack-token-A"; // secret-scan-ok: fixture
    const tokenB = "ya29.attack-token-B"; // secret-scan-ok: fixture
    const provider = vi.fn(async ({ renew }: { renew: boolean }) => ({
      accessToken: renew ? tokenB : tokenA, // secret-scan-ok: fixture
      expiresAt: Date.now() + 60_000,
    }));
    const fetchMock = vi.fn(async () => jsonResponse({ error: { message: `bad token ${tokenA} ${tokenB}` } }, 401));
    const transport = createGmailApiTransport(googleAccount(), {
      accessToken: provider,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const err = await transport.send(sampleInput()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GmailApiSendError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(provider.mock.calls.map((c) => c[0])).toEqual([
      { renew: false, purpose: "send" },
      { renew: true, purpose: "send" },
    ]);
    const text = `${(err as Error).message} ${JSON.stringify(err)} ${String((err as Error).stack)}`;
    expect(text).not.toContain(tokenA);
    expect(text).not.toContain(tokenB);
  });

  it("retries once without threadId when Gmail returns 404 or a 400 naming threadId and replaces the stored dead id", async () => {
    for (const staleResponse of [
      { status: 404, body: { error: { code: 404, status: "NOT_FOUND" } } },
      { status: 400, body: { error: { code: 400, message: "Invalid threadId value" } } },
    ]) {
      const seenBodies: Array<{ threadId?: string }> = [];
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { threadId?: string };
        seenBodies.push(body);
        if (body.threadId === "gone-thread") {
          return jsonResponse(staleResponse.body, staleResponse.status);
        }
        return jsonResponse({ id: "new-id", threadId: "fresh-thread" }, 200);
      });
      const acct = googleAccount();
      const transport = createGmailApiTransport(acct, {
        accessToken: async () => ({ accessToken: "tok", expiresAt: Date.now() + 60_000 }), // secret-scan-ok: fixture
        fetch: fetchMock as unknown as typeof globalThis.fetch,
      });
      const threadStore = new InMemoryThreadStore();
      await threadStore.set("s-peer", {
        root: "r@example.com",
        lastMessageId: "r@example.com",
        references: ["r@example.com"],
        gmailThreadId: "gone-thread",
        updatedAt: Date.now(),
      });
      const outcome = await sendEmail(
        { account: acct, transport, threadStore },
        { sessionKey: "s-peer", to: [{ address: "a@example.com" }], subject: "Hello again", body: "Body" },
      );
      expect(outcome.smtp.threadId).toBe("fresh-thread");
      expect(seenBodies.map((b) => b.threadId)).toEqual(["gone-thread", undefined]);
      expect((await threadStore.get("s-peer"))?.gmailThreadId).toBe("fresh-thread");
    }
  });

  it("reads back Gmail's delivered Message-ID via messages.get when scopes can read, and threads replies against it", async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    let sendCount = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const urlStr = String(url);
      calls.push({ method, url: urlStr, body: typeof init?.body === "string" ? init.body : undefined });
      if (method === "POST") {
        sendCount += 1;
        return jsonResponse({ id: `gmail-id-${sendCount}`, threadId: "gmail-thr-live" });
      }
      if (urlStr === `${GMAIL_API_MESSAGES_URL}/gmail-id-1?format=metadata&metadataHeaders=Message-ID`) {
        return jsonResponse({
          id: "gmail-id-1",
          payload: { headers: [{ name: "Message-ID", value: "<gmail-real-1@mail.example.com>" }] },
        });
      }
      return jsonResponse({
        id: "gmail-id-2",
        payload: { headers: [{ name: "Message-Id", value: "<gmail-real-2@mail.example.com>" }] },
      });
    });

    const acct = googleAccount();
    const transport = createGmailApiTransport(acct, {
      accessToken: async () => ({
        accessToken: "tok-read", // secret-scan-ok: fixture
        expiresAt: Date.now() + 60_000,
        scopes: ["https://mail.google.com/"],
      }),
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const threadStore = new InMemoryThreadStore();

    const first = await sendEmail(
      { account: acct, transport, threadStore },
      { sessionKey: "s-msg-id", to: [{ address: "alice@example.com" }], subject: "Hello", body: "One" },
    );
    expect(first.messageId).toBe("<gmail-real-1@mail.example.com>");
    expect((await threadStore.get("s-msg-id"))?.lastMessageId).toBe("gmail-real-1@mail.example.com");

    const second = await sendEmail(
      { account: acct, transport, threadStore },
      { sessionKey: "s-msg-id", to: [{ address: "alice@example.com" }], subject: "Re: Hello", body: "Two" },
    );
    expect(second.messageId).toBe("<gmail-real-2@mail.example.com>");
    const secondPost = calls.filter((c) => c.method === "POST")[1]!;
    const secondRaw = Buffer.from((JSON.parse(secondPost.body!) as { raw: string }).raw, "base64url");
    const parsedSecond = await simpleParser(secondRaw);
    expect(parsedSecond.inReplyTo).toBe("<gmail-real-1@mail.example.com>");
    expect(parsedSecond.references).toEqual(["<gmail-real-1@mail.example.com>"]);
  });

  it("skips messages.get for gmail.send-only tokens and falls back cleanly if metadata lookup fails", async () => {
    const sendOnlyFetch = vi.fn(async () => jsonResponse({ id: "gmail-id-sendonly", threadId: "thr-so" }));
    const sendOnlyTransport = createGmailApiTransport(googleAccount(), {
      accessToken: async () => ({
        accessToken: "tok-so", // secret-scan-ok: fixture
        expiresAt: Date.now() + 60_000,
        scopes: ["https://www.googleapis.com/auth/gmail.send"],
      }),
      fetch: sendOnlyFetch as unknown as typeof globalThis.fetch,
    });
    const sendOnlyRes = await sendOnlyTransport.send(sampleInput());
    expect(sendOnlyRes.messageId).toBe("<msg-42@example.com>");
    expect(sendOnlyFetch).toHaveBeenCalledTimes(1);

    // Even with a read scope, a failed metadata lookup must never fail an already-delivered send.
    const failingMetaFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: "gmail-id-meta-err", threadId: "thr-me" }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 500 } }, 500));
    const metaFallbackTransport = createGmailApiTransport(googleAccount(), {
      accessToken: async () => ({
        accessToken: "tok-mod", // secret-scan-ok: fixture
        expiresAt: Date.now() + 60_000,
        scopes: ["https://www.googleapis.com/auth/gmail.modify"],
      }),
      fetch: failingMetaFetch as unknown as typeof globalThis.fetch,
    });
    const metaFallbackRes = await metaFallbackTransport.send(sampleInput());
    expect(metaFallbackRes.messageId).toBe("<msg-42@example.com>");
    expect(failingMetaFetch).toHaveBeenCalledTimes(2);
  });
});
