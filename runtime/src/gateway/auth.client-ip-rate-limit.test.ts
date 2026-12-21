import { afterEach, describe, expect, it } from "vitest";
import { createAuthRateLimiter, type AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeGatewayConnect } from "./auth.js";

// The shared-secret rate limit must not read an unknown client as the proxy's
// socket address: with loopback as a trusted proxy that handed the request
// loopback's exemption, so it could guess the token without limit.

const TRUSTED_PROXIES = ["127.0.0.1", "::1", "10.0.0.0/8"];

const limiters: AuthRateLimiter[] = [];

function createLimiter(): AuthRateLimiter {
  const limiter = createAuthRateLimiter({ maxAttempts: 2, windowMs: 60_000, lockoutMs: 60_000, pruneIntervalMs: 0 });
  limiters.push(limiter);
  return limiter;
}

async function wrongToken(params: {
  limiter: AuthRateLimiter;
  remoteAddress: string;
  headers?: Record<string, string>;
  trustedProxies?: string[];
}): Promise<string | undefined> {
  const res = await authorizeGatewayConnect({
    auth: { mode: "token", token: "secret", allowTailscale: false },
    connectAuth: { token: "wrong" },
    req: {
      socket: { remoteAddress: params.remoteAddress },
      headers: { host: "127.0.0.1:18789", ...params.headers },
    } as never,
    trustedProxies: params.trustedProxies,
    rateLimiter: params.limiter,
  });
  expect(res.ok).toBe(false);
  return res.reason;
}

afterEach(() => {
  while (limiters.length > 0) {
    limiters.pop()?.dispose();
  }
});

describe("shared-secret rate limit when the client is unknown", () => {
  it("rate-limits a request from a trusted proxy with no X-Forwarded-For instead of exempting it as loopback", async () => {
    const limiter = createLimiter();
    // A forwarding header that names no usable client: the loopback proxy is not a direct caller.
    const viaLoopbackProxy = { remoteAddress: "127.0.0.1", headers: { "x-forwarded-for": "127.0.0.1" } };
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...viaLoopbackProxy })).toBe("token_mismatch");
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...viaLoopbackProxy })).toBe("token_mismatch");
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...viaLoopbackProxy })).toBe("rate_limited");
  });

  it("keeps every unknown client in one bucket, whichever proxy address it came through", async () => {
    const limiter = createLimiter();
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, remoteAddress: "10.0.0.5" })).toBe(
      "token_mismatch",
    );
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, remoteAddress: "10.0.0.5" })).toBe(
      "token_mismatch",
    );
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, remoteAddress: "10.0.0.6" })).toBe(
      "rate_limited",
    );
  });

  it("keys a proxied request with X-Forwarded-For on that client", async () => {
    const limiter = createLimiter();
    const client = (ip: string) => ({ remoteAddress: "127.0.0.1", headers: { "x-forwarded-for": ip } });
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...client("198.51.100.7") })).toBe(
      "token_mismatch",
    );
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...client("198.51.100.7") })).toBe(
      "token_mismatch",
    );
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...client("198.51.100.7") })).toBe(
      "rate_limited",
    );
    // Another client behind the same proxy has its own bucket.
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...client("198.51.100.8") })).toBe(
      "token_mismatch",
    );
  });

  it("rate-limits a loopback socket with no forwarding headers but a public Host, as a proxy that dropped its headers", async () => {
    const limiter = createLimiter();
    const viaProxy = { remoteAddress: "127.0.0.1", headers: { host: "gateway.example.com" } };
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...viaProxy })).toBe("token_mismatch");
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...viaProxy })).toBe("token_mismatch");
    expect(await wrongToken({ limiter, trustedProxies: TRUSTED_PROXIES, ...viaProxy })).toBe("rate_limited");
  });

  it("keeps a direct loopback request with no forwarding headers exempt, with or without loopback as a trusted proxy", async () => {
    for (const trustedProxies of [TRUSTED_PROXIES, undefined]) {
      const limiter = createLimiter();
      for (let i = 0; i < 5; i += 1) {
        expect(await wrongToken({ limiter, trustedProxies, remoteAddress: "127.0.0.1" }), String(trustedProxies)).toBe(
          "token_mismatch",
        );
      }
    }
  });
});
