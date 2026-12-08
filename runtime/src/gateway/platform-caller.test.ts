import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agents/servable-models.js", () => ({
  listServableModels: async () => [],
}));

import type {
  PlatformCallerCheckInput,
  PlatformCallerCheckResult,
  PlatformCallerChecker,
} from "../plugins/host-apps-bridge.js";
import { createAuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import { connectionUser } from "./connection-user.js";
import { authorizeGatewayBearerRequestOrReply } from "./http-auth-helpers.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { handleOpenAiModelsHttpRequest } from "./openai-models-http.js";
import { isOperatorChatConnection } from "./operator-chat-connection.js";
import {
  clearPlatformCallerCheckerForTest,
  isPlatformCallerRefusedMethod,
  openPlatformCallerConnection,
  PLATFORM_CALLER_REFUSED_METHODS,
  registerPlatformCallerCheckerFor,
  resolvePlatformCallerMethodTier,
  resolvePlatformCallerTier,
} from "./platform-caller.js";
import { PLATFORM_TOKEN_CLOCK_SKEW_SECONDS, type PlatformTokenClaims } from "./platform-token.js";
import { ConnectErrorDetailCodes } from "./protocol/connect-error-details.js";
import { ErrorCodes, type ErrorShape } from "./protocol/index.js";
import { handlePublicUrlHttpRequest } from "./public-url-http.js";
import { handleGatewayRequest } from "./server-methods.js";
import { isOperatorCaller } from "./server-methods/agent-config-writer.js";
import type { GatewayClient, GatewayRequestContext, GatewayRequestHandlers } from "./server-methods/types.js";
import { enforcePluginRouteGatewayAuth } from "./server/http-auth.js";
import { resolvePlatformTokenConnect } from "./server/ws-connection/platform-token-connect.js";

// Inert syntactically valid 3-segment compact JWS fixture (not a real key or token).
const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture
const GATEWAY_TOKEN = "gw-shared-secret-token"; // secret-scan-ok: inert fixture

const GATEWAY_AUTH: ResolvedGatewayAuth = {
  mode: "token",
  token: GATEWAY_TOKEN,
  allowTailscale: false,
};

const DEVICE_CLAIMS: PlatformTokenClaims = {
  subject: "person-1",
  deviceId: "device-1",
  appRole: "user",
  email: "sam@example.com",
  name: "Sam",
  expiresAtMs: Date.now() + 300_000,
};

function makeReq(params: { method?: string; url?: string; token?: string; remoteAddress?: string }): IncomingMessage {
  return {
    method: params.method ?? "GET",
    url: params.url ?? "/",
    headers: {
      host: "127.0.0.1:18789",
      ...(params.token ? { authorization: `Bearer ${params.token}` } : {}),
    },
    socket: { remoteAddress: params.remoteAddress ?? "203.0.113.10" },
  } as unknown as IncomingMessage;
}

function makeRes() {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let body = "";
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string) {
      if (chunk !== undefined) {
        body += String(chunk);
      }
    },
  } as unknown as ServerResponse;
  return {
    res,
    headers,
    getStatus: () => statusCode,
    getBody: () => body,
    getJson: () => JSON.parse(body) as Record<string, unknown>,
  };
}

function makeSoftwareClient(params: {
  checker: PlatformCallerChecker;
  actor?: string;
  expiresAtMs?: number;
  clientId?: string;
  clientMode?: string;
  onExpired?: () => void;
  now?: () => number;
}): GatewayClient {
  const conn = openPlatformCallerConnection({
    actor: params.actor ?? "product:fold",
    expiresAtMs: params.expiresAtMs ?? Date.now() + 300_000,
    token: EXCHANGED_JWT,
    checker: params.checker,
    onExpired: params.onExpired ?? (() => {}),
    now: params.now,
  });
  return {
    connId: "conn-sw-1",
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
      client: {
        id: (params.clientId ?? "webchat-ui") as GatewayClient["connect"]["client"]["id"],
        version: "1.0.0",
        platform: "linux",
        mode: (params.clientMode ?? "webchat") as GatewayClient["connect"]["client"]["mode"],
      },
    },
    internal: {
      platformCaller: conn,
    },
  };
}

beforeEach(() => {
  clearPlatformCallerCheckerForTest();
});

