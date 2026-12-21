import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import type { WebhookRow } from "../../../flowdown/ingress/webhook-registry.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { createWebhookIngressGuardController } from "./webhook-ingress-guards.js";
import { handleWebhookIngress } from "./webhookIngress.js";

// A client the gateway cannot name must not be read as the proxy's own socket
// address: that let a proxied request with no usable X-Forwarded-For pass an
// allowlist that lists loopback.

const TRUSTED_PROXIES = ["127.0.0.1", "::1", "10.0.0.0/8"];
const ALLOWLIST = ["127.0.0.1/32", "10.0.0.0/8", "198.51.100.0/24"];

function makeRow(): WebhookRow {
  return {
    name: "ip-hook",
    runId: "run-1",
    correlationId: "corr-1",
    oneShot: 0,
    signingSecret: null,
    contentTypes: [],
    maxBytes: 4096,
    ipAllowlist: ALLOWLIST,
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
    revokedAt: null,
    revokedReason: null,
    lastFiredAt: null,
    fireCount: 0,
  };
}

function makeReq(remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage {
  const stream = new PassThrough() as PassThrough & {
    method: string;
    url: string;
    headers: Record<string, string>;
    socket: { remoteAddress: string };
  };
  stream.method = "POST";
  stream.url = "/webhooks/ip-hook";
  stream.headers = { host: "127.0.0.1:18789", "content-type": "application/json", ...headers };
  stream.socket = { remoteAddress };
  stream.end(Buffer.from("{}", "utf8"));
  return stream as unknown as IncomingMessage;
}

function makeRes() {
  let body = "";
  const res = {
    statusCode: 200,
    setHeader: vi.fn(),
    end(chunk?: string) {
      if (chunk) {
        body += chunk;
      }
    },
  } as unknown as ServerResponse;
  return { res, json: () => JSON.parse(body) as Record<string, unknown> };
}

async function send(params: {
  remoteAddress: string;
  headers?: Record<string, string>;
  trustedProxies?: string[];
}): Promise<{ status: number; body: Record<string, unknown>; ipKey: string | undefined; sourceIp: unknown }> {
  const api = {
    config: { gateway: { trustedProxies: params.trustedProxies } } as PlayerOneConfig,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  } as unknown as PlayerOnePluginApi;
  const guards = createWebhookIngressGuardController();
  const checkIpRateLimit = vi.spyOn(guards, "checkIpRateLimit");
  const publish = vi.fn();
  const { res, json } = makeRes();
  await handleWebhookIngress(api, makeReq(params.remoteAddress, params.headers), res, {
    guards,
    lookupWebhook: () => makeRow(),
    publishOneShotEvent: publish,
    revokeOneShot: vi.fn(),
    recordOneShotDelivery: vi.fn(),
  });
  const payload = publish.mock.calls[0]?.[0] as { payload?: { sourceIp?: unknown } } | undefined;
  return {
    status: res.statusCode,
    body: json(),
    ipKey: checkIpRateLimit.mock.calls[0]?.[0],
    sourceIp: payload?.payload?.sourceIp,
  };
}

describe("webhook ingress client IP when the client is unknown", () => {
  it("refuses a request from a non-loopback trusted proxy with no X-Forwarded-For, even though the proxy is allowlisted", async () => {
    const result = await send({ remoteAddress: "10.0.0.5", trustedProxies: TRUSTED_PROXIES });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe("source_ip_not_allowed");
    expect(result.ipKey).toBe("unknown");
  });

  it("refuses a request from the loopback proxy whose X-Forwarded-For names no usable client", async () => {
    for (const forwardedFor of ["127.0.0.1", "::1, 10.0.0.9", "not-an-ip"]) {
      const result = await send({
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": forwardedFor },
        trustedProxies: TRUSTED_PROXIES,
      });
      expect(result.status, forwardedFor).toBe(403);
      expect(result.ipKey, forwardedFor).toBe("unknown");
    }
  });

  it("refuses a loopback-proxied request that names the client only in X-Real-IP while that fallback is off", async () => {
    const result = await send({
      remoteAddress: "127.0.0.1",
      headers: { "x-real-ip": "198.51.100.7" },
      trustedProxies: TRUSTED_PROXIES,
    });
    expect(result.status).toBe(403);
    expect(result.ipKey).toBe("unknown");
  });

  it("does not let an unknown client match an allowlist entry spelled 'unknown'", async () => {
    const api = {
      config: { gateway: { trustedProxies: TRUSTED_PROXIES } } as PlayerOneConfig,
      logger: { info: vi.fn(), warn: vi.fn() },
    } as unknown as PlayerOnePluginApi;
    const { res } = makeRes();
    await handleWebhookIngress(api, makeReq("10.0.0.5"), res, {
      guards: createWebhookIngressGuardController(),
      lookupWebhook: () => ({ ...makeRow(), ipAllowlist: ["unknown"] }),
      publishOneShotEvent: vi.fn(),
      revokeOneShot: vi.fn(),
      recordOneShotDelivery: vi.fn(),
    });
    expect(res.statusCode).toBe(403);
  });

  it("uses the X-Forwarded-For client from the proxy, allowing an allowlisted one and refusing another", async () => {
    const allowed = await send({
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "198.51.100.7" },
      trustedProxies: TRUSTED_PROXIES,
    });
    expect(allowed.status).toBe(200);
    expect(allowed.ipKey).toBe("198.51.100.7");
    expect(allowed.sourceIp).toBe("198.51.100.7");

    const refused = await send({
      remoteAddress: "10.0.0.5",
      headers: { "x-forwarded-for": "203.0.113.9" },
      trustedProxies: TRUSTED_PROXIES,
    });
    expect(refused.status).toBe(403);
    expect(refused.ipKey).toBe("203.0.113.9");
  });

  it("keeps a direct loopback request with no forwarding headers counted as loopback, with or without loopback as a trusted proxy", async () => {
    for (const trustedProxies of [TRUSTED_PROXIES, undefined]) {
      const result = await send({ remoteAddress: "127.0.0.1", trustedProxies });
      expect(result.status, String(trustedProxies)).toBe(200);
      expect(result.ipKey, String(trustedProxies)).toBe("127.0.0.1");
      expect(result.sourceIp, String(trustedProxies)).toBe("127.0.0.1");
    }
  });
});
