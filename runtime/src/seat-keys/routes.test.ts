/**
 * A harness session's seat key opens model calls and nothing else: the
 * protocol proxies' `completions` routes take it, and every other way into the
 * installation refuses it, a runtime connection (the gateway's own token,
 * which the key-management methods sit behind), the MCP route, the history
 * reader and the telephony line path. A machine seat key an older build left
 * opens none of them, the completions routes included. Each refusal carries
 * nothing of the key.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MCP_SCOPES } from "../canon/api-key-scopes.js";
import { createApiKey } from "../gateway/api-keys-store.js";
import { type AuthRateLimiter, createAuthRateLimiter } from "../gateway/auth-rate-limit.js";
import {
  authorizeHttpGatewayConnect,
  authorizeWsControlUiGatewayConnect,
  type ResolvedGatewayAuth,
} from "../gateway/auth.js";
import { authorizeGatewayRouteBearerRequestOrReply } from "../gateway/http-auth-helpers.js";
import { LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS } from "../gateway/local-runtime-capability.js";
import { endHarnessSessionKey } from "./harness-session.js";
import {
  HARNESS_SESSION,
  harnessSessionKey,
  setUpSeatKeyWorld,
  settle,
  storeMachineSeatKey,
  tearDownSeatKeyWorld,
} from "./seat-keys.test-helpers.js";

// The gateway's own credential in this test, never a real one.
const GATEWAY_AUTH: ResolvedGatewayAuth = {
  mode: "token",
  token: "gateway-operator-token", // secret-scan-ok: a fixture value
  allowTailscale: false,
};

function request(token?: string): IncomingMessage {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    socket: { remoteAddress: "203.0.113.9" },
    url: "/",
    method: "POST",
  } as unknown as IncomingMessage;
}

function response(): ServerResponse & { body: string; status: number } {
  const res = {
    body: "",
    status: 0,
    statusCode: 200,
    headersSent: false,
    setHeader() {
      return res;
    },
    getHeader() {
      return undefined;
    },
    writeHead(status: number) {
      res.status = status;
      return res;
    },
    end(chunk?: unknown) {
      res.status ||= res.statusCode;
      res.body += typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString() : "";
      return res;
    },
  };
  return res as unknown as ServerResponse & { body: string; status: number };
}

async function viaKeyRoute(
  token: string,
  scope: Parameters<typeof authorizeHttpGatewayConnect>[0]["requiredApiKeyScope"],
  rateLimiter?: AuthRateLimiter,
) {
  return authorizeHttpGatewayConnect({
    auth: GATEWAY_AUTH,
    connectAuth: { token, password: token },
    req: request(token),
    requiredApiKeyScope: scope,
    allowGatewayAuth: false,
    ...(rateLimiter ? { rateLimiter } : {}),
  });
}

let token = "";

beforeEach(async () => {
  await setUpSeatKeyWorld();
  token = (await harnessSessionKey()).token; // secret-scan-ok: minted in a temp database
});

afterEach(async () => {
  await tearDownSeatKeyWorld();
});

describe("a seat key on each way in", () => {
  it("opens the completions routes", async () => {
    const result = await viaKeyRoute(token, "completions");
    expect(result).toMatchObject({ ok: true, method: "api-key" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("does not open the MCP route", async () => {
    const result = await viaKeyRoute(token, MCP_SCOPES);
    expect(result).toEqual({ ok: false, reason: "token_mismatch" });
  });

  it("does not open the history reader", async () => {
    expect(await viaKeyRoute(token, "history.read")).toEqual({ ok: false, reason: "token_mismatch" });
  });

  it("does not open a runtime connection, so none of the key-management methods behind one", async () => {
    const http = await authorizeHttpGatewayConnect({
      auth: GATEWAY_AUTH,
      connectAuth: { token, password: token },
      req: request(token),
    });
    expect(http.ok).toBe(false);
    const ws = await authorizeWsControlUiGatewayConnect({
      auth: GATEWAY_AUTH,
      connectAuth: { token, password: token },
      req: request(token),
    });
    expect(ws.ok).toBe(false);
    expect(JSON.stringify([http, ws])).not.toContain(token);
  });

  it("is not taken as a telephony line's key", async () => {
    const res = response();
    const outcome = await authorizeGatewayRouteBearerRequestOrReply({
      req: request(token),
      res,
      auth: GATEWAY_AUTH,
      localRuntimeOperation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
      acceptPhoneLineKey: true,
    });
    expect(outcome).toBeUndefined();
    expect(res.status).toBe(401);
    expect(res.body).not.toContain(token);
  });

  it("stops opening the completions routes once its session ends, and the refusal says nothing of it", async () => {
    await endHarnessSessionKey(HARNESS_SESSION, "released");
    await settle();
    const result = await viaKeyRoute(token, "completions");
    expect(result).toEqual({ ok: false, reason: "token_mismatch" });
  });

  it("is the only kind that opens them: a machine seat key an older build left is refused on every route", async () => {
    const machine = await storeMachineSeatKey();
    for (const scope of ["completions", MCP_SCOPES, "history.read"] as const) {
      expect(await viaKeyRoute(machine.token, scope)).toEqual({ ok: false, reason: "token_mismatch" });
    }
  });
});

describe("the failure counter and a seat key that has ended", () => {
  // Three failures lock an address out; the address is one, as behind a NAT or a proxy.
  function limiter(): AuthRateLimiter {
    return createAuthRateLimiter({ maxAttempts: 3, windowMs: 60_000, lockoutMs: 300_000 });
  }

  it("does not count an ended seat key's refusals, so the address's other keys keep working", async () => {
    const limit = limiter();
    try {
      const app = createApiKey({ name: "an app at the same address", scopes: ["completions"] });
      await endHarnessSessionKey(HARNESS_SESSION, "released");
      await settle();
      for (let i = 0; i < 10; i += 1) {
        expect(await viaKeyRoute(token, "completions", limit)).toEqual({ ok: false, reason: "token_mismatch" });
      }
      expect(await viaKeyRoute(app.token, "completions", limit)).toMatchObject({ ok: true, method: "api-key" });
    } finally {
      limit.dispose();
    }
  });

  it("still counts an unknown token, so guessing is locked out as before", async () => {
    const limit = limiter();
    try {
      for (let i = 0; i < 3; i += 1) {
        await viaKeyRoute(`ek_guess${i}`, "completions", limit);
      }
      expect(await viaKeyRoute("ek_guess-last", "completions", limit)).toMatchObject({
        ok: false,
        reason: "rate_limited",
      });
    } finally {
      limit.dispose();
    }
  });

  it("still counts a live seat key presented on a route it does not open", async () => {
    const limit = limiter();
    try {
      for (let i = 0; i < 3; i += 1) {
        expect(await viaKeyRoute(token, MCP_SCOPES, limit)).toEqual({ ok: false, reason: "token_mismatch" });
      }
      expect(await viaKeyRoute(token, "completions", limit)).toMatchObject({ ok: false, reason: "rate_limited" });
    } finally {
      limit.dispose();
    }
  });
});