afterEach(() => {
  vi.useRealTimers();
  clearPlatformCallerCheckerForTest();
});

describe("platform caller tier mapping (no write default for software)", () => {
  it("maps only operator.read and operator.write and refuses admin, approvals, pairing, and undefined", () => {
    expect(resolvePlatformCallerTier(READ_SCOPE)).toBe("read");
    expect(resolvePlatformCallerTier(WRITE_SCOPE)).toBe("write");
    expect(resolvePlatformCallerTier(ADMIN_SCOPE)).toBeNull();
    expect(resolvePlatformCallerTier(APPROVALS_SCOPE)).toBeNull();
    expect(resolvePlatformCallerTier(PAIRING_SCOPE)).toBeNull();
    expect(resolvePlatformCallerTier(undefined)).toBeNull();
  });
});

describe("WebSocket connect seam (resolvePlatformTokenConnect)", () => {
  it("refuses exchanged tokens as before when no checker is registered (self-hosted)", async () => {
    const noVerifier = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: undefined,
      role: "operator",
      scopes: [READ_SCOPE],
      verifier: undefined,
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(noVerifier).toEqual({ kind: "refused", reason: "not-hosted" });

    const withDeviceVerifier = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: "arc-device-1",
      role: "operator",
      scopes: [READ_SCOPE],
      verifier: { verifyPlatformToken: async () => ({ ok: false, reason: "invalid", detail: "no device_id" }) },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(withDeviceVerifier).toEqual({ kind: "refused", reason: "invalid", detail: "no device_id" });
  });

  it("hands an exchanged token to the checker at read tier on connect (without device block or after device verifier invalid)", async () => {
    const seen: PlatformCallerCheckInput[] = [];
    const checker: PlatformCallerChecker = {
      check: async (input) => {
        seen.push(input);
        return { outcome: "allow", actor: "product:fold", expiresAtMs: 1_900_000_000_000 };
      },
    };

    const withoutDevice = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: undefined,
      role: "operator",
      scopes: [],
      verifier: { verifyPlatformToken: vi.fn() },
      platformCallerChecker: checker,
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(withoutDevice).toEqual({
      kind: "software-authenticated",
      actor: "product:fold",
      expiresAtMs: 1_900_000_000_000,
      token: EXCHANGED_JWT,
    });

    const withDeviceRefusedByVerifier = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: "arc-device-1",
      role: "operator",
      scopes: [READ_SCOPE],
      verifier: { verifyPlatformToken: async () => ({ ok: false, reason: "invalid", detail: "not sidekick" }) },
      platformCallerChecker: checker,
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(withDeviceRefusedByVerifier).toMatchObject({
      kind: "software-authenticated",
      actor: "product:fold",
    });
    expect(seen).toEqual([
      { token: EXCHANGED_JWT, transport: "ws", method: "connect", tier: "read" },
      { token: EXCHANGED_JWT, transport: "ws", method: "connect", tier: "read" },
    ]);
  });

  it("keeps the person device-token path unchanged and never calls the software checker", async () => {
    const checkerCheck = vi.fn();
    const res = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: "arc-device-1",
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
      verifier: { verifyPlatformToken: async () => ({ ok: true, claims: DEVICE_CLAIMS }) },
      platformCallerChecker: { check: checkerCheck },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(res).toEqual({ kind: "authenticated", claims: DEVICE_CLAIMS });
    expect(checkerCheck).not.toHaveBeenCalled();
  });

  it("refuses node role before calling the checker and maps unavailable, no-access, invalid_token, and throws fail-closed", async () => {
    const checkerCheck = vi.fn();
    const nodeRes = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: undefined,
      role: "node",
      scopes: [],
      verifier: undefined,
      platformCallerChecker: { check: checkerCheck },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(nodeRes).toMatchObject({
      kind: "software-refused",
      reason: "manage-is-a-persons",
      counted: false,
      error: { details: { code: "manage-is-a-persons" }, retryable: false },
    });
    expect(checkerCheck).not.toHaveBeenCalled();

    const rateLimit = {
      check: vi.fn(() => ({ allowed: true, retryAfterMs: 0 })),
      recordFailure: vi.fn(),
      reset: vi.fn(),
    };
    const unavailableRes = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: undefined,
      role: "operator",
      scopes: [],
      verifier: undefined,
      platformCallerChecker: {
        check: async () => ({ outcome: "unavailable", retryAfterMs: 4_500 }),
      },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
      rateLimit,
    });
    expect(unavailableRes).toMatchObject({
      kind: "software-refused",
      reason: "access-unavailable",
      counted: false,
      error: {
        code: ErrorCodes.UNAVAILABLE,
        retryable: true,
        retryAfterMs: 4_500,
        details: { code: "access-unavailable", reason: "access-unavailable" },
      },
    });
    expect(rateLimit.recordFailure).not.toHaveBeenCalled();

    const invalidRes = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: undefined,
      role: "operator",
      scopes: [],
      verifier: undefined,
      platformCallerChecker: {
        check: async () => ({
          outcome: "refuse",
          code: "invalid_token",
          message: "This platform token isn't valid for this installation.",
        }),
      },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
      rateLimit,
    });
    expect(invalidRes).toMatchObject({
      kind: "software-refused",
      reason: "invalid_token",
      counted: true,
      error: {
        code: ErrorCodes.INVALID_REQUEST,
        retryable: false,
        details: { code: ConnectErrorDetailCodes.PLATFORM_TOKEN_INVALID, reason: "platform-token-invalid" },
      },
    });
    expect(rateLimit.recordFailure).toHaveBeenCalledTimes(1);

    const threwRes = await resolvePlatformTokenConnect({
      auth: { platformToken: EXCHANGED_JWT },
      deviceId: undefined,
      role: "operator",
      scopes: [],
      verifier: undefined,
      platformCallerChecker: {
        check: async () => {
          throw new Error(`secret-leak ${EXCHANGED_JWT}`);
        },
      },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(threwRes).toMatchObject({
      kind: "software-refused",
      reason: "access-unavailable",
      error: { code: ErrorCodes.UNAVAILABLE, retryable: true, retryAfterMs: 5_000 },
    });
    expect(JSON.stringify(threwRes)).not.toContain(EXCHANGED_JWT);
    expect(JSON.stringify(threwRes)).not.toContain("secret-leak");
  });
});

