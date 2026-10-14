import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  createPlayerOneAdminCompatibilityHandler,
  registerPlayerOneAdminCompatibilityRoute,
} from "../../runtime/src/platform/player-one-admin/compat-http.js";

const ENV: NodeJS.ProcessEnv = {
  PLAYER_ONE_ADMIN_API_URL: "https://admin.example",
  PLAYER_ONE_ADMIN_INSTANCE_TOKEN: "instance-token",
  PLAYER_ONE_COMPAT_INTERNAL_PORT: "8081",
  PLAYER_ONE_INTERNAL_SECRET: "internal-secret",
};

class CaptureResponse {
  statusCode = 0;
  headers: Record<string, string | number> = {};
  body = "";

  writeHead(statusCode: number, headers?: Record<string, string | number>) {
    this.statusCode = statusCode;
    this.headers = headers ?? {};
    return this;
  }

  end(body?: string | Buffer) {
    this.body = body === undefined ? "" : Buffer.isBuffer(body) ? body.toString("utf8") : body;
    return this;
  }

  json(): unknown {
    return this.body ? JSON.parse(this.body) : undefined;
  }
}

function request(options: {
  method: string;
  url: string;
  body?: unknown;
  localPort?: number;
  secret?: string;
  headers?: Record<string, string>;
}): IncomingMessage {
  const rawBody = options.body === undefined
    ? undefined
    : typeof options.body === "string"
      ? options.body
      : JSON.stringify(options.body);
  const req = Readable.from(rawBody === undefined ? [] : [rawBody]) as unknown as IncomingMessage;
  req.method = options.method;
  req.url = options.url;
  req.headers = {
    ...(options.secret === undefined ? {} : { "x-internal-secret": options.secret }),
    ...(rawBody === undefined ? {} : { "content-type": "application/json" }),
    ...options.headers,
  };
  Object.defineProperty(req, "socket", {
    configurable: true,
    value: { localPort: options.localPort ?? 8081 },
  });
  return req;
}

interface UpstreamCall {
  method: string;
  path: string;
  body?: unknown;
  authorization: string | null;
}

function response(value: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (value === undefined ? "" : JSON.stringify(value)),
  } as Response;
}

