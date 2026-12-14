import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEndpoint, revokeEndpoint } from "../infra/webhook-endpoints.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createHooksRequestHandler } from "./server-http.js";
import { createResponse } from "./server-http.test-harness.js";

/**
 * A failed `session_notice` POST (revoked/expired URL, bad payload, queue refusal) returns a 4xx/5xx status AND logs
 * `evt=run-notice-post-failed` at warn so failed wakes are visible in the gateway log (T-1201).
 */

function jsonPostRequest(url: string, body: Record<string, unknown>): IncomingMessage {
  const payload = JSON.stringify(body);
  const req = Readable.from([Buffer.from(payload, "utf8")]) as unknown as IncomingMessage;
  req.url = url;
  req.method = "POST";
  req.headers = {
    host: "127.0.0.1:18789",
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
  };
  (req as { socket?: { remoteAddress?: string } }).socket = { remoteAddress: "127.0.0.1" };
  return req;
}

describe("createHooksRequestHandler session_notice failure logging (T-1201)", () => {
  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
  });

  afterEach(() => {
    setOrchestrationDbPathForTests(null);
  });

  it("logs evt=run-notice-post-failed at warn when a session_notice POST fails", async () => {
    const targetSession = "agent:agy-pc:acp:bd81cd28-335f-4695-9ac6-d3d110967d89";
    const ep = createEndpoint({
      name: "run-notice-fail-log",
      kind: "session_notice",
      target: { sessionKey: targetSession },
      source: "agent",
      auth: { mode: "path" },
      oneShot: true,
      contentTypes: ["application/json"],
      maxBytes: 4096,
      expiresAt: Date.now() + 60_000,
    });
    revokeEndpoint(ep.id, "run_terminated");

    const warn = vi.fn();
    const handler = createHooksRequestHandler({
      getHooksConfig: () => null,
      bindHost: "127.0.0.1",
      port: 18789,
      logHooks: {
        warn,
        debug: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
      } as unknown as ReturnType<typeof createSubsystemLogger>,
      dispatchWakeHook: vi.fn(),
      dispatchAgentHook: vi.fn(() => "run-1"),
      dispatchNotifyHook: () => Promise.resolve({ ok: true }),
    });

    const req = jsonPostRequest("/webhooks/run-notice-fail-log", { status: "pass", rc: 0 });
    const { res } = createResponse();

    expect(await handler(req, res)).toBe(true);
    expect(res.statusCode).toBe(410);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `evt=run-notice-post-failed endpointId=${ep.id} sessionKey=${targetSession} status=410 error="endpoint_gone"`,
      ),
    );
  });

  it("logs evt=run-notice-post-failed at warn when an active session_notice POST is rejected with 400", async () => {
    const targetSession = "agent:agy-pc:acp:bd81cd28-335f-4695-9ac6-d3d110967d89";
    const ep = createEndpoint({
      name: "run-notice-bad-payload",
      kind: "session_notice",
      target: { sessionKey: targetSession },
      source: "agent",
      auth: { mode: "path" },
      oneShot: true,
      contentTypes: ["application/json"],
      maxBytes: 4096,
      expiresAt: Date.now() + 60_000,
    });

    const warn = vi.fn();
    const handler = createHooksRequestHandler({
      getHooksConfig: () => null,
      bindHost: "127.0.0.1",
      port: 18789,
      logHooks: {
        warn,
        debug: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
      } as unknown as ReturnType<typeof createSubsystemLogger>,
      dispatchWakeHook: vi.fn(),
      dispatchAgentHook: vi.fn(() => "run-1"),
      dispatchNotifyHook: () => Promise.resolve({ ok: true }),
    });

    const req = jsonPostRequest("/webhooks/run-notice-bad-payload", { status: "bogus" });
    const { res } = createResponse();

    expect(await handler(req, res)).toBe(true);
    expect(res.statusCode).toBe(400);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`evt=run-notice-post-failed endpointId=${ep.id} sessionKey=${targetSession} status=400`),
    );
  });
});
