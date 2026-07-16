import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createEasyAuthHttpHandler, type EasyAuthHttpHandler } from "./easy-auth-http.js";
import { createEasyAuthService, type EasyAuthService } from "./easy-auth-service.js";

type TestResponse = {
  claimed: boolean;
  status: number;
  headers: Record<string, string>;
  body: string;
};

async function createService(
  bootstrapIssuer: () => Promise<string | null> = async () => "bootstrap-token",
): Promise<EasyAuthService> {
  return await createEasyAuthService({
    seedUsername: "admin",
    seedPassword: "admin-password",
    gatewayUrl: "wss://gateway.example.test",
    bootstrapIssuer,
  });
}

async function dispatch(
  handler: EasyAuthHttpHandler,
  params: {
    method?: string;
    path: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  },
): Promise<TestResponse> {
  const rawBody = params.rawBody ?? (params.body === undefined ? "" : JSON.stringify(params.body));
  const headers: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(params.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  if (rawBody.length > 0 && headers["content-length"] === undefined) {
    headers["content-length"] = String(Buffer.byteLength(rawBody));
  }

  const req = Readable.from(rawBody.length > 0 ? [Buffer.from(rawBody)] : []) as IncomingMessage;
  req.method = params.method ?? "GET";
  req.url = params.path;
  req.headers = headers;

  const responseHeaders: Record<string, string> = {};
  let responseBody = "";
  let ended = false;
  const res = {
    statusCode: 200,
    get headersSent() {
      return ended;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined && chunk !== null) {
        responseBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
      ended = true;
      return this;
    },
  } as unknown as ServerResponse;

  const claimed = await handler(req, res);
  return {
    claimed,
    status: res.statusCode,
    headers: responseHeaders,
    body: responseBody,
  };
}

function parseJson(response: TestResponse): unknown {
  return JSON.parse(response.body) as unknown;
}

describe("easy auth HTTP handler", () => {
  it("probes the gateway and supports login, refresh, logout, and device revoke", async () => {
    const service = await createService(async () => {
      throw new Error("bootstrap unavailable");
    });
    const handler = createEasyAuthHttpHandler({ service, gatewayProbe: async () => false });

    const probe = await dispatch(handler, { path: "/api/auth/gateway-status" });
    expect(probe.status).toBe(200);
    expect(parseJson(probe)).toEqual({ gatewayReachable: false });

    const emptyLogin = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: {},
    });
    expect(emptyLogin.status).toBe(401);

    const login = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin", password: "admin-password", deviceId: "browser" },
    });
    expect(login.status).toBe(200);
    const loginBody = parseJson(login) as { token: string; bootstrapToken: string | null };
    expect(loginBody.bootstrapToken).toBeNull();

    const me = await dispatch(handler, {
      path: "/api/auth/me",
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(parseJson(me)).toEqual({ id: "seed-user", username: "admin", role: "admin" });

    const refresh = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/refresh",
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(refresh.status).toBe(200);
    const refreshBody = parseJson(refresh) as { token: string; bootstrapToken: string | null };
    expect(refreshBody.token).not.toBe(loginBody.token);
    expect(refreshBody.bootstrapToken).toBeNull();
    expect(
      (
        await dispatch(handler, {
          path: "/api/auth/me",
          headers: { authorization: `Bearer ${loginBody.token}` },
        })
      ).status,
    ).toBe(401);

    const logout = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { authorization: `Bearer ${refreshBody.token}` },
    });
    expect(logout.status).toBe(200);
    expect(parseJson(logout)).toEqual({ message: "Logged out" });

    const operator = await service.login("admin", "admin-password", "operator");
    const target = await service.login("admin", "admin-password", "target-device");
    const revoke = await dispatch(handler, {
      method: "POST",
      path: "/api/devices/target-device/revoke",
      headers: { authorization: `Bearer ${operator!.token}` },
    });
    expect(revoke.status).toBe(200);
    expect(parseJson(revoke)).toEqual({ revoked: true });
    expect(service.validateToken(target!.token)).toBeNull();
  });

  it("handles CORS preflight, bounds JSON, and does not claim other probes", async () => {
    const service = await createService();
    const handler = createEasyAuthHttpHandler({ service, maxJsonBodyBytes: 16 });
    const preflight = await dispatch(handler, {
      method: "OPTIONS",
      path: "/api/auth/login",
      headers: {
        origin: "https://ui.example.test",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("*");
    expect(preflight.headers["access-control-allow-methods"]).toBe("POST");
    expect(preflight.headers["access-control-allow-headers"]).toBe("authorization, content-type");

    const oversized = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      rawBody: JSON.stringify({ username: "admin", password: "far-too-long" }),
    });
    expect(oversized.status).toBe(413);
    expect(parseJson(oversized)).toEqual({ error: "Payload too large" });

    expect((await dispatch(handler, { path: "/healthz" })).claimed).toBe(false);
    expect((await dispatch(handler, { path: "/internal/health" })).claimed).toBe(false);
  });

  it("preserves user CRUD authorization and response statuses", async () => {
    const service = await createService();
    const member = await service.createUser("member", "member-password", "user");
    const adminSession = await service.login("admin", "admin-password", "admin-device");
    const memberSession = await service.login("member", "member-password", "member-device");
    const handler = createEasyAuthHttpHandler({ service });

    const forbidden = await dispatch(handler, {
      path: "/api/users",
      headers: { authorization: `Bearer ${memberSession!.token}` },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toBe("");

    const list = await dispatch(handler, {
      path: "/api/users",
      headers: { authorization: `Bearer ${adminSession!.token}` },
    });
    expect(list.status).toBe(200);
    expect(parseJson(list)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "seed-user", isSeedUser: true }),
        expect.objectContaining({ id: member!.id, isSeedUser: false }),
      ]),
    );

    const duplicate = await dispatch(handler, {
      method: "POST",
      path: "/api/users",
      headers: { authorization: `Bearer ${adminSession!.token}` },
      body: { username: "MEMBER", password: "another-password" },
    });
    expect(duplicate.status).toBe(409);
    expect(parseJson(duplicate)).toEqual({ error: "Username exists" });

    const create = await dispatch(handler, {
      method: "POST",
      path: "/api/users",
      headers: { authorization: `Bearer ${adminSession!.token}` },
      body: { username: "second-user", password: "second-password" },
    });
    expect(create.status).toBe(201);
    const created = parseJson(create) as { id: string };
    expect(create.headers.location).toBe(`/users/${created.id}`);

    const update = await dispatch(handler, {
      method: "PUT",
      path: `/api/users/${created.id}`,
      headers: { authorization: `Bearer ${adminSession!.token}` },
      body: { role: "admin" },
    });
    expect(update.status).toBe(200);
    expect(parseJson(update)).toEqual(
      expect.objectContaining({ id: created.id, username: "second-user", role: "admin" }),
    );

    expect(
      (
        await dispatch(handler, {
          path: "/api/users/missing",
          headers: { authorization: `Bearer ${adminSession!.token}` },
        })
      ).status,
    ).toBe(404);
    const seedDelete = await dispatch(handler, {
      method: "DELETE",
      path: "/api/users/seed-user",
      headers: { authorization: `Bearer ${adminSession!.token}` },
    });
    expect(seedDelete.status).toBe(400);
    expect(parseJson(seedDelete)).toEqual({ error: "Cannot delete" });

    const deleted = await dispatch(handler, {
      method: "DELETE",
      path: `/api/users/${created.id}`,
      headers: { authorization: `Bearer ${adminSession!.token}` },
    });
    expect(deleted.status).toBe(204);
    expect(deleted.body).toBe("");
  });

  it("guards internal routes while keeping public routes live without a secret", async () => {
    const service = await createService();
    const session = await service.login("admin", "admin-password", "internal-test");
    const publicHandler = createEasyAuthHttpHandler({ service });
    expect(
      (
        await dispatch(publicHandler, {
          path: "/internal/health",
          headers: { "x-internal-secret": "internal-secret" },
        })
      ).claimed,
    ).toBe(false);

    const noSecretHandler = createEasyAuthHttpHandler({
      service,
      allowInternal: true,
      readinessReader: async () => ({ status: "ready", elapsedMs: 1 }),
    });
    expect((await dispatch(noSecretHandler, { path: "/internal/health" })).status).toBe(401);
    expect((await dispatch(noSecretHandler, { path: "/health" })).status).toBe(200);
    expect((await dispatch(noSecretHandler, { path: "/api/auth/gateway-status" })).status).toBe(
      200,
    );

    const handler = createEasyAuthHttpHandler({
      service,
      allowInternal: true,
      internalSecret: "internal-secret",
      now: () => new Date("2026-07-16T12:00:00.000Z"),
    });
    expect((await dispatch(handler, { path: "/internal/health" })).status).toBe(401);
    expect(
      (
        await dispatch(handler, {
          path: "/internal/health",
          headers: { "x-internal-secret": "wrong" },
        })
      ).status,
    ).toBe(401);

    const validated = await dispatch(handler, {
      method: "POST",
      path: "/internal/validate-token",
      headers: { "x-internal-secret": "internal-secret" },
      body: { token: session!.token },
    });
    expect(parseJson(validated)).toEqual({
      valid: true,
      userId: "seed-user",
      username: "admin",
      role: "admin",
    });

    const invalid = await dispatch(handler, {
      method: "POST",
      path: "/internal/validate-token",
      headers: { "x-internal-secret": "internal-secret" },
      body: { token: "invalid" },
    });
    expect(parseJson(invalid)).toEqual({ valid: false });

    const user = await dispatch(handler, {
      path: "/internal/user/seed-user",
      headers: { "x-internal-secret": "internal-secret" },
    });
    expect(parseJson(user)).toEqual({ userId: "seed-user", username: "admin", role: "admin" });

    const health = await dispatch(handler, {
      path: "/internal/health",
      headers: { "x-internal-secret": "internal-secret" },
    });
    expect(parseJson(health)).toEqual({
      status: "healthy",
      timestamp: "2026-07-16T12:00:00.000Z",
    });
  });

  it("maps ready, starting, and failed gateway warmup health", async () => {
    const service = await createService();
    let warmup: unknown = { status: "ready", elapsedMs: 1234 };
    const handler = createEasyAuthHttpHandler({
      service,
      readinessReader: async () => warmup,
      now: () => new Date("2026-07-16T12:00:00.000Z"),
    });

    const ready = await dispatch(handler, { path: "/health" });
    expect(ready.status).toBe(200);
    expect(parseJson(ready)).toEqual({
      ready: true,
      status: "healthy",
      gateway: "ready",
      warmup: "ready",
      elapsedMs: 1234,
      timestamp: "2026-07-16T12:00:00.000Z",
    });

    warmup = null;
    const starting = await dispatch(handler, { path: "/health" });
    expect(starting.status).toBe(503);
    expect(parseJson(starting)).toEqual({
      ready: false,
      status: "starting",
      gateway: "warming up",
      warmup: "starting",
      elapsedMs: null,
      timestamp: "2026-07-16T12:00:00.000Z",
    });

    warmup = { status: "failed", error: "warmup failed", elapsedMs: 42 };
    const failed = await dispatch(handler, { path: "/health" });
    expect(failed.status).toBe(503);
    expect(parseJson(failed)).toEqual({
      ready: false,
      status: "unhealthy",
      gateway: "warm-up failed",
      warmup: "failed",
      error: "warmup failed",
      elapsedMs: 42,
      timestamp: "2026-07-16T12:00:00.000Z",
    });
  });
});
