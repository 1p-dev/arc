import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isTerminalOAuthRefreshExchangeError } from "./auth-profiles/oauth-refresh-failure.js";
import { isDeadRefreshCredential, OAuthRefreshRejectedError, requestOAuthRefresh } from "./oauth-refresh-exchange.js";

// Hostile-input tests for the one request every runtime-owned refresh makes
// (#14 security review). Real sockets, not stubs, where Node's own fetch
// behaviour is the thing under test.

type Hit = { method?: string; url?: string; authorization?: string; body: string };

function listen(handler: http.RequestListener): Promise<http.Server> {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const port = (server: http.Server) => (server.address() as AddressInfo).port;

describe("requestOAuthRefresh redirects", () => {
  const sinkHits: Hit[] = [];
  let sink: http.Server;
  let origin: http.Server;

  beforeAll(async () => {
    sink = await listen((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        sinkHits.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 3600 }));
      });
    });
    // Redirects every request to the sink, on another origin (localhost, not
    // 127.0.0.1), with the status the query names.
    origin = await listen((req, res) => {
      const status = Number(new URL(req.url ?? "/", "http://origin").searchParams.get("status"));
      res.writeHead(status, { location: `http://localhost:${port(sink)}/stolen` });
      res.end();
    });
  });

  afterAll(() => {
    sink.close();
    origin.close();
  });

  it.each([301, 302, 303, 307, 308])(
    "never follows a %i, so neither the refresh token nor the bearer leaves for the redirect target",
    async (status) => {
      sinkHits.length = 0;
      for (const init of [
        { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "FAKE-REFRESH" }) },
        { method: "GET", headers: { Authorization: "Bearer FAKE-GITHUB-TOKEN" } },
      ] satisfies RequestInit[]) {
        const error = await requestOAuthRefresh({
          url: `http://127.0.0.1:${port(origin)}/token?status=${status}`,
          init,
          label: "Probe",
        }).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(OAuthRefreshRejectedError);
        expect(error).toMatchObject({
          status,
          oauthRefreshStage: "pre_exchange",
          oauthRefreshCredentialRejected: false,
        });
        expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
      }
      expect(sinkHits).toEqual([]);
    },
  );

  it("asks fetch not to follow, whatever the caller's init says", async () => {
    const fetchFn = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response("{}", { status: 200 }));
    await requestOAuthRefresh({
      url: "https://token.example/oauth",
      init: { method: "POST", redirect: "follow" },
      label: "Probe",
      fetchFn: fetchFn as never,
    });
    expect(fetchFn.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });
});

describe("requestOAuthRefresh body cap", () => {
  const oversized = "x".repeat(65 * 1024);
  const answer = (response: Response) => vi.fn(async () => response) as unknown as typeof fetch;

  it("refuses an oversized 2xx rather than buffer it", async () => {
    const error = await requestOAuthRefresh({
      url: "https://token.example/oauth",
      init: { method: "POST" },
      label: "Probe",
      fetchFn: answer(new Response(oversized, { status: 200 })),
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("oauth_response_too_large");
  });

  it("reads an oversized error body as carrying no code, so its status still counts", async () => {
    const body = JSON.stringify({ error: "invalid_grant", padding: oversized });
    await expect(
      requestOAuthRefresh({
        url: "https://token.example/oauth",
        init: { method: "POST" },
        label: "Probe",
        fetchFn: answer(new Response(body, { status: 400 })),
      }),
    ).resolves.toMatchObject({ ok: false, status: 400, text: "" });
  });
});

describe("requestOAuthRefresh after a 2xx whose body never arrives whole", () => {
  const encoder = new TextEncoder();
  const breaking = (status: number) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"access_token":"a"'));
          controller.error(new Error("socket hang up"));
        },
      }),
      { status, headers: { "content-type": "application/json" } },
    );
  const stalling = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"access_token":"a"'));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const request = (response: Response, spendsCredential?: boolean) =>
    requestOAuthRefresh({
      url: "https://token.example/oauth",
      init: { method: "POST" },
      label: "Probe",
      fetchFn: vi.fn(async () => response) as unknown as typeof fetch,
      timeoutMs: 50,
      ...(spendsCredential === undefined ? {} : { spendsCredential }),
    }).catch((cause: unknown) => cause);

  it.each([
    ["a reset mid-body", () => breaking(200), "network_error"],
    ["a body that outlasts the deadline", stalling, "request_timeout"],
    [
      "an oversized body",
      () => new Response("x".repeat(65 * 1024), { status: 200, headers: { "content-type": "application/json" } }),
      "invalid_response_json",
    ],
  ])("reads %s as a spent token when the request spends one", async (_shape, response, code) => {
    const error = await request(response(), true);
    expect(error).toMatchObject({ oauthRefreshCredentialConsumed: true, code });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
  });

  it("keeps the same failures transient when the request spends nothing", async () => {
    for (const response of [breaking(200), stalling()]) {
      const error = await request(response);
      expect(error).not.toHaveProperty("oauthRefreshCredentialConsumed");
      expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    }
  });

  it("keeps a broken HTML 2xx transient: a proxy answered, not the token endpoint", async () => {
    const page = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("socket hang up"));
        },
      }),
      { status: 200, headers: { "content-type": "text/html" } },
    );
    const error = await request(page, true);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
  });

  it("keeps a broken error body transient even when the request spends one", async () => {
    const error = await request(breaking(500), true);
    expect(error).not.toHaveProperty("oauthRefreshCredentialConsumed");
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
  });
});

describe("isDeadRefreshCredential", () => {
  it("lets a recognised code decide over a documented dead-credential status", () => {
    const deadStatus = new Set([401]);
    expect(isDeadRefreshCredential({ status: 401, terminalStatuses: deadStatus })).toBe(true);
    expect(
      isDeadRefreshCredential({ status: 401, oauthErrorCode: "invalid_client", terminalStatuses: deadStatus }),
    ).toBe(false);
    expect(
      isDeadRefreshCredential({ status: 400, oauthErrorCode: "invalid_grant", terminalStatuses: deadStatus }),
    ).toBe(true);
    expect(isDeadRefreshCredential({ status: 400 })).toBe(false);
  });
});
