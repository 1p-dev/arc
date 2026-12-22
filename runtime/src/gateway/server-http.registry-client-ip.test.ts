import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEndpoint } from "../infra/webhook-endpoints.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createHooksConfig } from "./hooks-test-helpers.js";
import { createHooksRequestHandler } from "./server-http.js";
import { createResponse } from "./server-http.test-harness.js";

// Registry endpoints (agent- or runtime-created) check their own ipAllowlist.
// A client the gateway cannot name must reach that check as unknown, never as
// the proxy's own socket address.

const TRUSTED_PROXIES = ["127.0.0.1", "::1", "10.0.0.0/8"];
const ENDPOINT_NAME = "ip-allowlisted-notify";

function postRequest(remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage {
  const payload = JSON.stringify({ text: "ping" });
  const req = Readable.from([Buffer.from(payload, "utf8")]) as unknown as IncomingMessage;
  req.url = `/hooks/${ENDPOINT_NAME}`;
  req.method = "POST";
  req.headers = {
    host: "127.0.0.1:18789",
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...headers,
  };
  (req as { socket?: { remoteAddress?: string } }).socket = { remoteAddress };
  return req;
}

function createHandler(trustedProxies: string[] | undefined) {
  const dispatchNotifyHook = vi.fn(() => Promise.resolve({ ok: true as const }));
  const handler = createHooksRequestHandler({
    getHooksConfig: () => createHooksConfig(),
    getClientIpConfig: () => ({ trustedProxies, allowRealIpFallback: false }),
    bindHost: "127.0.0.1",
    port: 18789,
    logHooks: {
      warn: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as unknown as ReturnType<typeof createSubsystemLogger>,
    dispatchWakeHook: vi.fn(),
    dispatchAgentHook: vi.fn(() => "run-1"),
    dispatchNotifyHook,
  });
  return { handler, dispatchNotifyHook };
}

async function send(
  handler: ReturnType<typeof createHandler>["handler"],
  remoteAddress: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { res, getBody } = createResponse();
  expect(await handler(postRequest(remoteAddress, headers), res)).toBe(true);
  const raw = getBody();
  return { status: res.statusCode, body: raw.startsWith("{") ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

describe("hooks registry endpoint ipAllowlist when the client is unknown", () => {
  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
    createEndpoint({
      name: ENDPOINT_NAME,
      kind: "notify",
      target: { messageTemplate: "ping" },
      source: "agent",
      auth: { mode: "path" },
      ipAllowlist: ["127.0.0.1/32", "10.0.0.0/8", "198.51.100.0/24"],
    });
  });

  afterEach(() => {
    setOrchestrationDbPathForTests(null);
  });

  it("refuses a request from a trusted proxy with no X-Forwarded-For, though the proxy address is allowlisted", async () => {
    const { handler, dispatchNotifyHook } = createHandler(TRUSTED_PROXIES);
    for (const remote of ["10.0.0.5", "127.0.0.1"]) {
      // The loopback proxy case needs a forwarding header to be told apart from a direct local caller.
      const headers = remote === "127.0.0.1" ? { "x-forwarded-for": "127.0.0.1" } : undefined;
      const result = await send(handler, remote, headers);
      expect(result.status, remote).toBe(403);
      expect(result.body.error, remote).toBe("ip_not_allowed");
    }
    expect(dispatchNotifyHook).not.toHaveBeenCalled();
  });

  it("keys every unknown client's refusals on one bucket and never on the proxy's address", async () => {
    const { handler } = createHandler(TRUSTED_PROXIES);
    // 20 refusals from one proxy address with no usable client ...
    for (let i = 0; i < 20; i += 1) {
      expect((await send(handler, "10.0.0.5")).status).toBe(403);
    }
    // ... lock out an unknown client behind a different proxy address too: both are "unknown".
    expect((await send(handler, "10.0.0.6")).status).toBe(429);
    // A named client behind the same proxy is its own bucket: refused by the allowlist, not locked out.
    expect((await send(handler, "10.0.0.5", { "x-forwarded-for": "203.0.113.9" })).status).toBe(403);
    // A direct loopback caller is unaffected.
    expect((await send(handler, "127.0.0.1")).status).toBe(200);
  });

  it("uses the X-Forwarded-For client named by the proxy", async () => {
    const { handler, dispatchNotifyHook } = createHandler(TRUSTED_PROXIES);
    expect((await send(handler, "127.0.0.1", { "x-forwarded-for": "198.51.100.7" })).status).toBe(200);
    expect(dispatchNotifyHook).toHaveBeenCalledTimes(1);
    const refused = await send(handler, "127.0.0.1", { "x-forwarded-for": "203.0.113.9" });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("ip_not_allowed");
  });

  it("keeps a direct loopback request with no forwarding headers allowed, with or without loopback as a trusted proxy", async () => {
    for (const trustedProxies of [TRUSTED_PROXIES, undefined]) {
      const { handler, dispatchNotifyHook } = createHandler(trustedProxies);
      expect((await send(handler, "127.0.0.1")).status, String(trustedProxies)).toBe(200);
      expect(dispatchNotifyHook).toHaveBeenCalledTimes(1);
    }
  });
});