function upstreamFetch(
  responder: (call: UpstreamCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: UpstreamCall[] } {
  const calls: UpstreamCall[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: UpstreamCall = {
      method: init?.method ?? "GET",
      path: String(input).replace("https://admin.example", ""),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    return await responder(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function invoke(
  handler: ReturnType<typeof createPlayerOneAdminCompatibilityHandler>,
  options: Parameters<typeof request>[0],
): Promise<CaptureResponse> {
  const res = new CaptureResponse();
  await handler(request(options), res as unknown as ServerResponse);
  return res;
}

describe("Player One Admin compatibility route registration", () => {
  it("registers the legacy prefix as a plugin-authenticated route", () => {
    const registerHttpRoute = vi.fn();

    registerPlayerOneAdminCompatibilityRoute({ registerHttpRoute } as never, {
      env: ENV,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    expect(registerHttpRoute).toHaveBeenCalledWith({
      path: "/internal",
      handler: expect.any(Function),
      auth: "plugin",
      match: "prefix",
    });
  });
});

describe("Player One Admin compatibility access checks", () => {
  it("returns 404 for the wrong listener before checking the secret", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const handler = createPlayerOneAdminCompatibilityHandler({ env: ENV, fetchImpl });

    const res = await invoke(handler, {
      method: "GET",
      url: "/internal/sites/config",
      localPort: 18789,
      secret: "wrong",
    });

    expect(res.statusCode).toBe(404);
    expect(res.body).toBe("");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 401 for a missing or incorrect internal secret", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const handler = createPlayerOneAdminCompatibilityHandler({ env: ENV, fetchImpl });

    const missing = await invoke(handler, {
      method: "GET",
      url: "/internal/sites/config",
    });
    const wrong = await invoke(handler, {
      method: "GET",
      url: "/internal/sites/config",
      secret: "wrong",
    });

    expect([missing.statusCode, wrong.statusCode]).toEqual([401, 401]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts the legacy port and secret environment fallbacks", async () => {
    const fixture = upstreamFetch(() => response([]));
    const handler = createPlayerOneAdminCompatibilityHandler({
      env: {
        Sidecar__AdminApiUrl: "https://admin.example",
        Sidecar__InstanceToken: "instance-token",
        Sidecar__InternalPort: "9091",
        SIDECAR_INTERNAL_SECRET: "legacy-secret",
      },
      fetchImpl: fixture.fetchImpl,
    });

    const res = await invoke(handler, {
      method: "GET",
      url: "/internal/domains",
      localPort: 9091,
      secret: "legacy-secret",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });
});

describe("Player One Admin compatibility routes", () => {
  it("proxies every legacy contract and retains fixed success bodies", async () => {
    const fixture = upstreamFetch((call) => {
      if (call.path === "/api/sidecar/config") {
        return response({ instanceId: "instance-id", limits: {}, plan: {} });
      }
      if (call.path === "/api/sidecar/bindings" && call.method === "GET") {
        return response([]);
      }
      if (call.path === "/api/sidecar/sites" && call.method === "POST") {
        return response({ domain: "site.example", port: 3000 });
      }
      if (call.path === "/api/sidecar/domains" && call.method === "GET") {
        return response([]);
      }
      if (call.path === "/api/sidecar/domains" && call.method === "POST") {
        return response({ domain: "app.example", type: "custom", verified: false });
      }
      if (call.path.endsWith("/verify")) {
        return response({ domain: "app.example", verified: true });
      }
      if (call.path === "/api/sidecar/bindings" && call.method === "POST") {
        return response({
          id: "11111111-1111-1111-1111-111111111111",
          port: 3000,
          domain: "app.example",
          isActive: true,
        });
      }
      if (call.method === "PUT") {
        return response({
          id: "11111111-1111-1111-1111-111111111111",
          port: 3000,
          domain: "app.example",
          isActive: false,
        });
      }
      return response(undefined);
    });
    const handler = createPlayerOneAdminCompatibilityHandler({ env: ENV, fetchImpl: fixture.fetchImpl });
    const bindingId = "11111111-1111-1111-1111-111111111111";
    const cases: Array<{
      method: string;
      url: string;
      body?: unknown;
      expected: unknown;
    }> = [
      {
        method: "GET",
        url: "/internal/sites/config",
        expected: { instanceId: "instance-id", limits: {}, plan: {} },
      },
      { method: "GET", url: "/internal/sites/bindings", expected: [] },
      {
        method: "POST",
        url: "/internal/sites",
        body: { port: 3000 },
        expected: { domain: "site.example", port: 3000 },
      },
      {
        method: "POST",
        url: "/internal/sites/3000/stop",
        expected: { message: "Site stopped" },
      },
      {
        method: "POST",
        url: "/internal/sites/events",
        body: { events: [{ type: "started", message: "Ready" }] },
        expected: { received: 1 },
      },
      { method: "GET", url: "/internal/domains", expected: [] },
      {
        method: "POST",
        url: "/internal/domains",
        body: { domain: "app.example" },
        expected: { domain: "app.example", type: "custom", verified: false },
      },
      {
        method: "POST",
        url: "/internal/domains/app.example/verify",
        expected: { domain: "app.example", verified: true },
      },
      {
        method: "DELETE",
        url: "/internal/domains/app.example",
        expected: { message: "Domain deleted" },
      },
      {
        method: "POST",
        url: "/internal/bindings",
        body: { port: 3000, domain: "app.example" },
        expected: {
          id: bindingId,
          port: 3000,
          domain: "app.example",
          isActive: true,
        },
      },
      {
        method: "PUT",
        url: `/internal/bindings/${bindingId}`,
        body: { isActive: false },
        expected: {
          id: bindingId,
          port: 3000,
          domain: "app.example",
          isActive: false,
        },
      },
      {
        method: "DELETE",
        url: `/internal/bindings/${bindingId}`,
        expected: { message: "Binding deleted" },
      },
    ];

    for (const testCase of cases) {
      const res = await invoke(handler, { ...testCase, secret: "internal-secret" });
      expect(res.statusCode, `${testCase.method} ${testCase.url}`).toBe(200);
      expect(res.json()).toEqual(testCase.expected);
    }

    expect(fixture.calls).toHaveLength(12);
    expect(fixture.calls.every((call) => call.authorization === "Bearer instance-token")).toBe(true);
  });

  it("maps read failures to 502 Problem Details", async () => {
    const fixture = upstreamFetch(() => response("upstream unavailable", 503));
    const handler = createPlayerOneAdminCompatibilityHandler({ env: ENV, fetchImpl: fixture.fetchImpl });

    const res = await invoke(handler, {
      method: "GET",
      url: "/internal/sites/bindings",
      secret: "internal-secret",
    });

    expect(res.statusCode).toBe(502);
    expect(res.headers["Content-Type"]).toBe("application/problem+json; charset=utf-8");
    expect(res.json()).toMatchObject({
      title: "Bad Gateway",
      status: 502,
      detail: "Failed to get bindings: \"upstream unavailable\"",
    });
  });

  it("maps mutating upstream failures to the legacy 400 error body", async () => {
    const fixture = upstreamFetch(() => ({
      ok: false,
      status: 409,
      text: async () => "domain rejected",
    } as Response));
    const handler = createPlayerOneAdminCompatibilityHandler({ env: ENV, fetchImpl: fixture.fetchImpl });

    const res = await invoke(handler, {
      method: "POST",
      url: "/internal/domains",
      secret: "internal-secret",
      body: { domain: "bad.example" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Failed to add domain: domain rejected" });
  });

  it("swallows event HTTP failures but maps transport failures to 502", async () => {
    const rejected = upstreamFetch(() => response({ error: "busy" }, 503));
    const rejectedHandler = createPlayerOneAdminCompatibilityHandler({
      env: ENV,
      fetchImpl: rejected.fetchImpl,
    });
    const accepted = await invoke(rejectedHandler, {
      method: "POST",
      url: "/internal/sites/events",
      secret: "internal-secret",
      body: { events: [{ type: "one", message: "1" }, { type: "two", message: "2" }] },
    });

    const transportHandler = createPlayerOneAdminCompatibilityHandler({
      env: ENV,
      fetchImpl: vi.fn(async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    });
    const failed = await invoke(transportHandler, {
      method: "POST",
      url: "/internal/sites/events",
      secret: "internal-secret",
      body: { events: [{ type: "one", message: "1" }] },
    });

    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ received: 2 });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ status: 502, detail: "network down" });
  });

  it("uses strict methods and paths, bounded JSON and safe URI decoding", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const handler = createPlayerOneAdminCompatibilityHandler({ env: ENV, fetchImpl });

    const wrongMethod = await invoke(handler, {
      method: "GET",
      url: "/internal/sites",
      secret: "internal-secret",
    });
    const unknown = await invoke(handler, {
      method: "GET",
      url: "/internal/unknown",
      secret: "internal-secret",
    });
    const badEncoding = await invoke(handler, {
      method: "DELETE",
      url: "/internal/domains/%E0%A4%A",
      secret: "internal-secret",
    });
    const oversized = await invoke(handler, {
      method: "POST",
      url: "/internal/sites",
      secret: "internal-secret",
      body: { port: 3000 },
      headers: { "content-length": String(64 * 1024 + 1) },
    });
    const badGuid = await invoke(handler, {
      method: "DELETE",
      url: "/internal/bindings/not-a-guid",
      secret: "internal-secret",
    });

    expect(wrongMethod.statusCode).toBe(405);
    expect(wrongMethod.headers.Allow).toBe("POST");
    expect(unknown.statusCode).toBe(404);
    expect(badEncoding.statusCode).toBe(400);
    expect(oversized.statusCode).toBe(413);
    expect(badGuid.statusCode).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