describe("WebSocket per-frame re-check, Manage refusal, expiry, and attribution/operator guards", () => {
  it("re-checks every method frame without caching, enforces mid-connection deny/503, and refuses Manage/no-tier before calling checker", async () => {
    const calls: PlatformCallerCheckInput[] = [];
    let nextResult: PlatformCallerCheckResult = {
      outcome: "allow",
      actor: "product:fold",
      expiresAtMs: Date.now() + 300_000,
    };
    const checker: PlatformCallerChecker = {
      check: async (input) => {
        calls.push(input);
        return nextResult;
      },
    };
    const client = makeSoftwareClient({ checker });
    const handlerRan = vi.fn();
    const extraHandlers: GatewayRequestHandlers = {
      health: ({ respond }) => {
        handlerRan("health");
        respond(true, { ok: true });
      },
      "chat.send": ({ respond }) => {
        handlerRan("chat.send");
        respond(true, { sent: true });
      },
      "config.patch": ({ respond }) => {
        handlerRan("config.patch");
        respond(true, {});
      },
      "exec.approval.resolve": ({ respond }) => {
        handlerRan("exec.approval.resolve");
        respond(true, {});
      },
      "device.pair.approve": ({ respond }) => {
        handlerRan("device.pair.approve");
        respond(true, {});
      },
      "custom.unclassified.method": ({ respond }) => {
        handlerRan("custom.unclassified.method");
        respond(true, {});
      },
    };
    const context = {
      logGateway: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      chatAbortControllers: new Map(),
    } as unknown as GatewayRequestContext;

    const invoke = async (method: string) => {
      let reply: { ok: boolean; payload?: unknown; error?: ErrorShape } | undefined;
      await handleGatewayRequest({
        req: { type: "req", id: `req-${method}`, method, params: {} },
        client,
        isWebchatConnect: () => false,
        extraHandlers,
        context,
        respond: (ok, payload, error) => {
          reply = { ok, payload, error };
        },
      });
      return reply;
    };

    // 1. Read method allowed.
    expect(await invoke("health")).toMatchObject({ ok: true });
    expect(calls.at(-1)).toEqual({ token: EXCHANGED_JWT, transport: "ws", method: "health", tier: "read" });

    // 2. Write method refused with view-only (re-checked at write tier).
    nextResult = {
      outcome: "refuse",
      code: "view-only",
      message: "This software may see this installation but has not been given Use.",
    };
    expect(await invoke("chat.send")).toMatchObject({
      ok: false,
      error: { details: { code: "view-only" }, retryable: false },
    });
    expect(calls.at(-1)).toEqual({ token: EXCHANGED_JWT, transport: "ws", method: "chat.send", tier: "write" });
    expect(handlerRan).not.toHaveBeenCalledWith("chat.send");

    // 3. Access revoked mid-connection -> next read frame is refused immediately (no cached yes).
    nextResult = {
      outcome: "refuse",
      code: "no-access",
      message: "This software has not been given View on this installation.",
    };
    expect(await invoke("health")).toMatchObject({
      ok: false,
      error: { details: { code: "no-access" }, retryable: false },
    });

    // 4. Platform unavailable mid-connection -> retryable access-unavailable with retryAfterMs.
    nextResult = { outcome: "unavailable", retryAfterMs: 7_500 };
    expect(await invoke("health")).toMatchObject({
      ok: false,
      error: {
        code: ErrorCodes.UNAVAILABLE,
        retryable: true,
        retryAfterMs: 7_500,
        details: { code: "access-unavailable", reason: "access-unavailable" },
      },
    });

    // 5. Manage families (admin, approvals, pairing) and unclassified method refused BEFORE checker is called.
    const callsBeforeManage = calls.length;
    nextResult = { outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 };
    for (const manageMethod of [
      "config.patch",
      "exec.approval.resolve",
      "device.pair.approve",
      "custom.unclassified.method",
    ]) {
      const reply = await invoke(manageMethod);
      expect(reply).toMatchObject({
        ok: false,
        error: {
          code: ErrorCodes.INVALID_REQUEST,
          retryable: false,
          details: { code: "manage-is-a-persons", reason: "manage-is-a-persons" },
        },
      });
      expect(handlerRan).not.toHaveBeenCalledWith(manageMethod);
    }
    expect(calls.length).toBe(callsBeforeManage);

    client.internal?.platformCaller?.end();
  });

  it("attributes the software actor in connectionUser and refuses isOperatorChatConnection and isOperatorCaller even with a chat-UI client id", () => {
    const checker: PlatformCallerChecker = {
      check: async () => ({ outcome: "allow", actor: "instance:inst-b", expiresAtMs: Date.now() + 300_000 }),
    };
    const chatUiSpoofClient = makeSoftwareClient({
      checker,
      actor: "instance:inst-b",
      clientId: "webchat-ui",
      clientMode: "webchat",
    });

    expect(connectionUser(chatUiSpoofClient)).toEqual({
      id: "instance:inst-b",
      username: "instance:inst-b",
      role: "software",
      createdAt: "",
      isSeedUser: false,
    });
    expect(isOperatorChatConnection(chatUiSpoofClient)).toBe(false);
    expect(isOperatorCaller(chatUiSpoofClient)).toBe(false);

    // Raw token is held only inside a closure and never exposed as a property.
    expect(JSON.stringify(chatUiSpoofClient.internal?.platformCaller)).not.toContain(EXCHANGED_JWT);
    chatUiSpoofClient.internal?.platformCaller?.end();
  });

  it("fires onExpired at exp + clock skew and wipes the closed-over token", async () => {
    vi.useFakeTimers();
    const startMs = 1_800_000_000_000;
    vi.setSystemTime(startMs);
    const onExpired = vi.fn();
    const checkerCheck = vi.fn(async () => ({
      outcome: "allow" as const,
      actor: "product:fold",
      expiresAtMs: startMs + 60_000,
    }));
    const conn = openPlatformCallerConnection({
      actor: "product:fold",
      expiresAtMs: startMs + 60_000,
      token: EXCHANGED_JWT,
      checker: { check: checkerCheck },
      onExpired,
      now: () => Date.now(),
    });

    vi.advanceTimersByTime(60_000 + PLATFORM_TOKEN_CLOCK_SKEW_SECONDS * 1000 - 1);
    expect(onExpired).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onExpired).toHaveBeenCalledTimes(1);

    const afterExpiry = await conn.checkMethod("health");
    expect(afterExpiry.ok).toBe(false);
    expect(checkerCheck).not.toHaveBeenCalled();
  });
});

describe("HTTP bearer seam: classified tiers, 503 Retry-After, no-tier and plugin-route 403", () => {
  it("keeps refusing exchanged JWTs as 401 when no checker is registered (self-hosted)", async () => {
    const req = makeReq({ method: "GET", url: "/v1/models", token: EXCHANGED_JWT });
    const sink = makeRes();
    const ok = await authorizeGatewayBearerRequestOrReply({
      req,
      res: sink.res,
      auth: GATEWAY_AUTH,
      platformCallerScope: READ_SCOPE,
      platformCallerRoute: "GET /v1/models",
    });
    expect(ok).toBe(false);
    expect(sink.getStatus()).toBe(401);
  });

  it("reaches the checker on read/write HTTP routes, enforces 401/403/500/503+Retry-After, and never burns shared-secret rate limits on valid software tokens", async () => {
    const calls: PlatformCallerCheckInput[] = [];
    let answer: PlatformCallerCheckResult = {
      outcome: "allow",
      actor: "product:fold",
      expiresAtMs: Date.now() + 300_000,
    };
    const reg = registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async (input) => {
        calls.push(input);
        return answer;
      },
    });
    expect(reg.ok).toBe(true);

    // 1. Read route GET /v1/models reaches checker with tier "read".
    const modelsReq = makeReq({ method: "GET", url: "/v1/models", token: EXCHANGED_JWT });
    const modelsRes = makeRes();
    const modelsHandled = await handleOpenAiModelsHttpRequest(modelsReq, modelsRes.res, {
      auth: GATEWAY_AUTH,
      cfg: {},
    });
    expect(modelsHandled).toBe(true);
    expect(modelsRes.getStatus()).toBe(200);
    expect(calls.at(-1)).toEqual({
      token: EXCHANGED_JWT,
      transport: "http",
      route: "GET /v1/models",
      tier: "read",
    });

    // 2. Write route denied when View-only -> 403 view-only.
    answer = {
      outcome: "refuse",
      code: "view-only",
      message: "This software may see this installation but has not been given Use.",
    };
    const writeSink = makeRes();
    expect(
      await authorizeGatewayBearerRequestOrReply({
        req: makeReq({ method: "POST", url: "/v1/responses", token: EXCHANGED_JWT }),
        res: writeSink.res,
        auth: GATEWAY_AUTH,
        platformCallerScope: WRITE_SCOPE,
        platformCallerRoute: "POST /v1/responses",
      }),
    ).toBe(false);
    expect(writeSink.getStatus()).toBe(403);
    expect(writeSink.getJson()).toMatchObject({ error: { code: "view-only" } });
    expect(writeSink.getBody()).not.toContain(EXCHANGED_JWT);

    // 3. Unavailable -> 503 access-unavailable with Retry-After whole seconds.
    answer = { outcome: "unavailable", retryAfterMs: 3_200 };
    const unavailSink = makeRes();
    expect(
      await authorizeGatewayBearerRequestOrReply({
        req: makeReq({ method: "GET", url: "/v1/models", token: EXCHANGED_JWT }),
        res: unavailSink.res,
        auth: GATEWAY_AUTH,
        platformCallerScope: READ_SCOPE,
        platformCallerRoute: "GET /v1/models",
      }),
    ).toBe(false);
    expect(unavailSink.getStatus()).toBe(503);
    expect(unavailSink.headers.get("retry-after")).toBe("4");
    expect(unavailSink.getJson()).toMatchObject({ error: { code: "access-unavailable" } });

    // 4. Invalid token -> 401 invalid_token.
    answer = {
      outcome: "refuse",
      code: "invalid_token",
      message: "This platform token isn't valid for this installation.",
    };
    const invalidSink = makeRes();
    expect(
      await authorizeGatewayBearerRequestOrReply({
        req: makeReq({ method: "GET", url: "/v1/models", token: EXCHANGED_JWT }),
        res: invalidSink.res,
        auth: GATEWAY_AUTH,
        platformCallerScope: READ_SCOPE,
        platformCallerRoute: "GET /v1/models",
      }),
    ).toBe(false);
    expect(invalidSink.getStatus()).toBe(401);
    expect(invalidSink.getJson()).toMatchObject({ error: { code: "invalid_token" } });

    // 5. SDK rejected (check-failed) -> 500 check-failed.
    answer = { outcome: "refuse", code: "check-failed", message: "The access check could not be made." };
    const rejectedSink = makeRes();
    expect(
      await authorizeGatewayBearerRequestOrReply({
        req: makeReq({ method: "GET", url: "/v1/models", token: EXCHANGED_JWT }),
        res: rejectedSink.res,
        auth: GATEWAY_AUTH,
        platformCallerScope: READ_SCOPE,
        platformCallerRoute: "GET /v1/models",
      }),
    ).toBe(false);
    expect(rejectedSink.getStatus()).toBe(500);
    expect(rejectedSink.getJson()).toMatchObject({ error: { code: "check-failed" } });

    // 6. Valid software requests never burn shared-secret rate-limit slots.
    answer = { outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 };
    const limiter = createAuthRateLimiter({ maxAttempts: 3, windowMs: 60_000, lockoutMs: 60_000 });
    for (let i = 0; i < 6; i += 1) {
      const authResult = await authorizeHttpGatewayConnect({
        auth: GATEWAY_AUTH,
        connectAuth: { token: EXCHANGED_JWT, password: EXCHANGED_JWT },
        req: makeReq({ method: "GET", url: "/v1/models", token: EXCHANGED_JWT }),
        rateLimiter: limiter,
        platformCallerScope: READ_SCOPE,
        platformCallerRoute: "GET /v1/models",
      });
      expect(authResult).toEqual({ ok: true, method: "platform-caller", user: "product:fold" });
    }
    limiter.dispose();
  });

  it("refuses a no-tier route (/platform/public-url) and a plugin route with 403 manage-is-a-persons BEFORE calling the checker", async () => {
    const checkerCheck = vi.fn(async () => ({
      outcome: "allow" as const,
      actor: "product:fold",
      expiresAtMs: Date.now() + 300_000,
    }));
    registerPlatformCallerCheckerFor("player-one-cloud", { check: checkerCheck });

    // 1. No-tier route: POST /platform/public-url.
    const publicUrlSink = makeRes();
    const handled = await handlePublicUrlHttpRequest(
      makeReq({ method: "POST", url: "/platform/public-url", token: EXCHANGED_JWT }),
      publicUrlSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(handled).toBe(true);
    expect(publicUrlSink.getStatus()).toBe(403);
    expect(publicUrlSink.getJson()).toMatchObject({ error: { code: "manage-is-a-persons" } });
    expect(publicUrlSink.getBody()).not.toContain(EXCHANGED_JWT);

    // 2. Plugin route: enforcePluginRouteGatewayAuth (unclassified).
    const pluginSink = makeRes();
    const pluginOk = await enforcePluginRouteGatewayAuth({
      req: makeReq({ method: "POST", url: "/api/custom-plugin/action", token: EXCHANGED_JWT }),
      res: pluginSink.res,
      auth: GATEWAY_AUTH,
      trustedProxies: [],
      allowRealIpFallback: false,
    });
    expect(pluginOk).toBe(false);
    expect(pluginSink.getStatus()).toBe(403);
    expect(pluginSink.getJson()).toMatchObject({ error: { code: "manage-is-a-persons" } });

    // Checker was NEVER called for either route.
    expect(checkerCheck).not.toHaveBeenCalled();

    // 3. Non-JWT wrong gateway secret on a no-tier route still answers 401 Unauthorized.
    const wrongSecretSink = makeRes();
    await handlePublicUrlHttpRequest(
      makeReq({ method: "POST", url: "/platform/public-url", token: "wrong-plain-secret" }), // secret-scan-ok: inert fixture
      wrongSecretSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(wrongSecretSink.getStatus()).toBe(401);
    expect(checkerCheck).not.toHaveBeenCalled();
  });

  it("never hands a device-shaped platform JWT (device_id or client_id: sidekick) to the software checker on WS or HTTP", async () => {
    const checkerCheck = vi.fn(async () => ({
      outcome: "allow" as const,
      actor: "product:fold",
      expiresAtMs: Date.now() + 300_000,
    }));
    registerPlatformCallerCheckerFor("player-one-cloud", { check: checkerCheck });

    const encodePart = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const deviceIdJwt = `${encodePart({ alg: "RS256" })}.${encodePart({
      // secret-scan-ok: inert fixture
      sub: "user:person-1",
      device_id: "plat-dev-1",
      client_id: "sidekick",
    })}.c2lnbmF0dXJl`; // secret-scan-ok: inert fixture
    const sidekickOnlyJwt = `${encodePart({ alg: "RS256" })}.${encodePart({
      // secret-scan-ok: inert fixture
      sub: "user:person-1",
      client_id: "sidekick",
    })}.c2lnbmF0dXJl`; // secret-scan-ok: inert fixture

    // 1. WS connect with device block where device verifier says invalid -> refused on device path, checker never called.
    const wsInvalid = await resolvePlatformTokenConnect({
      auth: { platformToken: deviceIdJwt },
      deviceId: "arc-dev-1",
      role: "operator",
      scopes: [READ_SCOPE],
      verifier: { verifyPlatformToken: async () => ({ ok: false, reason: "invalid", detail: "bad-sig" }) },
      platformCallerChecker: { check: checkerCheck },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(wsInvalid).toEqual({ kind: "refused", reason: "invalid", detail: "bad-sig" });

    // 2. WS connect without a device block presenting a device-shaped JWT -> refused no-device, checker never called.
    const wsNoDevice = await resolvePlatformTokenConnect({
      auth: { platformToken: sidekickOnlyJwt }, // secret-scan-ok: inert fixture
      deviceId: undefined,
      role: "operator",
      scopes: [READ_SCOPE],
      verifier: { verifyPlatformToken: async () => ({ ok: false, reason: "invalid", detail: "bad-sig" }) },
      platformCallerChecker: { check: checkerCheck },
      isPlatformDeviceRevoked: async () => false,
      platformDeviceRecord: async () => null,
    });
    expect(wsNoDevice).toEqual({ kind: "refused", reason: "no-device" });

    // 3. HTTP bearer presenting a device-shaped JWT -> fails normal shared-secret auth (401), checker never called.
    const httpRes = await authorizeHttpGatewayConnect({
      auth: GATEWAY_AUTH,
      connectAuth: { token: deviceIdJwt },
      req: makeReq({ method: "GET", url: "/v1/models", token: deviceIdJwt }),
      platformCallerScope: READ_SCOPE,
      platformCallerRoute: "GET /v1/models",
    });
    expect(httpRes.ok).toBe(false);
    expect(httpRes.reason).toBe("token_mismatch");
    expect(checkerCheck).not.toHaveBeenCalled();
  });

  it("refuses device-bound push.*, node.invoke/enqueue, node-role, and exec.approval.* methods by name before the checker while keeping ui.cards.* and surface.presence", async () => {
    const checkerCheck = vi.fn(async () => ({
      outcome: "allow" as const,
      actor: "product:fold",
      expiresAtMs: Date.now() + 300_000,
    }));
    const conn = openPlatformCallerConnection({
      actor: "product:fold",
      expiresAtMs: Date.now() + 300_000,
      token: EXCHANGED_JWT,
      checker: { check: checkerCheck },
      onExpired: vi.fn(),
    });
    try {
      const refusedMethods = [...PLATFORM_CALLER_REFUSED_METHODS, "exec.approval.customFutureMethod"];
      for (const method of refusedMethods) {
        expect(isPlatformCallerRefusedMethod(method), method).toBe(true);
        expect(resolvePlatformCallerMethodTier(method), method).toBeNull();
        const res = await conn.checkMethod(method);
        expect(res.ok, method).toBe(false);
        if (!res.ok) {
          expect(res.error.details, method).toMatchObject({ code: "manage-is-a-persons" });
        }
      }
      expect(checkerCheck).not.toHaveBeenCalled();

      expect(resolvePlatformCallerMethodTier("ui.cards.get")).toBe("read");
      expect(resolvePlatformCallerMethodTier("ui.cards.list")).toBe("read");
      expect(resolvePlatformCallerMethodTier("chat.send")).toBe("write");
      expect(resolvePlatformCallerMethodTier("surface.presence")).toBeNull();
    } finally {
      conn.end();
    }
  });
});
