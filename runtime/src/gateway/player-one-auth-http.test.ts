import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_ROLE_MAX_LENGTH, AUTH_USERNAME_MAX_LENGTH } from "../infra/auth-users.js";
import { resolveCanonicalGatewayDeviceIdentity } from "../infra/canonical-gateway-device.js";
import { verifyDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import { deriveCodeChallenge } from "../infra/device-code.js";
import {
  approveDevicePairing,
  markDevicePairingConnected,
  removePairedDevice,
  requestDevicePairing,
  revokeDeviceToken,
} from "../infra/device-pairing.js";
import { __testing as gitCommitTesting } from "../infra/git-commit.js";
import { SIDEKICK_EXTENSION_IDS } from "../infra/sidekick-extension-ids.js";
import { getPlayerOneBuildInfo, resolvePlayerOneBuildInfo, UNSTAMPED_COMMIT } from "../platform/build-info.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { resolveRuntimeServiceVersion, resolveVersionFromModuleUrl } from "../version.js";
import {
  OTHER_DEVICES_NOT_SIGNED_OUT_ERROR,
  USERS_NOT_SAVED_ERROR,
  createPlayerOneAuthHttpHandler,
  type PlayerOneAuthHttpHandler,
} from "./player-one-auth-http.js";
import {
  createDeviceExchangeThrottle,
  createLoginThrottle,
  resolveLoginClient,
  type LoginThrottleMode,
} from "./player-one-auth-login-throttle.js";
import {
  PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES,
  PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS,
  PLAYER_ONE_OIDC_COMPLETION_TTL_MS,
  PLAYER_ONE_OIDC_PENDING_MAX,
  createPlayerOneAuthService,
  type PlayerOneAuthService,
} from "./player-one-auth-service.js";
import {
  PLAYER_ONE_OIDC_UNAVAILABLE_REASONS,
  PlayerOneOidcError,
  type PlayerOneOidcClient,
  type PlayerOneOidcStatus,
} from "./player-one-oidc.js";

const logInfoSpy = vi.hoisted(() => vi.fn());
const logWarnSpy = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logInfo: logInfoSpy,
  logWarn: logWarnSpy,
}));

// The claim's plan check (A-1201-11) is its own module's to test (agents/providers/player-one-plans.test.ts); here
// only that a platform sign-in asks for it.
const plans = vi.hoisted(() => ({ runClaimPlayerOnePlanCheck: vi.fn(async () => ({ status: "no-source" as const })) }));
vi.mock("../agents/providers/player-one-plans.js", () => plans);

type TestResponse = {
  claimed: boolean;
  status: number;
  headers: Record<string, string>;
  body: string;
};

async function createService(
  bootstrapIssuer: () => Promise<string | null> = async () => "bootstrap-token",
): Promise<PlayerOneAuthService> {
  return await createPlayerOneAuthService({
    seedUsername: "admin",
    seedPassword: "admin-password",
    gatewayUrl: "wss://gateway.example.test",
    bootstrapIssuer,
  });
}

async function dispatch(
  handler: PlayerOneAuthHttpHandler,
  params: {
    method?: string;
    path: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
    /** The socket's peer address, as a real request carries it. */
    remoteAddress?: string;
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
  if (params.remoteAddress) {
    Object.defineProperty(req, "socket", { value: { remoteAddress: params.remoteAddress } });
  }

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
        responseBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : textFromUnknown(chunk);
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

describe("Player One auth HTTP handler", () => {
  it("probes the gateway and supports login, refresh, logout, and device revoke", async () => {
    const service = await createService(async () => {
      throw new Error("bootstrap unavailable");
    });
    const handler = createPlayerOneAuthHttpHandler({ service, gatewayProbe: async () => false });

    const probe = await dispatch(handler, { path: "/api/auth/gateway-status" });
    expect(probe.status).toBe(200);
    expect(parseJson(probe)).toEqual({
      gatewayReachable: false,
      gatewayUrl: service.gatewayUrl,
      // What may sign in from a signed-in browser: a phone app reads this before it offers that path.
      signIn: {
        methods: ["password"],
        deviceCode: {
          platforms: ["windows", "macos", "linux", "browser", "ios", "android"],
          appRedirects: ["dev.1p.sidekick:/connect", "https://1p.dev/sidekick-app/connect"],
        },
      },
    });
    expect(typeof service.gatewayUrl).toBe("string");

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
    const loginBody = parseJson(login) as { token: string; bootstrapToken: string | null; expiresInMs: number };
    expect(loginBody.bootstrapToken).toBeNull();
    // The browser renews its session from this, so it must be the service's own lifetime.
    expect(loginBody.expiresInMs).toBe(service.sessionLifetimeMs);
    expect(service.sessionLifetimeMs).toBe(PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS);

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
    const refreshBody = parseJson(refresh) as { token: string; bootstrapToken: string | null; expiresInMs: number };
    expect(refreshBody.token).not.toBe(loginBody.token);
    expect(refreshBody.bootstrapToken).toBeNull();
    expect(refreshBody.expiresInMs).toBe(PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS);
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

  it("issues the requested bootstrap profile on login and refresh and refuses any other role", async () => {
    const issued: Array<{ roles: readonly string[]; scopes: readonly string[] }> = [];
    const service = await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      gatewayUrl: "wss://gateway.example.test",
      bootstrapIssuer: async (params) => {
        issued.push({ roles: params.roles, scopes: params.scopes });
        return { token: `bootstrap-${params.roles.join("+")}`, expiresAtMs: 1 };
      },
    });
    const handler = createPlayerOneAuthHttpHandler({ service });

    const defaultLogin = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin", password: "admin-password", deviceId: "browser" },
    });
    expect(defaultLogin.status).toBe(200);
    expect(parseJson(defaultLogin)).toMatchObject({
      bootstrapToken: "bootstrap-operator",
      bootstrapRole: "operator",
    });
    expect(issued.at(-1)).toEqual({ roles: ["operator"], scopes: PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES });

    const nodeLogin = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin", password: "admin-password", deviceId: "sidekick", role: "node" },
    });
    expect(nodeLogin.status).toBe(200);
    const nodeLoginBody = parseJson(nodeLogin) as { token: string; bootstrapToken: string; bootstrapRole: string };
    expect(nodeLoginBody.bootstrapToken).toBe("bootstrap-node");
    expect(nodeLoginBody.bootstrapRole).toBe("node");
    expect(issued.at(-1)).toEqual({ roles: ["node"], scopes: [] });

    const nodeRefresh = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/refresh",
      body: { role: "node" },
      headers: { authorization: `Bearer ${nodeLoginBody.token}` },
    });
    expect(nodeRefresh.status).toBe(200);
    const nodeRefreshBody = parseJson(nodeRefresh) as { token: string; bootstrapRole: string };
    expect(nodeRefreshBody.bootstrapRole).toBe("node");
    expect(issued.at(-1)).toEqual({ roles: ["node"], scopes: [] });

    // The session token is per user and device, not per role, so the session a
    // node bootstrap came from may still refresh into an operator bootstrap.
    const operatorRefresh = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/refresh",
      headers: { authorization: `Bearer ${nodeRefreshBody.token}` },
    });
    expect(operatorRefresh.status).toBe(200);
    const operatorRefreshBody = parseJson(operatorRefresh) as { token: string; bootstrapRole: string };
    expect(operatorRefreshBody.bootstrapRole).toBe("operator");

    const liveToken = operatorRefreshBody.token;
    const issuedBeforeRejections = issued.length;
    for (const role of ["admin", "Node", "", null, 7, ["node"]]) {
      const rejectedLogin = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/login",
        body: { username: "admin", password: "admin-password", role },
      });
      expect(rejectedLogin.status, `login role ${JSON.stringify(role)}`).toBe(400);
      expect(parseJson(rejectedLogin)).toEqual({ error: "Invalid request" });

      const rejectedRefresh = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/refresh",
        body: { role },
        headers: { authorization: `Bearer ${liveToken}` },
      });
      expect(rejectedRefresh.status, `refresh role ${JSON.stringify(role)}`).toBe(400);
      expect(parseJson(rejectedRefresh)).toEqual({ error: "Invalid request" });
    }
    expect(issued.length).toBe(issuedBeforeRejections);
    // A refused role leaves the session alone: no bootstrap minted, no rotation.
    expect(service.validateToken(liveToken)?.username).toBe("admin");
  });

  it("handles CORS preflight, bounds JSON, and does not claim other probes", async () => {
    const service = await createService();
    const handler = createPlayerOneAuthHttpHandler({ service, maxJsonBodyBytes: 16 });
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
    const handler = createPlayerOneAuthHttpHandler({ service });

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

  // #1: users are kept in devices/auth-users.json now, so what the API takes
  // in has to be what that file brings back, and a removal has to be on disk
  // before the admin is told it happened.
  it("refuses a username or role the roster could not keep, and answers a delete once it is on disk", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-http-users-"));
    try {
      const service = await createPlayerOneAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password",
        gatewayUrl: "wss://gateway.example.test",
        bootstrapIssuer: async () => null,
        deviceBootstrapBaseDir: baseDir,
      });
      const admin = await service.login("admin", "admin-password", "admin-device");
      const handler = createPlayerOneAuthHttpHandler({ service });
      const headers = { authorization: `Bearer ${admin!.token}` };

      for (const body of [
        { username: "   ", password: "pw" },
        { username: "a".repeat(AUTH_USERNAME_MAX_LENGTH + 1), password: "pw" },
        { username: "fine", password: "pw", role: "" },
        { username: "fine", password: "pw", role: "r".repeat(AUTH_ROLE_MAX_LENGTH + 1) },
      ]) {
        const refused = await dispatch(handler, { method: "POST", path: "/api/users", headers, body });
        expect(refused.status, JSON.stringify(body).slice(0, 80)).toBe(400);
        expect(parseJson(refused)).toEqual({ error: "Invalid request" });
      }
      expect(service.getUserByUsername("fine")).toBeNull();

      const create = await dispatch(handler, {
        method: "POST",
        path: "/api/users",
        headers,
        body: { username: "member", password: "member-password" },
      });
      expect(create.status).toBe(201);
      const { id } = parseJson(create) as { id: string };
      const tooLong = await dispatch(handler, {
        method: "PUT",
        path: `/api/users/${id}`,
        headers,
        body: { role: "r".repeat(AUTH_ROLE_MAX_LENGTH + 1) },
      });
      expect(tooLong.status).toBe(400);
      // An empty role changes nothing, as it always has.
      const empty = await dispatch(handler, { method: "PUT", path: `/api/users/${id}`, headers, body: { role: "" } });
      expect(empty.status).toBe(200);
      expect(service.getUser(id)?.role).toBe("user");

      // The 204 waits for the roster write: held back here, the answer is too.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const whenPersisted = service.whenUsersPersisted.bind(service);
      vi.spyOn(service, "whenUsersPersisted").mockImplementation(async () => {
        await gate;
        return await whenPersisted();
      });
      let answered = false;
      const pending = dispatch(handler, { method: "DELETE", path: `/api/users/${id}`, headers }).then((response) => {
        answered = true;
        return response;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(answered).toBe(false);
      release();
      expect((await pending).status).toBe(204);
      const roster = JSON.parse(readFileSync(path.join(baseDir, "devices", "auth-users.json"), "utf8")) as {
        users: Array<{ id: string }>;
      };
      expect(roster.users.map((user) => user.id)).not.toContain(id);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("tells the admin when a user change could not be saved, and refuses a seed demotion or a platform user's password", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-http-users-"));
    try {
      const service = await createPlayerOneAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password",
        gatewayUrl: "wss://gateway.example.test",
        bootstrapIssuer: async () => null,
        deviceBootstrapBaseDir: baseDir,
      });
      const admin = await service.login("admin", "admin-password", "admin-device");
      const handler = createPlayerOneAuthHttpHandler({ service });
      const headers = { authorization: `Bearer ${admin!.token}` };

      // The seed user stays an administrator, so it stays the way back in.
      const demote = await dispatch(handler, {
        method: "PUT",
        path: "/api/users/seed-user",
        headers,
        body: { role: "user" },
      });
      expect(demote.status).toBe(400);
      expect(parseJson(demote)).toEqual({ error: "Cannot change" });
      expect(service.getUser("seed-user")?.role).toBe("admin");
      // A platform user, whose subject is a UUID like any password user's id, is never given a password.
      const sub = randomUUID();
      service.upsertPlatformUser({ sub, email: "ann@example.com" });
      const platformPassword = await dispatch(handler, {
        method: "PUT",
        path: `/api/users/${sub}`,
        headers,
        body: { password: "a-password-for-ann" }, // secret-scan-ok: inert fixture
      });
      expect(platformPassword.status).toBe(400);
      expect(parseJson(platformPassword)).toEqual({ error: "Cannot change" });
      expect(service.canVerifyPassword(sub)).toBe(false);
      const unknown = await dispatch(handler, {
        method: "PUT",
        path: `/api/users/${randomUUID()}`,
        headers,
        body: { role: "user" },
      });
      expect(unknown.status).toBe(404);

      const create = await dispatch(handler, {
        method: "POST",
        path: "/api/users",
        headers,
        body: { username: "member", password: "member-password" },
      });
      expect(create.status).toBe(201);
      const { id } = parseJson(create) as { id: string };

      // A folder where the roster wants a file: every write of it fails from here.
      const rosterFile = path.join(baseDir, "devices", "auth-users.json");
      rmSync(rosterFile);
      mkdirSync(rosterFile);
      writeFileSync(path.join(rosterFile, "keep"), "");
      for (const request of [
        { method: "POST", path: "/api/users", body: { username: "second", password: "second-password" } },
        { method: "PUT", path: `/api/users/${id}`, body: { password: "rotated-password" } },
        { method: "DELETE", path: `/api/users/${id}` },
      ]) {
        const answer = await dispatch(handler, { ...request, headers });
        expect(answer.status, request.method).toBe(503);
        expect(parseJson(answer), request.method).toEqual({ error: USERS_NOT_SAVED_ERROR });
      }
      // The 503 says the change was made and is not saved yet, never that it
      // is lost: it is in effect, so the same request again is refused, and a
      // later write saves it.
      expect(USERS_NOT_SAVED_ERROR).toContain("made but not saved yet");
      const again = await dispatch(handler, {
        method: "POST",
        path: "/api/users",
        headers,
        body: { username: "second", password: "second-password" },
      });
      expect(again.status).toBe(409);

      // Once the disk takes it again, the next write brings the file up to date.
      rmSync(rosterFile, { recursive: true });
      await service.login("admin", "admin-password", "admin-device-2");
      expect(await service.whenUsersPersisted()).toBe(true);
      const roster = JSON.parse(readFileSync(rosterFile, "utf8")) as { users: Array<{ username: string }> };
      expect(roster.users.map((user) => user.username)).toEqual(["second"]);
      await service.whenSessionsPersisted();
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("guards internal routes while keeping public routes live without a secret", async () => {
    const service = await createService();
    const session = await service.login("admin", "admin-password", "internal-test");
    const publicHandler = createPlayerOneAuthHttpHandler({ service });
    expect(
      (
        await dispatch(publicHandler, {
          path: "/internal/health",
          headers: { "x-internal-secret": "internal-secret" },
        })
      ).claimed,
    ).toBe(false);

    const noSecretHandler = createPlayerOneAuthHttpHandler({
      service,
      allowInternal: true,
      readinessReader: async () => ({ status: "ready", elapsedMs: 1 }),
    });
    expect((await dispatch(noSecretHandler, { path: "/internal/health" })).status).toBe(401);
    expect((await dispatch(noSecretHandler, { path: "/health" })).status).toBe(200);
    expect((await dispatch(noSecretHandler, { path: "/api/auth/gateway-status" })).status).toBe(200);

    const handler = createPlayerOneAuthHttpHandler({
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
    const handlerFor = (warmup: unknown) =>
      createPlayerOneAuthHttpHandler({
        service,
        readinessReader: async () => warmup,
        now: () => new Date("2026-07-16T12:00:00.000Z"),
        buildIdentity: () => ({ version: "0.3.195", commit: "c4665d9" }),
      });

    const ready = await dispatch(handlerFor({ status: "ready", elapsedMs: 1234 }), {
      path: "/health",
    });
    expect(ready.status).toBe(200);
    expect(parseJson(ready)).toEqual({
      ready: true,
      status: "healthy",
      gateway: "ready",
      warmup: "ready",
      elapsedMs: 1234,
      timestamp: "2026-07-16T12:00:00.000Z",
      version: "0.3.195",
      commit: "c4665d9",
    });

    const starting = await dispatch(handlerFor(null), { path: "/health" });
    expect(starting.status).toBe(503);
    expect(parseJson(starting)).toEqual({
      ready: false,
      status: "starting",
      gateway: "warming up",
      warmup: "starting",
      elapsedMs: null,
      timestamp: "2026-07-16T12:00:00.000Z",
      version: "0.3.195",
      commit: "c4665d9",
    });

    const failed = await dispatch(handlerFor({ status: "failed", error: "warmup failed", elapsedMs: 42 }), {
      path: "/health",
    });
    expect(failed.status).toBe(503);
    expect(parseJson(failed)).toEqual({
      ready: false,
      status: "unhealthy",
      gateway: "warm-up failed",
      warmup: "failed",
      error: "warmup failed",
      elapsedMs: 42,
      timestamp: "2026-07-16T12:00:00.000Z",
      version: "0.3.195",
      commit: "c4665d9",
    });
  });

  // The pins above inject a fake identity, which would let a broken default
  // pass unnoticed. This is the control: with nothing injected, /health must
  // report the running runtime's real version and commit.
  it("reports the running runtime's own version and commit by default", async () => {
    const service = await createService();
    const handler = createPlayerOneAuthHttpHandler({
      service,
      readinessReader: async () => ({ status: "ready", elapsedMs: 1 }),
    });

    const health = await dispatch(handler, { path: "/health" });
    expect(health.status).toBe(200);
    const body = parseJson(health) as { version?: unknown; commit?: unknown };
    expect(body.version).toBe(resolveRuntimeServiceVersion(process.env));
    expect(body.commit).toBe(getPlayerOneBuildInfo().commit);
    expect(typeof body.version).toBe("string");
    expect((body.version as string).length).toBeGreaterThan(0);
    expect(typeof body.commit).toBe("string");
    expect((body.commit as string).length).toBeGreaterThan(0);
  });

  it("reports the build's stamped sha on /health even after the git checkout moves ahead", async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), "player-one-health-commit-"));
    try {
      mkdirSync(path.join(repoRoot, "dist"), { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "built"],
        { cwd: repoRoot },
      );
      const builtSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const builtShort = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      const stampedVersion = `4.0.40-dev.202611262147.${builtShort}`;

      writeFileSync(
        path.join(repoRoot, "package.json"),
        `${JSON.stringify({ name: "player-one", version: stampedVersion }, null, 2)}\n`,
      );
      writeFileSync(
        path.join(repoRoot, "dist", "build-info.json"),
        `${JSON.stringify({ version: stampedVersion, commit: builtSha, builtAt: "2026-11-26T21:47:00.000Z" }, null, 2)}\n`,
      );

      // Move the checkout ahead of the build; /health must never report the moved HEAD.
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "pulled"],
        { cwd: repoRoot },
      );
      const movedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      expect(movedHead).not.toBe(builtSha);

      const moduleUrl = pathToFileURL(path.join(repoRoot, "dist", "gateway-cli-chunk.js")).href;
      const service = await createService();
      const handler = createPlayerOneAuthHttpHandler({
        service,
        readinessReader: async () => ({ status: "ready", elapsedMs: 1 }),
        buildIdentity: () => {
          const version = resolveVersionFromModuleUrl(moduleUrl) ?? "0.0.0";
          return { version, commit: resolvePlayerOneBuildInfo({ moduleUrl, version }).commit };
        },
      });

      const health = await dispatch(handler, { path: "/health" });
      expect(health.status).toBe(200);
      const body = parseJson(health) as { version: string; commit: string };
      expect(body.version).toBe(stampedVersion);
      expect(body.commit).toBe(builtSha);
      expect(body.commit.startsWith(builtShort)).toBe(true);
      expect(body.commit).not.toBe(movedHead);
      expect(body.commit.startsWith(movedHead.slice(0, 7))).toBe(false);

      // Even if dist/build-info.json is absent on a stamped build, /health still
      // must not fall back to the moved checkout's HEAD.
      rmSync(path.join(repoRoot, "dist", "build-info.json"));
      gitCommitTesting.clearCachedGitCommits();
      const withoutStamp = await dispatch(handler, { path: "/health" });
      expect(withoutStamp.status).toBe(200);
      const withoutStampBody = parseJson(withoutStamp) as { version: string; commit: string };
      expect(withoutStampBody.version).toBe(stampedVersion);
      expect(withoutStampBody.commit).toBe(UNSTAMPED_COMMIT);
      expect(withoutStampBody.commit).not.toBe(movedHead);
      expect(withoutStampBody.commit).not.toBe(movedHead.slice(0, 7));
    } finally {
      gitCommitTesting.clearCachedGitCommits();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("stops reading the warmup file once a terminal state is observed", async () => {
    const service = await createService();
    let reads = 0;
    let warmup: unknown = null;
    const handler = createPlayerOneAuthHttpHandler({
      service,
      readinessReader: async () => {
        reads += 1;
        if (warmup instanceof Error) {
          throw warmup;
        }
        return warmup;
      },
      now: () => new Date("2026-07-16T12:00:00.000Z"),
    });

    // Not yet terminal: every probe re-reads.
    expect((await dispatch(handler, { path: "/health" })).status).toBe(503);
    expect((await dispatch(handler, { path: "/health" })).status).toBe(503);
    expect(reads).toBe(2);

    warmup = { status: "ready", elapsedMs: 90 };
    expect((await dispatch(handler, { path: "/health" })).status).toBe(200);
    expect(reads).toBe(3);

    // Terminal state cached: later probes answer from memory even if the
    // file becomes unreadable.
    warmup = new Error("disk gone");
    const cached = await dispatch(handler, { path: "/health" });
    expect(cached.status).toBe(200);
    expect((parseJson(cached) as { warmup: string }).warmup).toBe("ready");
    expect(reads).toBe(3);
  });

  it("treats a failed warmup as terminal and keeps reporting it", async () => {
    const service = await createService();
    let warmup: unknown = { status: "failed", error: "boom", elapsedMs: 7 };
    const handler = createPlayerOneAuthHttpHandler({
      service,
      readinessReader: async () => warmup,
      now: () => new Date("2026-07-16T12:00:00.000Z"),
    });

    expect((await dispatch(handler, { path: "/health" })).status).toBe(503);
    warmup = { status: "ready", elapsedMs: 8 };
    const stillFailed = await dispatch(handler, { path: "/health" });
    expect(stillFailed.status).toBe(503);
    expect((parseJson(stillFailed) as { warmup: string }).warmup).toBe("failed");
  });

  // The gateway's own state outranks the file it mirrors to (#716). A pod
  // served traffic for 21 hours reporting `starting` because the JSON on disk
  // no longer said ready and nothing consulted the process that knew better.
  describe("self-heal from the in-process warm-up state", () => {
    async function selfHealing(params: { onDisk: unknown; own: () => { status: string; elapsedMs?: number } | null }) {
      const service = await createService();
      let reads = 0;
      const repair = vi.fn((_reason: string) => true);
      const handler = createPlayerOneAuthHttpHandler({
        service,
        readinessReader: async () => {
          reads += 1;
          return params.onDisk;
        },
        warmupProbe: params.own,
        readinessRepair: repair,
        now: () => new Date("2026-09-09T12:25:33.749Z"),
        buildIdentity: () => ({ version: "0.3.230", commit: "abc1234" }),
      });
      return { handler, repair, reads: () => reads };
    }

    it("answers ready and rewrites the file when the JSON says starting but warm-up finished in-process", async () => {
      const { handler, repair, reads } = await selfHealing({
        onDisk: { status: "starting" },
        own: () => ({ status: "ready", elapsedMs: 6228 }),
      });

      const first = await dispatch(handler, { path: "/health" });
      expect(first.status).toBe(200);
      expect(parseJson(first)).toMatchObject({ ready: true, status: "healthy", warmup: "ready", elapsedMs: 6228 });
      expect(repair).toHaveBeenCalledTimes(1);
      expect(repair.mock.calls[0][0]).toContain("starting while warm-up is ready in-process");

      // Settled: no further disk read, no further repair.
      expect((await dispatch(handler, { path: "/health" })).status).toBe(200);
      expect(reads()).toBe(1);
      expect(repair).toHaveBeenCalledTimes(1);
    });

    it("answers ready and rewrites the file when the JSON is missing altogether", async () => {
      const { handler, repair } = await selfHealing({ onDisk: null, own: () => ({ status: "ready", elapsedMs: 42 }) });
      expect((await dispatch(handler, { path: "/health" })).status).toBe(200);
      expect(repair.mock.calls[0][0]).toContain("unreadable while warm-up is ready in-process");
    });

    it("does not repair when the file already agrees", async () => {
      const { handler, repair } = await selfHealing({
        onDisk: { status: "ready", elapsedMs: 7 },
        own: () => ({ status: "ready", elapsedMs: 7 }),
      });
      expect((await dispatch(handler, { path: "/health" })).status).toBe(200);
      expect(repair).not.toHaveBeenCalled();
    });

    it("control: a cold boot still reports starting while the process itself is not ready", async () => {
      for (const own of [() => null, () => ({ status: "idle" }), () => ({ status: "starting" })]) {
        const { handler, repair } = await selfHealing({ onDisk: null, own });
        const res = await dispatch(handler, { path: "/health" });
        expect(res.status).toBe(503);
        expect((parseJson(res) as { status: string }).status).toBe("starting");
        expect(repair).not.toHaveBeenCalled();
      }
    });

    it("lets a latched failed give way once the process reports ready (the watchdog's late completion)", async () => {
      let own: { status: string; elapsedMs?: number } = { status: "failed" };
      const { handler } = await selfHealing({
        onDisk: { status: "failed", error: "model catalog load exceeded the 300s warm-up watchdog" },
        own: () => own,
      });
      expect((await dispatch(handler, { path: "/health" })).status).toBe(503);
      own = { status: "ready", elapsedMs: 400_123 };
      const recovered = await dispatch(handler, { path: "/health" });
      expect(recovered.status).toBe(200);
      expect((parseJson(recovered) as { elapsedMs: number }).elapsedMs).toBe(400_123);
    });

    it("reads the process-global warm-up state by default", async () => {
      const g = globalThis as Record<string, unknown>;
      const before = g.__gatewayWarmupState;
      g.__gatewayWarmupState = { status: "ready", elapsedMs: 9 };
      try {
        const service = await createService();
        const repair = vi.fn(() => true);
        const handler = createPlayerOneAuthHttpHandler({
          service,
          readinessReader: async () => null,
          readinessRepair: repair,
        });
        const res = await dispatch(handler, { path: "/health" });
        expect(res.status).toBe(200);
        expect(repair).toHaveBeenCalledTimes(1);
      } finally {
        if (before === undefined) {
          delete g.__gatewayWarmupState;
        } else {
          g.__gatewayWarmupState = before;
        }
      }
    });

    it("answers ready but leaves the files alone when the read merely timed out (a busy boot, not a broken file)", async () => {
      // The 0.3.230 roll, on every tenant: the pair was written at
      // 11:05:58.108 and at 11:05:59.308 /health rewrote it, having read
      // "unreadable" from a 750 ms timer that beat a readFile the boot's
      // event-loop stalls had delayed. A timer winning says nothing about the
      // file; the rewrite is for a file that was read and found wrong, or
      // could not be read at all (the "missing altogether" case above is the
      // control: a reader that answers null at once still repairs).
      const service = await createService();
      const repair = vi.fn((_reason: string) => true);
      const handler = createPlayerOneAuthHttpHandler({
        service,
        readinessReader: () => new Promise(() => {}),
        warmupReadTimeoutMs: 20,
        warmupProbe: () => ({ status: "ready", elapsedMs: 10_363 }),
        readinessRepair: repair,
        now: () => new Date("2026-09-13T11:05:59.308Z"),
        buildIdentity: () => ({ version: "0.3.230", commit: "d9cfa1d9d" }),
      });

      const res = await dispatch(handler, { path: "/health" });
      expect(res.status).toBe(200);
      expect(parseJson(res)).toMatchObject({ ready: true, status: "healthy", warmup: "ready", elapsedMs: 10_363 });
      expect(repair).not.toHaveBeenCalled();

      // Settled on the process's word: no second read, no repair later either.
      expect((await dispatch(handler, { path: "/health" })).status).toBe(200);
      expect(repair).not.toHaveBeenCalled();
    });
  });

  it("answers starting instead of hanging when the warmup read stalls", async () => {
    const service = await createService();
    const handler = createPlayerOneAuthHttpHandler({
      service,
      readinessReader: () => new Promise(() => {}),
      warmupReadTimeoutMs: 20,
      now: () => new Date("2026-07-16T12:00:00.000Z"),
    });

    const stalled = await dispatch(handler, { path: "/health" });
    expect(stalled.status).toBe(503);
    expect((parseJson(stalled) as { status: string }).status).toBe("starting");
  });
});

/**
 * Browser sign-in for a desktop companion (Sidekick), both halves.
 *
 * The page the user approves holds the session and calls `/api/auth/device-code`
 * with it; the companion holds the PKCE verifier and calls
 * `/api/auth/device-exchange` with no session at all. Neither call is any use
 * without the other, which is the point of the split, so these tests keep the
 * two halves apart on purpose.
 */
describe("device sign-in endpoints", () => {
  const VERIFIER = "sidekick-verifier-that-is-long-enough-for-pkce-1";
  const CHALLENGE = deriveCodeChallenge(VERIFIER);

  const approval = {
    state: "state-nonce-value-from-sidekick",
    codeChallenge: CHALLENGE,
    redirectUri: "http://127.0.0.1:53125/callback",
    deviceName: "Frank's PC",
    platform: "windows",
  };

  // A browser extension has no loopback port, so it is handed back at the
  // address the browser reserves for its own id. Only known Sidekick extensions
  // are admitted.
  const EXTENSION_ID = SIDEKICK_EXTENSION_IDS[0];
  const OTHER_EXTENSION_ID = SIDEKICK_EXTENSION_IDS[1];
  const UNKNOWN_EXTENSION_ID = "nkjfmhcjdnbakpgkhlmldcgkhbanjfpo";
  const extensionApproval = {
    state: "state-nonce-value-from-sidekick",
    codeChallenge: CHALLENGE,
    redirectUri: `https://${EXTENSION_ID}.chromiumapp.org/`,
    deviceName: "Sidekick in Brave on Windows",
    platform: "browser",
  };

  let baseDir: string;
  let clock = 0;

  async function createDeviceCodeService(): Promise<PlayerOneAuthService> {
    return await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      gatewayUrl: "wss://gateway.example.test",
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
      bootstrapIssuer: async ({ roles }) => `${roles.join("+")}-bootstrap`,
    });
  }

  async function signIn(handler: PlayerOneAuthHttpHandler): Promise<string> {
    const login = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin", password: "admin-password" },
    });
    return (parseJson(login) as { token: string }).token;
  }

  async function requestCode(
    handler: PlayerOneAuthHttpHandler,
    sessionToken: string,
    body: Record<string, unknown> = approval,
  ): Promise<TestResponse> {
    return await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      headers: { authorization: `Bearer ${sessionToken}` },
      body,
    });
  }

  function storedCodes(): Record<string, Record<string, unknown>> {
    const file = path.join(baseDir, "devices", "device-codes.json");
    if (!existsSync(file)) {
      return {};
    }
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
  }

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-http-device-code-"));
    clock = 1_700_000_000_000;
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  it("issues a code to the approving session and exchanges it for both bootstraps", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    const issued = await requestCode(handler, sessionToken);
    expect(issued.status).toBe(200);
    const { code } = parseJson(issued) as { code: string };
    expect(code).toHaveLength(43);
    // Nothing but the code comes back: the page has no business holding a
    // credential the companion is about to redeem.
    expect(Object.keys(parseJson(issued) as object)).toEqual(["code"]);

    // The approval is stored against the signed-in user, with the state nonce
    // the companion will check when the browser lands back on its loopback.
    const stored = Object.values(storedCodes());
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      userId: "seed-user",
      state: approval.state,
      challenge: CHALLENGE,
      redirectUri: approval.redirectUri,
      deviceName: "Frank's PC",
      platform: "windows",
      grant: ["node", "operator", "renewal-key"],
      attempts: 0,
    });

    // The exchange carries no session: only the code and the verifier.
    const exchanged = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "sidekick-device-1" },
    });
    expect(exchanged.status).toBe(200);
    expect(parseJson(exchanged)).toEqual({
      gatewayUrl: "wss://gateway.example.test",
      user: { id: "seed-user", username: "admin" },
      bootstrapToken: "node-bootstrap",
      bootstrapRole: "node",
      operatorBootstrapToken: "operator-bootstrap",
      // The renewal key: what keeps this sign-in alive once both single-use
      // bootstrap tokens above have been spent or expired.
      companionKey: expect.stringMatching(/^crk_[A-Za-z0-9_-]{43}$/),
    });
    expect(storedCodes()).toEqual({});
  });

  it("refuses a wrong verifier without spending the code, and a replay after it is spent", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const { code } = parseJson(await requestCode(handler, await signIn(handler))) as { code: string };

    const wrong = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: `${VERIFIER}-wrong`, deviceId: "sidekick-device-1" },
    });
    expect(wrong.status).toBe(400);
    expect(parseJson(wrong)).toEqual({ error: "Invalid or expired code" });

    // A single typo does not cost the companion its sign-in.
    const right = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "sidekick-device-1" },
    });
    expect(right.status).toBe(200);

    const replay = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "sidekick-device-1" },
    });
    expect(replay.status).toBe(400);
    expect(parseJson(replay)).toEqual({ error: "Invalid or expired code" });
  });

  it("refuses a code once its five minutes are up", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const { code } = parseJson(await requestCode(handler, await signIn(handler))) as { code: string };

    clock += 5 * 60 * 1000 + 1;
    const expired = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "sidekick-device-1" },
    });
    expect(expired.status).toBe(400);
    expect(parseJson(expired)).toEqual({ error: "Invalid or expired code" });
  });

  // A browser extension cannot listen on a loopback port, and Chromium refuses
  // a page's navigation to an extension's own page, so the instance may send
  // the browser back to its own /connect-device with the code in the query.
  // Same origin, that one path, and nothing else.
  it("mints a code for its own connect-device page, and only for that exact address", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const headers = { authorization: `Bearer ${sessionToken}`, origin: "https://instance.example" };

    const ok = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      headers,
      body: { ...approval, platform: "browser", redirectUri: "https://instance.example/connect-device" },
    });
    expect(ok.status).toBe(200);

    for (const redirectUri of [
      "https://other.example/connect-device",
      "http://instance.example/connect-device",
      "https://instance.example/connect-device?code=stolen",
      "https://instance.example/connect-device#fragment",
      "https://instance.example/",
      "https://instance.example/connect-device/extra",
      "https://instance.example:8443/connect-device",
    ]) {
      const refused = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code",
        headers,
        body: { ...approval, platform: "browser", redirectUri },
      });
      expect(refused.status, redirectUri).toBe(400);
    }
  });

  it("takes a phone app at the app's own address, and refuses that address from anything else or dressed up", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const APP = "dev.1p.sidekick:/connect";
    for (const platform of ["ios", "android"]) {
      const ok = await requestCode(handler, sessionToken, { ...approval, platform, redirectUri: APP });
      expect(ok.status, platform).toBe(200);
    }
    const stored = Object.values(storedCodes());
    expect(new Set(stored.map((record) => record.platform))).toEqual(new Set(["android", "ios"]));
    expect(
      stored.every((record) => JSON.stringify(record.grant) === JSON.stringify(["node", "operator", "renewal-key"])),
    ).toBe(true);

    for (const body of [
      { platform: "macos", redirectUri: APP },
      { platform: "browser", redirectUri: APP },
      { platform: "ios", redirectUri: "dev.1p.sidekick:/connect?code=stolen" },
      { platform: "ios", redirectUri: "dev.1p.sidekick://connect" },
      { platform: "android", redirectUri: "dev.1p.sidekick.evil:/connect" },
      { platform: "android", redirectUri: "intent://connect#Intent;scheme=dev.1p.sidekick;end" },
    ]) {
      const refused = await requestCode(handler, sessionToken, { ...approval, ...body });
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("takes a phone app at its verified https link too, and refuses anything that only resembles it", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const LINK = "https://1p.dev/sidekick-app/connect";
    for (const platform of ["ios", "android"]) {
      const ok = await requestCode(handler, sessionToken, { ...approval, platform, redirectUri: LINK });
      expect(ok.status, platform).toBe(200);
    }
    const stored = Object.values(storedCodes());
    expect(stored.every((record) => record.redirectUri === LINK)).toBe(true);
    expect(
      stored.every((record) => JSON.stringify(record.grant) === JSON.stringify(["node", "operator", "renewal-key"])),
    ).toBe(true);
    for (const body of [
      { platform: "macos", redirectUri: LINK },
      { platform: "browser", redirectUri: LINK },
      { platform: "ios", redirectUri: `${LINK}?code=stolen` },
      { platform: "ios", redirectUri: `${LINK}/` },
      { platform: "ios", redirectUri: "http://1p.dev/sidekick-app/connect" },
      { platform: "android", redirectUri: "https://www.1p.dev/sidekick-app/connect" },
      { platform: "android", redirectUri: "https://1p.dev.evil.example/sidekick-app/connect" },
    ]) {
      const refused = await requestCode(handler, sessionToken, { ...approval, ...body });
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("signs a phone in from its QR code only after the person approves it on the page", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const issued = await requestCode(handler, sessionToken, {
      ...approval,
      platform: "ios",
      redirectUri: "dev.1p.sidekick:/connect",
      deviceName: "iPhone (QR code)",
      approveAfterClaim: true,
    });
    const { code } = parseJson(issued) as { code: string };
    const asPage = (path: string, body: Record<string, unknown>) =>
      dispatch(handler, { method: "POST", path, headers: { authorization: `Bearer ${sessionToken}` }, body });
    const exchange = () =>
      dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code, codeVerifier: VERIFIER, deviceId: "phone-1", deviceName: "Alex's iPhone" },
      });

    expect(parseJson(await asPage("/api/auth/device-code/status", { code }))).toEqual({ state: "waiting" });
    const pending = await exchange();
    expect(pending.status).toBe(202);
    const { confirmationCode } = parseJson(pending) as { confirmationCode: string };
    expect(parseJson(pending)).toEqual({ status: "pending", retryAfterMs: 2000, confirmationCode });
    expect(confirmationCode).toMatch(/^\d{6}$/);
    // The page shows the digits the phone shows, beside the name the phone gave.
    expect(parseJson(await asPage("/api/auth/device-code/status", { code }))).toEqual({
      state: "claimed",
      deviceName: "Alex's iPhone",
      platform: "ios",
      confirmationCode,
    });
    // Asking again while it waits shows the same digits.
    expect(parseJson(await exchange())).toMatchObject({ confirmationCode });
    // The page's own session answers; nobody else can.
    const anonymous = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code/decide",
      body: { code, approve: true },
    });
    expect(anonymous.status).toBe(401);
    expect((await asPage("/api/auth/device-code/decide", { code, approve: true })).status).toBe(200);

    const signedIn = await exchange();
    expect(signedIn.status).toBe(200);
    expect(parseJson(signedIn)).toHaveProperty("operatorBootstrapToken");
  });

  it("lets the page take back a QR code nobody was approved for", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const issued = await requestCode(handler, sessionToken, {
      ...approval,
      platform: "ios",
      redirectUri: "dev.1p.sidekick:/connect",
      deviceName: "iPhone (QR code)",
      approveAfterClaim: true,
    });
    const { code } = parseJson(issued) as { code: string };
    const anonymous = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code/withdraw",
      body: { code },
    });
    expect(anonymous.status).toBe(401);
    const withdrawn = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code/withdraw",
      headers: { authorization: `Bearer ${sessionToken}` },
      body: { code },
    });
    expect(parseJson(withdrawn)).toEqual({ ok: true });
    const exchange = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "phone-1", deviceName: "Alex's iPhone" },
    });
    expect(exchange.status).toBe(400);
  });

  const phoneApproval = {
    ...approval,
    platform: "ios",
    redirectUri: "dev.1p.sidekick:/connect",
    deviceName: "iPhone (QR code)",
    approveAfterClaim: true,
  };

  it("refuses a request to wait for approval that is not a phone app's, rather than issuing a code that signs in at once", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    for (const body of [
      { ...approval, approveAfterClaim: true },
      { ...phoneApproval, platform: "macos" },
      { ...phoneApproval, redirectUri: "http://127.0.0.1:53125/callback" },
      { ...phoneApproval, approveAfterClaim: "true" },
    ]) {
      const refused = await requestCode(handler, sessionToken, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(parseJson(refused)).toEqual({ error: "Invalid request" });
    }
    expect(storedCodes()).toEqual({});
  });

  it("writes the approval audit line only for a real decision, naming the phone", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const { code } = parseJson(await requestCode(handler, sessionToken, phoneApproval)) as { code: string };
    const decide = (body: Record<string, unknown>) =>
      dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code/decide",
        headers: { authorization: `Bearer ${sessionToken}` },
        body,
      });
    const auditLines = () =>
      logInfoSpy.mock.calls.map(([message]) => String(message)).filter((line) => line.includes("phone QR code"));
    logInfoSpy.mockClear();

    // Nothing has claimed it yet, and an unknown code is nobody's: no decision, no line.
    expect((await decide({ code, approve: true })).status).toBe(404);
    expect((await decide({ code: "not-a-code", approve: false })).status).toBe(404);
    expect(auditLines()).toEqual([]);

    const claimed = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "phone-1", deviceName: "Evil\u202Egnp.exe\u0007 phone" },
    });
    expect(claimed.status).toBe(202);
    expect(auditLines()).toEqual([
      'player-one-auth: phone QR code claimed by device "Evilgnp.exe phone" id phone-1, waiting for approval',
    ]);

    expect((await decide({ code, approve: true })).status).toBe(200);
    expect(auditLines()[1]).toBe(
      'player-one-auth: phone QR code approved by user admin (seed-user), device "Evilgnp.exe phone" id phone-1',
    );
  });

  it("refuses a claim from a device that is already paired, and keeps the code for the phone it was made for", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const { code } = parseJson(await requestCode(handler, sessionToken, phoneApproval)) as { code: string };
    await pairDevice("operators-laptop");

    const exchange = (deviceId: string) =>
      dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code, codeVerifier: VERIFIER, deviceId, deviceName: "iPhone" },
      });
    const refused = await exchange("operators-laptop");
    expect(refused.status).toBe(400);
    expect(parseJson(refused)).toEqual({ error: "Invalid or expired code" });
    expect((await exchange("phone-1")).status).toBe(202);
  });

  /**
   * The tokens and the renewal key a phone's QR code buys are bound to the
   * device that claimed it, so a phone that claimed as one device cannot pair
   * as another and slip past Revoke on the one it pairs as.
   */
  it("binds what a phone's QR code mints to the phone that claimed it, and Revoke on that phone ends it", async () => {
    // The real bootstrap store, so the binding is checked where a connect checks it.
    const service = await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      gatewayUrl: "wss://gateway.example.test",
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
    });
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const { code } = parseJson(await requestCode(handler, sessionToken, phoneApproval)) as { code: string };
    const exchange = () =>
      dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code, codeVerifier: VERIFIER, deviceId: "phone-1", deviceName: "Alex's iPhone" },
      });
    expect((await exchange()).status).toBe(202);
    await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code/decide",
      headers: { authorization: `Bearer ${sessionToken}` },
      body: { code, approve: true },
    });
    const signedIn = parseJson(await exchange()) as {
      bootstrapToken: string;
      operatorBootstrapToken: string;
      companionKey: string;
    };
    const pairs = (token: string, deviceId: string, role: "node" | "operator") =>
      verifyDeviceBootstrapToken({
        token,
        deviceId,
        publicKey: `${deviceId}-public-key`,
        role,
        scopes: role === "node" ? [] : [...PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES],
        baseDir,
      });
    const refused = { ok: false, reason: "bootstrap_token_invalid" };

    expect(await pairs(signedIn.bootstrapToken, "phone-2", "node")).toEqual(refused);
    expect(await pairs(signedIn.operatorBootstrapToken, "phone-2", "operator")).toEqual(refused);
    expect(await pairs(signedIn.bootstrapToken, "phone-1", "node")).toEqual({
      ok: true,
      userId: "seed-user",
      signInMethod: "phone-qr",
    });
    expect(await pairs(signedIn.operatorBootstrapToken, "phone-1", "operator")).toEqual({
      ok: true,
      userId: "seed-user",
      signInMethod: "phone-qr",
    });

    // Even before phone-1 finishes pairing, first-connect renewal works within the initial window
    // and stays strictly bound to phone-1; once paired, renewal continues until Revoke ends it.
    const renewedBeforePair = parseJson(await companionBootstrap(handler, signedIn.companionKey)) as {
      bootstrapToken: string;
    };
    expect(await pairs(renewedBeforePair.bootstrapToken, "phone-2", "operator")).toEqual(refused);
    expect(await pairs(renewedBeforePair.bootstrapToken, "phone-1", "operator")).toEqual({
      ok: true,
      userId: "seed-user",
      signInMethod: "phone-qr",
    });

    await pairDevice("phone-1");
    clock += 60 * 60 * 1000;
    const renewed = parseJson(await companionBootstrap(handler, signedIn.companionKey)) as { bootstrapToken: string };
    expect(await pairs(renewed.bootstrapToken, "phone-2", "operator")).toEqual(refused);
    expect(await pairs(renewed.bootstrapToken, "phone-1", "operator")).toEqual({
      ok: true,
      userId: "seed-user",
      signInMethod: "phone-qr",
    });

    const revoked = await dispatch(handler, {
      method: "POST",
      path: "/api/devices/phone-1/revoke",
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(parseJson(revoked)).toEqual({ revoked: true });
    expect((await companionBootstrap(handler, signedIn.companionKey)).status).toBe(401);
  });

  /**
   * A computer with no browser of its own, a server signing in from a
   * terminal, asks to come back to this page too. The page shows the person
   * the code to paste back, and a code a person can read is meant for less, so the grant recorded when it was issued buys a node pairing and
   * nothing else (Sidekick plan, decided 2026-11-12). Nothing the exchange
   * sends can widen it: the record decides.
   */
  it("grants a computer that comes back to its own page a node pairing and nothing else", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const headers = { authorization: `Bearer ${sessionToken}`, origin: "https://instance.example" };

    for (const platform of ["linux", "windows", "macos"]) {
      const issued = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code",
        headers,
        body: { ...approval, deviceName: "web-01", platform, redirectUri: "https://instance.example/connect-device" },
      });
      expect(issued.status, platform).toBe(200);
      const { code } = parseJson(issued) as { code: string };
      expect(Object.values(storedCodes())[0], platform).toMatchObject({ platform, grant: ["node"] });

      const exchanged = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        // A device id, and fields that try to re-describe the request: none
        // of it buys an operator bootstrap or a renewal key.
        body: {
          code,
          codeVerifier: VERIFIER,
          deviceId: "sidekick-server-1",
          platform: "browser",
          redirectUri: "http://127.0.0.1:53125/callback",
          grant: ["node", "operator", "renewal-key"],
        },
      });
      expect(exchanged.status, platform).toBe(200);
      expect(parseJson(exchanged), platform).toEqual({
        gatewayUrl: "wss://gateway.example.test",
        user: { id: "seed-user", username: "admin" },
        bootstrapToken: "node-bootstrap",
        bootstrapRole: "node",
      });
      expect(storedCodes(), platform).toEqual({});
    }
  });

  /**
   * An instance reached at `http://localhost:PORT` has its own `/connect-device`
   * on loopback, so a loopback address is no proof that a program is listening
   * there. A computer that asks to come back to the instance itself, by either
   * loopback name, is a person carrying the code by hand and gets the node alone
   * (security review 2026-11-12, finding 2a). A companion on another port is
   * still the program that asked.
   */
  it("grants a computer that comes back to a loopback instance's own page the node alone", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const headers = { authorization: `Bearer ${sessionToken}`, origin: "http://localhost:18789" };

    for (const redirectUri of [
      "http://localhost:18789/connect-device",
      "http://127.0.0.1:18789/connect-device",
      "http://localhost:18789/callback",
    ]) {
      const issued = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code",
        headers,
        body: { ...approval, deviceName: "web-01", platform: "linux", redirectUri },
      });
      expect(issued.status, redirectUri).toBe(200);
      const { code } = parseJson(issued) as { code: string };
      expect(Object.values(storedCodes())[0], redirectUri).toMatchObject({ grant: ["node"] });

      const exchanged = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code, codeVerifier: VERIFIER, deviceId: "sidekick-server-1" },
      });
      expect(exchanged.status, redirectUri).toBe(200);
      expect(Object.keys(parseJson(exchanged) as object).toSorted(), redirectUri).toEqual([
        "bootstrapRole",
        "bootstrapToken",
        "gatewayUrl",
        "user",
      ]);
    }

    // The desktop apps on that same computer listen on a port of their own.
    const companion = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      headers,
      body: { ...approval, redirectUri: "http://127.0.0.1:53125/callback" },
    });
    expect(companion.status).toBe(200);
    expect(Object.values(storedCodes())[0]).toMatchObject({ grant: ["node", "operator", "renewal-key"] });
  });

  it("keeps the browser extension's sign-in on its own page exactly as it was", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const issued = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      headers: { authorization: `Bearer ${sessionToken}`, origin: "https://instance.example" },
      body: { ...extensionApproval, redirectUri: "https://instance.example/connect-device" },
    });
    const { code } = parseJson(issued) as { code: string };

    const exchanged = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "sidekick-extension-1" },
    });
    expect(exchanged.status).toBe(200);
    expect(parseJson(exchanged)).toEqual({
      gatewayUrl: "wss://gateway.example.test",
      user: { id: "seed-user", username: "admin" },
      bootstrapToken: "node-bootstrap",
      bootstrapRole: "node",
      operatorBootstrapToken: "operator-bootstrap",
      companionKey: expect.stringMatching(/^crk_[A-Za-z0-9_-]{43}$/),
    });
  });

  it("will not take its own page as a return address when nothing says which host it is", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const refused = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      headers: { authorization: `Bearer ${sessionToken}` },
      body: { ...approval, platform: "browser", redirectUri: "https://instance.example/connect-device" },
    });
    expect(refused.status).toBe(400);
  });

  it("accepts loopback redirects only for desktop platforms and keeps loopback self-returns", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    for (const platform of ["browser", "ios", "android"]) {
      for (const redirectUri of ["http://127.0.0.1:53125/callback", "http://localhost:53125/callback"]) {
        const refused = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-code",
          headers: { authorization: `Bearer ${sessionToken}`, origin: "https://instance.example" },
          body: { ...approval, platform, redirectUri },
        });
        expect(refused.status, `${platform} -> ${redirectUri}`).toBe(400);
        expect(parseJson(refused)).toEqual({ error: "Invalid request" });
      }
    }

    // A local instance on loopback still admits the browser extension returning to its own /connect-device page,
    // and refuses other loopback ports or paths on that host.
    const localHeaders = { authorization: `Bearer ${sessionToken}`, origin: "http://localhost:18789" };
    const selfReturn = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      headers: localHeaders,
      body: { ...extensionApproval, redirectUri: "http://localhost:18789/connect-device" },
    });
    expect(selfReturn.status).toBe(200);
    for (const redirectUri of [
      "http://127.0.0.1:53125/callback",
      "http://localhost:18789/callback",
      "http://127.0.0.1:18789/connect-device",
    ]) {
      const refused = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code",
        headers: localHeaders,
        body: { ...extensionApproval, redirectUri },
      });
      expect(refused.status, redirectUri).toBe(400);
    }
  });

  it("mints nothing for a redirect that is not the companion's own loopback", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    for (const redirectUri of [
      "http://evil.example.test/callback",
      "http://127.0.0.1.evil.example.test/callback",
      "https://127.0.0.1:53125/callback",
      "file:///tmp/callback",
      "not-a-url",
    ]) {
      const refused = await requestCode(handler, sessionToken, { ...approval, redirectUri });
      expect(refused.status, redirectUri).toBe(400);
      expect(parseJson(refused)).toEqual({ error: "Invalid request" });
    }
    expect(storedCodes()).toEqual({});
  });

  it("issues a code for the browser extension's reserved address, which buys a node pairing alone", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    const issued = await requestCode(handler, sessionToken, extensionApproval);
    expect(issued.status).toBe(200);
    const { code } = parseJson(issued) as { code: string };

    // The extension's own address and platform are what the record is bound
    // to; nothing about a computer is claimed on its behalf.
    expect(Object.values(storedCodes())[0]).toMatchObject({
      userId: "seed-user",
      challenge: CHALLENGE,
      redirectUri: `https://${EXTENSION_ID}.chromiumapp.org/`,
      deviceName: "Sidekick in Brave on Windows",
      platform: "browser",
      grant: ["node"],
    });

    // Nothing has signed in this way since the extension moved to this
    // instance's own page on 2026-09-20, so the address keeps the node half.
    const exchanged = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId: "sidekick-extension-1" },
    });
    expect(exchanged.status).toBe(200);
    expect(parseJson(exchanged)).toEqual({
      gatewayUrl: "wss://gateway.example.test",
      user: { id: "seed-user", username: "admin" },
      bootstrapToken: "node-bootstrap",
      bootstrapRole: "node",
    });
    expect(storedCodes()).toEqual({});
  });

  it("mints nothing for an address that is not exactly the extension's own", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    for (const redirectUri of [
      // Chromium ids are 32 characters of a to p: `q` is not one of them.
      `https://${"a".repeat(31)}q.chromiumapp.org/`,
      `https://${"a".repeat(31)}.chromiumapp.org/`,
      `https://${"a".repeat(33)}.chromiumapp.org/`,
      `https://${EXTENSION_ID}.chromiumapp.org:8443/`,
      `https://${EXTENSION_ID}.chromiumapp.org/?code=stolen`,
      `https://${EXTENSION_ID}.chromiumapp.org/#fragment`,
      `http://${EXTENSION_ID}.chromiumapp.org/`,
      `https://sub.${EXTENSION_ID}.chromiumapp.org/`,
      "https://chromiumapp.org/",
      `https://${EXTENSION_ID}.chromiumapp.org.evil.test/`,
      `https://user:secret@${EXTENSION_ID}.chromiumapp.org/`,
      // Syntactically valid Chromium ids that are not known Sidekick extensions.
      `https://${UNKNOWN_EXTENSION_ID}.chromiumapp.org/`,
      `https://${"a".repeat(32)}.chromiumapp.org/`,
    ]) {
      const refused = await requestCode(handler, sessionToken, { ...extensionApproval, redirectUri });
      expect(refused.status, redirectUri).toBe(400);
      expect(parseJson(refused), redirectUri).toEqual({ error: "Invalid request" });
    }
    expect(storedCodes()).toEqual({});
  });

  /**
   * Two extensions, two flows. The store holds a record per code and the
   * browser hands a `chromiumapp.org` address to the one extension whose id it
   * spells, so a code issued to one is delivered nowhere else; and if it were,
   * redemption still wants the verifier that extension chose. Neither the
   * address nor the id is presented again at the exchange, so this -- the
   * record plus PKCE -- is the whole of what binds a code to an extension.
   */
  it("does not let one extension redeem the code issued to another", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const otherVerifier = "a-second-extension-verifier-long-enough-1234";

    const mine = parseJson(await requestCode(handler, sessionToken, extensionApproval)) as { code: string };
    const theirs = parseJson(
      await requestCode(handler, sessionToken, {
        ...extensionApproval,
        codeChallenge: deriveCodeChallenge(otherVerifier),
        redirectUri: `https://${OTHER_EXTENSION_ID}.chromiumapp.org/`,
      }),
    ) as { code: string };
    expect(mine.code).not.toBe(theirs.code);
    expect(Object.values(storedCodes()).map((record) => record.redirectUri)).toEqual([
      `https://${EXTENSION_ID}.chromiumapp.org/`,
      `https://${OTHER_EXTENSION_ID}.chromiumapp.org/`,
    ]);

    const stolen = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code: mine.code, codeVerifier: otherVerifier, deviceId: "sidekick-extension-2" },
    });
    expect(stolen.status).toBe(400);
    expect(parseJson(stolen)).toEqual({ error: "Invalid or expired code" });

    // And the extension it was issued to is untouched by the attempt.
    const redeemed = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code: mine.code, codeVerifier: VERIFIER, deviceId: "sidekick-extension-1" },
    });
    expect(redeemed.status).toBe(200);
  });

  it("refuses a malformed approval before it reaches the store", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    const bad: Record<string, unknown>[] = [
      { ...approval, state: "too-short" },
      { ...approval, state: "a".repeat(129) },
      { ...approval, state: "state nonce with spaces!" },
      { ...approval, codeChallenge: CHALLENGE.slice(0, 42) },
      { ...approval, deviceName: "   " },
      { ...approval, deviceName: "d".repeat(65) },
      { ...approval, platform: "freebsd" },
      { ...approval, platform: undefined },
    ];
    for (const body of bad) {
      const refused = await requestCode(handler, sessionToken, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    expect(storedCodes()).toEqual({});
  });

  it("needs a session for the code and refuses a malformed exchange", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });

    const anonymous = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      body: approval,
    });
    expect(anonymous.status).toBe(401);

    const bogus = await requestCode(handler, "not-a-session-token");
    expect(bogus.status).toBe(401);
    expect(storedCodes()).toEqual({});

    for (const body of [
      { codeVerifier: VERIFIER },
      { code: "abc", codeVerifier: "too-short" },
      { code: "abc", codeVerifier: "a".repeat(129) },
      { code: "abc", codeVerifier: VERIFIER, deviceId: 7 },
    ]) {
      const refused = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body,
      });
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(parseJson(refused)).toEqual({ error: "Invalid request" });
    }
  });

  it("refuses device-code routes for a revoked device, ends its session, and leaves codes untouched", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });

    for (const deviceId of [
      "revoked-issue",
      "token-revoked-issue",
      "revoked-status",
      "revoked-decide",
      "revoked-withdraw",
      "healthy-browser",
    ]) {
      const pending = await requestDevicePairing(
        { deviceId, publicKey: `pub-${deviceId}`, role: "operator", scopes: ["operator.admin"] },
        baseDir,
      );
      await approveDevicePairing(pending.request.requestId, baseDir);
    }

    const revokedIssue = await service.login("admin", "admin-password", "revoked-issue");
    const tokenRevokedIssue = await service.login("admin", "admin-password", "token-revoked-issue");
    const revokedStatus = await service.login("admin", "admin-password", "revoked-status");
    const revokedDecide = await service.login("admin", "admin-password", "revoked-decide");
    const revokedWithdraw = await service.login("admin", "admin-password", "revoked-withdraw");
    const healthy = await service.login("admin", "admin-password", "healthy-browser");
    const unbound = await service.login("admin", "admin-password");
    expect(revokedIssue && tokenRevokedIssue && revokedStatus && revokedDecide && revokedWithdraw).toBeTruthy();
    expect(healthy && unbound).toBeTruthy();

    // Mint and claim a QR code from the healthy browser so status/decide/withdraw have a live target.
    const qrIssued = await requestCode(handler, healthy!.token, phoneApproval);
    expect(qrIssued.status).toBe(200);
    const { code: qrCode } = parseJson(qrIssued) as { code: string };
    const claimed = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code: qrCode, codeVerifier: VERIFIER, deviceId: "phone-1", deviceName: "Alex's iPhone" },
    });
    expect(claimed.status).toBe(202);

    // Denylist devices directly in the pairing store.
    await removePairedDevice("revoked-issue", baseDir, { revoke: true });
    await revokeDeviceToken({ deviceId: "token-revoked-issue", role: "operator", baseDir });
    await removePairedDevice("revoked-status", baseDir, { revoke: true });
    await removePairedDevice("revoked-decide", baseDir, { revoke: true });
    await removePairedDevice("revoked-withdraw", baseDir, { revoke: true });

    // Issuing a device code is refused 401 for both removed and token-revoked devices, and ends each session.
    for (const session of [revokedIssue!, tokenRevokedIssue!]) {
      const res = await requestCode(handler, session.token);
      expect(res.status).toBe(401);
      expect(res.body).toBe("");
      expect(service.validateToken(session.token)).toBeNull();
    }
    expect(Object.keys(storedCodes())).toEqual([qrCode]);

    // Status, decide, and withdraw are also refused 401 and end each revoked device's session without altering the QR code.
    const routes: Array<{ path: string; token: string; body: Record<string, unknown> }> = [
      { path: "/api/auth/device-code/status", token: revokedStatus!.token, body: { code: qrCode } },
      { path: "/api/auth/device-code/decide", token: revokedDecide!.token, body: { code: qrCode, approve: true } },
      { path: "/api/auth/device-code/withdraw", token: revokedWithdraw!.token, body: { code: qrCode } },
    ];
    for (const check of routes) {
      const res = await dispatch(handler, {
        method: "POST",
        path: check.path,
        headers: { authorization: `Bearer ${check.token}` },
        body: check.body,
      });
      expect(res.status, check.path).toBe(401);
      expect(res.body, check.path).toBe("");
      expect(service.validateToken(check.token), check.path).toBeNull();
    }

    // The QR code is still waiting for a real decision from the healthy browser, and an unbound session still issues codes.
    const status = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code/status",
      headers: { authorization: `Bearer ${healthy!.token}` },
      body: { code: qrCode },
    });
    expect(status.status).toBe(200);
    expect(parseJson(status)).toMatchObject({ state: "claimed", deviceName: "Alex's iPhone" });
    expect((await requestCode(handler, unbound!.token)).status).toBe(200);
  });

  it("refuses /api/auth/me, admin user/device routes, and /internal/validate-token for revoked devices", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service, allowInternal: true, internalSecret: "internal-secret" });

    const targetUser = await service.createUser("alice", "alice-password", "user");
    expect(targetUser).toBeTruthy();

    for (const deviceId of [
      "revoked-me",
      "revoked-device-revoke",
      "revoked-users-get",
      "revoked-users-create",
      "revoked-users-update",
      "revoked-users-delete",
      "revoked-internal",
      "healthy-admin",
    ]) {
      const pending = await requestDevicePairing(
        { deviceId, publicKey: `pub-${deviceId}`, role: "operator", scopes: ["operator.admin"] },
        baseDir,
      );
      await approveDevicePairing(pending.request.requestId, baseDir);
    }

    const revokedMe = await service.login("admin", "admin-password", "revoked-me");
    const revokedDevRevoke = await service.login("admin", "admin-password", "revoked-device-revoke");
    const revokedUsersGet = await service.login("admin", "admin-password", "revoked-users-get");
    const revokedUsersCreate = await service.login("admin", "admin-password", "revoked-users-create");
    const revokedUsersUpdate = await service.login("admin", "admin-password", "revoked-users-update");
    const revokedUsersDelete = await service.login("admin", "admin-password", "revoked-users-delete");
    const revokedInternal = await service.login("admin", "admin-password", "revoked-internal");
    const healthyAdmin = await service.login("admin", "admin-password", "healthy-admin");
    expect(revokedMe && revokedDevRevoke && revokedUsersGet && revokedUsersCreate).toBeTruthy();
    expect(revokedUsersUpdate && revokedUsersDelete && revokedInternal && healthyAdmin).toBeTruthy();

    for (const deviceId of [
      "revoked-me",
      "revoked-device-revoke",
      "revoked-users-get",
      "revoked-users-create",
      "revoked-users-update",
      "revoked-users-delete",
      "revoked-internal",
    ]) {
      await removePairedDevice(deviceId, baseDir, { revoke: true });
    }

    const meRes = await dispatch(handler, {
      method: "GET",
      path: "/api/auth/me",
      headers: { authorization: `Bearer ${revokedMe!.token}` },
    });
    expect(meRes.status).toBe(401);
    expect(service.validateToken(revokedMe!.token)).toBeNull();

    const revokeRes = await dispatch(handler, {
      method: "POST",
      path: "/api/devices/healthy-admin/revoke",
      headers: { authorization: `Bearer ${revokedDevRevoke!.token}` },
    });
    expect(revokeRes.status).toBe(401);
    expect(service.validateToken(revokedDevRevoke!.token)).toBeNull();
    expect(service.validateToken(healthyAdmin!.token)?.id).toBe("seed-user");

    const userChecks: Array<{ method: string; path: string; token: string; body?: Record<string, unknown> }> = [
      { method: "GET", path: "/api/users", token: revokedUsersGet!.token },
      {
        method: "POST",
        path: "/api/users",
        token: revokedUsersCreate!.token,
        body: { username: "other", password: "other-password", role: "admin" },
      },
      {
        method: "PUT",
        path: `/api/users/${targetUser!.id}`,
        token: revokedUsersUpdate!.token,
        body: { role: "admin" },
      },
      { method: "DELETE", path: `/api/users/${targetUser!.id}`, token: revokedUsersDelete!.token },
    ];
    for (const check of userChecks) {
      const res = await dispatch(handler, {
        method: check.method,
        path: check.path,
        headers: { authorization: `Bearer ${check.token}` },
        body: check.body,
      });
      expect(res.status, `${check.method} ${check.path}`).toBe(403);
      expect(service.validateToken(check.token), `${check.method} ${check.path}`).toBeNull();
    }
    expect(service.getUserByUsername("other")).toBeNull();
    expect(service.getUser(targetUser!.id)?.role).toBe("user");

    const internalRes = await dispatch(handler, {
      method: "POST",
      path: "/internal/validate-token",
      headers: { "x-internal-secret": "internal-secret" },
      body: { token: revokedInternal!.token },
    });
    expect(internalRes.status).toBe(200);
    expect(parseJson(internalRes)).toEqual({ valid: false });
    expect(service.validateToken(revokedInternal!.token)).toBeNull();

    // Healthy admin session still works on all of these routes.
    const healthyMe = await dispatch(handler, {
      method: "GET",
      path: "/api/auth/me",
      headers: { authorization: `Bearer ${healthyAdmin!.token}` },
    });
    expect(healthyMe.status).toBe(200);
    const healthyUsers = await dispatch(handler, {
      method: "GET",
      path: "/api/users",
      headers: { authorization: `Bearer ${healthyAdmin!.token}` },
    });
    expect(healthyUsers.status).toBe(200);
  });

  /**
   * The companion renewal key: the standing authority a signed-in companion
   * keeps once both single-use bootstrap tokens from the exchange are gone.
   */
  async function pairDevice(deviceId: string): Promise<void> {
    const pending = await requestDevicePairing(
      { deviceId, publicKey: `${deviceId}-public-key`, role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(pending.request.requestId, baseDir);
  }

  /**
   * Signs a companion in. It pairs under the id it named, as every real one
   * does on its first connect; a test about a key nobody paired says so.
   */
  async function signInCompanion(
    handler: PlayerOneAuthHttpHandler,
    deviceId = "sidekick-device-1",
    options: { pair?: boolean } = {},
  ): Promise<string> {
    const { code } = parseJson(await requestCode(handler, await signIn(handler))) as { code: string };
    const exchanged = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER, deviceId },
    });
    if (options.pair ?? true) {
      await pairDevice(deviceId);
    }
    return (parseJson(exchanged) as { companionKey: string }).companionKey;
  }

  async function companionBootstrap(
    handler: PlayerOneAuthHttpHandler,
    key: string | null,
    body: Record<string, unknown> = {},
  ): Promise<TestResponse> {
    return await dispatch(handler, {
      method: "POST",
      path: "/api/auth/companion/bootstrap",
      headers: key ? { authorization: `Bearer ${key}` } : {},
      body,
    });
  }

  it("renews a bootstrap token for a signed-in companion, in either role", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const key = await signInCompanion(handler);

    // Well past the ten minutes a bootstrap token lives: the key is what the
    // companion still has, and it is all it needs.
    clock += 60 * 60 * 1000;
    const operator = await companionBootstrap(handler, key);
    expect(operator.status).toBe(200);
    expect(parseJson(operator)).toEqual({
      bootstrapToken: "operator-bootstrap",
      bootstrapRole: "operator",
      gatewayUrl: "wss://gateway.example.test",
      user: { id: "seed-user", username: "admin", role: "admin" },
    });

    const node = await companionBootstrap(handler, key, { role: "node" });
    expect(node.status).toBe(200);
    expect(parseJson(node)).toMatchObject({ bootstrapToken: "node-bootstrap", bootstrapRole: "node" });

    // The key is not spent by use: that is the whole point of it.
    expect((await companionBootstrap(handler, key)).status).toBe(200);
  });

  /**
   * The exchange mints a key for the companion's device id before that device
   * has connected. Desktop apps and phone apps can mint an operator bootstrap
   * immediately while pairing settles, so an unpaired device renews within ten
   * minutes (`COMPANION_KEY_UNPAIRED_GRACE_MS`) and is refused after that.
   */
  it("renews an unpaired key within ten minutes for desktop, extension, and phone flows", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    // Desktop app (macOS / Windows): immediately requests operator bootstrap before the node pairs,
    // then pairs the node and continues renewing well past the initial ten-minute window.
    for (const platform of ["macos", "windows"]) {
      const { code } = parseJson(
        await requestCode(handler, sessionToken, {
          ...approval,
          platform,
          redirectUri: "http://127.0.0.1:53125/callback",
        }),
      ) as { code: string };
      const exchanged = parseJson(
        await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code, codeVerifier: VERIFIER, deviceId: `${platform}-node-1` },
        }),
      ) as { companionKey: string };
      expect((await companionBootstrap(handler, exchanged.companionKey)).status, platform).toBe(200);
      expect((await companionBootstrap(handler, exchanged.companionKey, { role: "node" })).status, platform).toBe(200);
      await pairDevice(`${platform}-node-1`);
      // Sign in again while paired, and after self-unpair (unpaired again), both renew immediately.
      const again = parseJson(
        await requestCode(handler, sessionToken, {
          ...approval,
          platform,
          redirectUri: "http://127.0.0.1:53125/callback",
        }),
      ) as { code: string };
      const reExchanged = parseJson(
        await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code: again.code, codeVerifier: VERIFIER, deviceId: `${platform}-node-1` },
        }),
      ) as { companionKey: string };
      expect((await companionBootstrap(handler, reExchanged.companionKey)).status, `${platform} re-sign-in`).toBe(200);
      await removePairedDevice(`${platform}-node-1`, baseDir, { revoke: false });
      const afterUnpair = parseJson(
        await requestCode(handler, sessionToken, {
          ...approval,
          platform,
          redirectUri: "http://127.0.0.1:53125/callback",
        }),
      ) as { code: string };
      const unpairExchanged = parseJson(
        await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code: afterUnpair.code, codeVerifier: VERIFIER, deviceId: `${platform}-node-1` },
        }),
      ) as { companionKey: string };
      const afterUnpairRes = await companionBootstrap(handler, unpairExchanged.companionKey);
      expect(afterUnpairRes.status, `${platform} after unpair`).toBe(200);
    }

    // Browser extension: self-return sign-in renews operator and node while node pairing settles.
    const extIssued = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-code",
      headers: { authorization: `Bearer ${sessionToken}`, origin: "https://instance.example" },
      body: { ...extensionApproval, redirectUri: "https://instance.example/connect-device" },
    });
    const { code: extCode } = parseJson(extIssued) as { code: string };
    const extExchanged = parseJson(
      await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code: extCode, codeVerifier: VERIFIER, deviceId: "ext-node-1" },
      }),
    ) as { companionKey: string };
    expect((await companionBootstrap(handler, extExchanged.companionKey)).status).toBe(200);
    await pairDevice("ext-node-1");

    // Phone browser redirect (iOS / Android): pairs as an operator app (never node), supports
    // unpaired first-connect fallback renewal, and continues renewing once paired.
    for (const [platform, clientId] of [
      ["ios", "player-one-ios"],
      ["android", "player-one-android"],
    ] as const) {
      const { code } = parseJson(
        await requestCode(handler, sessionToken, {
          ...approval,
          platform,
          redirectUri: "https://1p.dev/sidekick-app/connect",
        }),
      ) as { code: string };
      const exchanged = parseJson(
        await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code, codeVerifier: VERIFIER, deviceId: `${platform}-phone-1` },
        }),
      ) as { companionKey: string };
      expect((await companionBootstrap(handler, exchanged.companionKey)).status, platform).toBe(200);
      const pending = await requestDevicePairing(
        {
          deviceId: `${platform}-phone-1`,
          publicKey: `${platform}-phone-1-key`,
          clientId,
          role: "operator",
          scopes: [...PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES],
        },
        baseDir,
      );
      await approveDevicePairing(pending.request.requestId, baseDir);
      clock += 60 * 60 * 1000;
      expect((await companionBootstrap(handler, exchanged.companionKey)).status, `${platform} paired`).toBe(200);
    }
  });

  it("refuses a key for a device nobody ever paired from ten minutes on", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const key = await signInCompanion(handler, "an-id-nobody-pairs", { pair: false });

    clock += 10 * 60 * 1000 - 1;
    expect((await companionBootstrap(handler, key)).status).toBe(200);
    expect((await companionBootstrap(handler, key, { role: "node" })).status).toBe(200);
    clock += 1;
    const refused = await companionBootstrap(handler, key);
    expect(refused.status).toBe(401);
    expect(refused.body).toBe("");
    // Not for either role, and not a day later.
    expect((await companionBootstrap(handler, key, { role: "node" })).status).toBe(401);
    clock += 24 * 60 * 60 * 1000;
    expect((await companionBootstrap(handler, key)).status).toBe(401);
    expect((await companionBootstrap(handler, key, { role: "node" })).status).toBe(401);
  });

  it("binds node bootstrap tokens from device-exchange and companion/bootstrap to the device id", async () => {
    const service = await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      gatewayUrl: "wss://gateway.example.test",
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
    });
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);
    const { code } = parseJson(await requestCode(handler, sessionToken)) as { code: string };

    const exchanged = parseJson(
      await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code, codeVerifier: VERIFIER, deviceId: "companion-node-1" },
      }),
    ) as { bootstrapToken: string; operatorBootstrapToken: string; companionKey: string };

    const pairs = (token: string, deviceId: string, role: "node" | "operator") =>
      verifyDeviceBootstrapToken({
        token,
        deviceId,
        publicKey: `${deviceId}-public-key`,
        role,
        scopes: role === "node" ? [] : [...PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES],
        baseDir,
      });

    const refused = { ok: false, reason: "bootstrap_token_invalid" };
    const paired = { ok: true, userId: "seed-user", signInMethod: "loopback" };

    // The node bootstrap pairs companion-node-1 and no other device; the operator bootstrap still seeds a separate chat window.
    expect(await pairs(exchanged.bootstrapToken, "other-node", "node")).toEqual(refused);
    expect(await pairs(exchanged.bootstrapToken, "companion-node-1", "node")).toEqual(paired);
    expect(await pairs(exchanged.operatorBootstrapToken, "chat-window-1", "operator")).toEqual(paired);

    // Renewing role: "node" via companion/bootstrap also binds the token to companion-node-1.
    const renewedNode = parseJson(await companionBootstrap(handler, exchanged.companionKey, { role: "node" })) as {
      bootstrapToken: string;
    };
    expect(await pairs(renewedNode.bootstrapToken, "other-node", "node")).toEqual(refused);
    expect(await pairs(renewedNode.bootstrapToken, "companion-node-1", "node")).toEqual(paired);
  });

  it("mints no companion renewal key for reserved, non-companion, or other-user paired device ids", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const sessionToken = await signIn(handler);

    const canonical = resolveCanonicalGatewayDeviceIdentity(baseDir);
    const browserPending = await requestDevicePairing(
      {
        deviceId: "operator-browser-1",
        publicKey: "operator-browser-1-key",
        clientId: "player-one-control-ui",
        role: "operator",
        scopes: ["operator.admin"],
      },
      baseDir,
    );
    await approveDevicePairing(browserPending.request.requestId, baseDir);
    await markDevicePairingConnected("operator-browser-1", undefined, baseDir, { signedInUserId: "seed-user" });

    const bob = await service.createUser("bob", "bob-password", "user");
    const bobPending = await requestDevicePairing(
      { deviceId: "bob-node-1", publicKey: "bob-node-1-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(bobPending.request.requestId, baseDir);
    await markDevicePairingConnected("bob-node-1", undefined, baseDir, { signedInUserId: bob!.id });
    const bobKey = await service.issueCompanionKey({ userId: bob!.id, deviceId: "bob-node-1" });
    expect(bobKey).toBeTruthy();

    for (const deviceId of [canonical.deviceId, "operator-browser-1", "bob-node-1"]) {
      const { code } = parseJson(await requestCode(handler, sessionToken)) as { code: string };
      const exchanged = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code, codeVerifier: VERIFIER, deviceId },
      });
      expect(exchanged.status, deviceId).toBe(200);
      expect(parseJson(exchanged), deviceId).not.toHaveProperty("companionKey");
    }

    // Bob's existing renewal key on his paired device was not overwritten.
    expect((await companionBootstrap(handler, bobKey)).status).toBe(200);
  });

  it("keeps renewing a key for a device that is paired, however old the key", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const key = await signInCompanion(handler);

    clock += 90 * 24 * 60 * 60 * 1000;
    expect((await companionBootstrap(handler, key)).status).toBe(200);
  });

  it("refuses a bad role before the key, and an unknown key after it", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });

    const badRole = await companionBootstrap(handler, "crk_not-a-real-key", { role: "admin" });
    expect(badRole.status).toBe(400);
    expect(parseJson(badRole)).toEqual({ error: "Invalid request" });

    const unknown = await companionBootstrap(handler, "crk_not-a-real-key");
    expect(unknown.status).toBe(401);
    expect(unknown.body).toBe("");

    const anonymous = await companionBootstrap(handler, null);
    expect(anonymous.status).toBe(401);
  });

  it("ends the standing authority when the companion signs out", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const key = await signInCompanion(handler);

    const anonymous = await dispatch(handler, { method: "POST", path: "/api/auth/companion/logout" });
    expect(anonymous.status).toBe(401);

    const loggedOut = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/companion/logout",
      headers: { authorization: `Bearer ${key}` },
    });
    expect(loggedOut.status).toBe(200);
    expect(parseJson(loggedOut)).toEqual({ revoked: true });

    expect((await companionBootstrap(handler, key)).status).toBe(401);
    const again = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/companion/logout",
      headers: { authorization: `Bearer ${key}` },
    });
    expect(parseJson(again)).toEqual({ revoked: false });
  });

  it("replaces the key when the same computer signs in again", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const first = await signInCompanion(handler);
    const second = await signInCompanion(handler);

    expect(second).not.toBe(first);
    expect((await companionBootstrap(handler, first)).status).toBe(401);
    expect((await companionBootstrap(handler, second)).status).toBe(200);
  });

  it("takes the key away with the device on an admin revoke", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const key = await signInCompanion(handler);

    const revoked = await dispatch(handler, {
      method: "POST",
      path: "/api/devices/sidekick-device-1/revoke",
      headers: { authorization: `Bearer ${await signIn(handler)}` },
    });
    expect(revoked.status).toBe(200);
    expect(parseJson(revoked)).toEqual({ revoked: true });

    expect((await companionBootstrap(handler, key)).status).toBe(401);
  });

  it("mints no key for a companion that names no device", async () => {
    const service = await createDeviceCodeService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const { code } = parseJson(await requestCode(handler, await signIn(handler))) as { code: string };

    const exchanged = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER },
    });
    expect(exchanged.status).toBe(200);
    // There would be nothing to revoke it with, so there is no key at all.
    expect(parseJson(exchanged)).not.toHaveProperty("companionKey");
  });

  it("outlives the process that issued it, and 503s when no bootstrap can be minted", async () => {
    const key = await signInCompanion(createPlayerOneAuthHttpHandler({ service: await createDeviceCodeService() }));

    // A restarted gateway keeps no session tokens at all. The key is on disk,
    // bound to the pairing, so the companion is still signed in.
    const restarted = createPlayerOneAuthHttpHandler({ service: await createDeviceCodeService() });
    expect((await companionBootstrap(restarted, key)).status).toBe(200);

    const broken = createPlayerOneAuthHttpHandler({
      service: await createPlayerOneAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password",
        gatewayUrl: "wss://gateway.example.test",
        deviceBootstrapBaseDir: baseDir,
        now: () => clock,
        bootstrapIssuer: async () => {
          throw new Error("bootstrap store unavailable");
        },
      }),
    });
    const unavailable = await companionBootstrap(broken, key);
    expect(unavailable.status).toBe(503);
    expect(parseJson(unavailable)).toEqual({ error: "Bootstrap unavailable" });
  });

  it("spends the code rather than half-pairing when a bootstrap cannot be minted", async () => {
    const service = await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      gatewayUrl: "wss://gateway.example.test",
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
      bootstrapIssuer: async () => {
        throw new Error("bootstrap store unavailable");
      },
    });
    const handler = createPlayerOneAuthHttpHandler({ service });
    const { code } = parseJson(await requestCode(handler, await signIn(handler))) as { code: string };

    const exchanged = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code, codeVerifier: VERIFIER },
    });
    expect(exchanged.status).toBe(503);
    expect(parseJson(exchanged)).toEqual({ error: "Bootstrap unavailable" });
    expect(storedCodes()).toEqual({});
  });
});

describe("sign-in throttle", () => {
  // Documentation addresses (RFC 5737): public, so the gateway sees them directly.
  const ATTACKER = "203.0.113.7";
  const OPERATOR = "198.51.100.20";

  function attempt(
    handler: PlayerOneAuthHttpHandler,
    password: string,
    remoteAddress: string,
    options: { username?: string; headers?: Record<string, string> } = {},
  ) {
    return dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: options.username ?? "admin", password },
      headers: options.headers,
      remoteAddress,
    });
  }

  function throttled(mode: LoginThrottleMode, lines: string[] = []) {
    return createLoginThrottle({ mode, log: (line) => lines.push(line) });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("enforce", () => {
    it("refuses the 11th wrong password from one address without hashing it, and says how long to wait", async () => {
      const service = await createService();
      const login = vi.spyOn(service, "login");
      const lines: string[] = [];
      const handler = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttled("enforce", lines) });

      for (let i = 0; i < 10; i += 1) {
        expect((await attempt(handler, `guess-${i}`, ATTACKER)).status).toBe(401);
      }
      expect(login).toHaveBeenCalledTimes(10);

      const refused = await attempt(handler, "guess-10", ATTACKER);
      expect(refused.status).toBe(429);
      const retryAfter = Number(refused.headers["retry-after"]);
      expect(retryAfter).toBeGreaterThan(14 * 60);
      expect(parseJson(refused)).toEqual({ error: "Too many sign-in attempts", retryAfterSeconds: retryAfter });
      // A lockout that checked the password first would tell the guesser when it
      // was right, so the right one is refused here too, and nothing is hashed.
      expect((await attempt(handler, "admin-password", ATTACKER)).status).toBe(429);
      expect(login).toHaveBeenCalledTimes(10);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("sign-in locked");
      expect(lines[0]).toContain("via direct");
    });

    it("leaves the same account untouched from another address, and other accounts from the same one", async () => {
      const service = await createService();
      await service.createUser("member", "member-password");
      const handler = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttled("enforce") });
      for (let i = 0; i < 10; i += 1) {
        await attempt(handler, `guess-${i}`, ATTACKER);
      }
      expect((await attempt(handler, "guess-10", ATTACKER)).status).toBe(429);

      expect((await attempt(handler, "wrong-once", OPERATOR)).status).toBe(401);
      expect((await attempt(handler, "admin-password", OPERATOR)).status).toBe(200);
      expect((await attempt(handler, "member-password", ATTACKER, { username: "member" })).status).toBe(200);
    });

    it("lets the right password in again once the window has passed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const service = await createService();
      const handler = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttled("enforce") });
      for (let i = 0; i < 10; i += 1) {
        await attempt(handler, `typo-${i}`, OPERATOR);
      }
      expect((await attempt(handler, "admin-password", OPERATOR)).status).toBe(429);

      vi.setSystemTime(Date.now() + 15 * 60 * 1000 + 1000);
      expect((await attempt(handler, "admin-password", OPERATOR)).status).toBe(200);
    });

    it("counts only wrong passwords: right ones are never limited and clear the count", async () => {
      const service = await createService();
      const handler = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttled("enforce") });

      for (let i = 0; i < 15; i += 1) {
        expect((await attempt(handler, "admin-password", OPERATOR)).status).toBe(200);
      }
      for (let i = 0; i < 9; i += 1) {
        await attempt(handler, `typo-${i}`, OPERATOR);
      }
      expect((await attempt(handler, "admin-password", OPERATOR)).status).toBe(200);
      for (let i = 0; i < 9; i += 1) {
        expect((await attempt(handler, `typo-again-${i}`, OPERATOR)).status).toBe(401);
      }
      expect((await attempt(handler, "admin-password", OPERATOR)).status).toBe(200);
    });

    it("does not let a parallel burst past the limit while the first guesses are hashing", async () => {
      const service = await createService();
      const login = vi.spyOn(service, "login");
      const handler = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttled("enforce") });

      const statuses = (
        await Promise.all(Array.from({ length: 16 }, (_, i) => attempt(handler, `burst-${i}`, ATTACKER)))
      ).map((response) => response.status);
      expect(statuses.filter((status) => status === 401)).toHaveLength(10);
      expect(statuses.filter((status) => status === 429)).toHaveLength(6);
      expect(login).toHaveBeenCalledTimes(10);
    });

    it("refuses a visitor a trusted proxy named, and not the visitor behind it", async () => {
      const service = await createService();
      const handler = createPlayerOneAuthHttpHandler({
        service,
        loginThrottle: throttled("enforce"),
        resolveLoginClient: (req) => resolveLoginClient(req, { trustedProxies: ["10.0.0.0/8"] }),
      });
      const viaProxy = (client: string) => ({ headers: { "x-forwarded-for": client } });
      for (let i = 0; i < 10; i += 1) {
        await attempt(handler, `guess-${i}`, "10.0.0.5", viaProxy(ATTACKER));
      }
      expect((await attempt(handler, "guess-10", "10.0.0.5", viaProxy(ATTACKER))).status).toBe(429);
      // Same proxy socket, different visitor behind it.
      expect((await attempt(handler, "admin-password", "10.0.0.5", viaProxy(OPERATOR))).status).toBe(200);
    });

    it("never refuses where every visitor shares one address: loopback, or a proxy that is not trusted or names nobody", async () => {
      const service = await createService();
      const lines: string[] = [];
      const handler = createPlayerOneAuthHttpHandler({
        service,
        loginThrottle: throttled("enforce", lines),
        resolveLoginClient: (req) => resolveLoginClient(req, { trustedProxies: ["10.0.0.0/8"] }),
      });
      const shared: Array<[string, Record<string, string> | undefined, string]> = [
        ["127.0.0.1", undefined, "loopback"],
        ["10.0.0.5", undefined, "untrusted-proxy"],
        ["192.0.2.50", { "x-forwarded-for": ATTACKER }, "untrusted-proxy"],
      ];
      for (const [remoteAddress, headers, via] of shared) {
        for (let i = 0; i < 12; i += 1) {
          expect((await attempt(handler, `guess-${i}`, remoteAddress, { headers })).status).toBe(401);
        }
        expect((await attempt(handler, "admin-password", remoteAddress, { headers })).status).toBe(200);
        expect(lines.at(-1)).toContain(`would lock: account`);
        expect(lines.at(-1)).toContain(`via ${via}`);
      }
      expect(lines).toHaveLength(3);
    });
  });

  it("refuses nothing in warn mode, enforces by default, and writes one line naming neither address nor username", async () => {
    const service = await createService();
    const login = vi.spyOn(service, "login");
    const lines: string[] = [];
    const warned = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttled("warn", lines) });

    for (let i = 0; i < 25; i += 1) {
      expect((await attempt(warned, `guess-${i}`, ATTACKER)).status).toBe(401);
    }
    expect((await attempt(warned, "admin-password", ATTACKER)).status).toBe(200);
    expect(login).toHaveBeenCalledTimes(26);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[auth\] sign-in would lock: account [0-9a-f]{16} via direct, 10 wrong passwords in 15 min \(mode warn; limits reached since start: 1\)$/,
    );
    expect(lines[0]).not.toContain(ATTACKER);
    expect(lines[0]).not.toContain("admin");

    // No throttle given: the handler builds one in the default mode (enforce),
    // which returns 429 on the 11th wrong password from a direct address.
    const byDefault = createPlayerOneAuthHttpHandler({ service });
    for (let i = 0; i < 10; i += 1) {
      expect((await attempt(byDefault, `guess-${i}`, ATTACKER)).status).toBe(401);
    }
    const locked = await attempt(byDefault, "guess-10", ATTACKER);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    expect((await attempt(byDefault, "admin-password", ATTACKER)).status).toBe(429);
  });

  it("audits login successes, failures, and throttled refusals without logging secrets or raw failed usernames", async () => {
    const service = await createService();
    const throttle = createLoginThrottle({ mode: "enforce", maxFailures: 2, accountHashSecret: "audit-test-secret" });
    const handler = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttle });
    logInfoSpy.mockClear();
    logWarnSpy.mockClear();

    const secretPassword = "admin-password"; // secret-scan-ok: test credential
    const wrongPassword = "super-secret-wrong-guess"; // secret-scan-ok: test credential
    const leakedAsUsername = "accidental-secret-in-username-field"; // secret-scan-ok: test credential
    const plainAdminSha = createHash("sha256").update("admin").digest("hex").slice(0, 16);

    // 1. Missing credentials -> 401 + warn audit line
    const missing = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin" },
      remoteAddress: ATTACKER,
    });
    expect(missing.status).toBe(401);
    expect(logWarnSpy.mock.calls.map(([m]) => String(m))).toContainEqual(
      expect.stringContaining("player-one-auth: login failed (missing_credentials) via=direct"),
    );

    // 2. Wrong password with arbitrary username -> 401 + warn audit line with keyed hash, never raw username/password/IP
    logWarnSpy.mockClear();
    expect((await attempt(handler, wrongPassword, ATTACKER, { username: leakedAsUsername })).status).toBe(401);
    const failLines = logWarnSpy.mock.calls.map(([m]) => String(m));
    const expectedKeyedHash = throttle.hashAccount(leakedAsUsername);
    expect(failLines).toContainEqual(
      `player-one-auth: login failed (invalid_credentials) account=${expectedKeyedHash} via=direct`,
    );
    for (const line of failLines) {
      expect(line).not.toContain(wrongPassword);
      expect(line).not.toContain(leakedAsUsername);
      expect(line).not.toContain(ATTACKER);
    }

    // 3. Throttled refusal -> 429 + warn audit line using keyed hash (not plain SHA-256)
    logWarnSpy.mockClear();
    expect((await attempt(handler, wrongPassword, ATTACKER)).status).toBe(401);
    expect((await attempt(handler, wrongPassword, ATTACKER)).status).toBe(401);
    expect((await attempt(handler, wrongPassword, ATTACKER)).status).toBe(429);
    const throttledLines = logWarnSpy.mock.calls.map(([m]) => String(m));
    const adminKeyedHash = throttle.hashAccount("admin");
    expect(adminKeyedHash).not.toBe(plainAdminSha);
    expect(throttledLines).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^player-one-auth: login refused \\(throttled\\) account=${adminKeyedHash} via=direct retryAfterSeconds=\\d+$`,
        ),
      ),
    );
    for (const line of throttledLines) {
      expect(line).not.toContain(plainAdminSha);
      expect(line).not.toContain(wrongPassword);
      expect(line).not.toContain(ATTACKER);
    }

    // 4. Successful login -> 200 + info audit line without password, session token, or bootstrap token
    logInfoSpy.mockClear();
    const ok = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin", password: secretPassword, deviceId: "browser-audit-1" },
      remoteAddress: OPERATOR,
    });
    expect(ok.status).toBe(200);
    const okBody = parseJson(ok) as { token: string; bootstrapToken: string };
    const infoLines = logInfoSpy.mock.calls.map(([m]) => String(m));
    expect(infoLines).toContainEqual(
      "player-one-auth: login succeeded user=admin (seed-user) role=admin device=browser-audit-1 via=direct",
    );
    for (const line of infoLines) {
      expect(line).not.toContain(secretPassword);
      expect(line).not.toContain(okBody.token);
      expect(line).not.toContain(okBody.bootstrapToken);
      expect(line).not.toContain(OPERATOR);
    }
    throttle.dispose();
  });

  it("rate-limits /api/auth/device-exchange per IP on failures and floods without blocking phone QR pending polls", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "player-one-auth-exchange-rl-"));
    try {
      const service = await createPlayerOneAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password",
        deviceBootstrapBaseDir: dir,
        bootstrapIssuer: async () => "bootstrap-token",
      });
      const handler = createPlayerOneAuthHttpHandler({
        service,
        resolveLoginClient: (req) => resolveLoginClient(req, { trustedProxies: ["10.0.0.0/8"] }),
      });

      const verifier = "phone-qr-verifier-long-enough-for-pkce-s256-check-1";
      const code = await service.issueDeviceCode({
        userId: "seed-user",
        state: "state-value-long-enough-1",
        challenge: deriveCodeChallenge(verifier),
        redirectUri: "https://1p.dev/sidekick-app/connect",
        deviceName: "Pixel",
        platform: "android",
        ownOrigin: null,
        approveAfterClaim: true,
      });
      expect(code).toBeTruthy();

      // 1. Repeated invalid device-exchange attempts from one direct IP trigger 429 after 10 failures.
      for (let i = 0; i < 10; i += 1) {
        const res = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code: `bad-code-${i}`, codeVerifier: verifier },
          remoteAddress: ATTACKER,
        });
        expect(res.status).toBe(400);
      }
      const blocked = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code: "bad-code-10", codeVerifier: verifier },
        remoteAddress: ATTACKER,
      });
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

      // 2. Two phones behind the same trusted-proxy IP polling `202 pending` every 2s
      // over two minutes (~120 polls total) never trip either rate bucket.
      const verifierTwo = "phone-qr-verifier-long-enough-for-pkce-s256-check-2";
      const codeTwo = await service.issueDeviceCode({
        userId: "seed-user",
        state: "state-value-long-enough-2",
        challenge: deriveCodeChallenge(verifierTwo),
        redirectUri: "https://1p.dev/sidekick-app/connect",
        deviceName: "iPhone",
        platform: "ios",
        ownOrigin: null,
        approveAfterClaim: true,
      });
      expect(codeTwo).toBeTruthy();

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.now();
        for (let tick = 0; tick < 60; tick += 1) {
          vi.setSystemTime(start + tick * 2_000);
          const pollA = await dispatch(handler, {
            method: "POST",
            path: "/api/auth/device-exchange",
            body: { code, codeVerifier: verifier, deviceId: "phone-1", deviceName: "Pixel" },
            remoteAddress: "10.0.0.5",
            headers: { "x-forwarded-for": OPERATOR },
          });
          const pollB = await dispatch(handler, {
            method: "POST",
            path: "/api/auth/device-exchange",
            body: { code: codeTwo, codeVerifier: verifierTwo, deviceId: "phone-2", deviceName: "iPhone" },
            remoteAddress: "10.0.0.5",
            headers: { "x-forwarded-for": OPERATOR },
          });
          expect(pollA.status).toBe(202);
          expect(pollB.status).toBe(202);
        }
      } finally {
        vi.useRealTimers();
      }

      // 3. Request-rate flooding past maxRequests on non-pending outcomes returns 429.
      const tightExchange = createDeviceExchangeThrottle({ maxRequests: 4, maxFailures: 10 });
      const floodHandler = createPlayerOneAuthHttpHandler({ service, deviceExchangeThrottle: tightExchange });
      for (let i = 0; i < 4; i += 1) {
        const bad = await dispatch(floodHandler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code: `flood-code-${i}`, codeVerifier: verifier },
          remoteAddress: OPERATOR,
        });
        expect(bad.status).toBe(400);
      }
      const flooded = await dispatch(floodHandler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code: "flood-code-4", codeVerifier: verifier },
        remoteAddress: OPERATOR,
      });
      expect(flooded.status).toBe(429);
      expect(Number(flooded.headers["retry-after"])).toBeGreaterThan(0);
      tightExchange.dispose();

      // 4. Loopback and untrusted-proxy never lock out shared tunnels or unconfigured proxies.
      for (let i = 0; i < 12; i += 1) {
        const localRes = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code: `bad-local-${i}`, codeVerifier: verifier },
          remoteAddress: "127.0.0.1",
        });
        expect(localRes.status).toBe(400);
      }

      // 5. Loosening via mode="warn" disables 429 enforcement on device-exchange too.
      const warnHandler = createPlayerOneAuthHttpHandler({
        service,
        loginThrottle: createLoginThrottle({ mode: "warn" }),
      });
      for (let i = 0; i < 12; i += 1) {
        const res = await dispatch(warnHandler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code: `bad-warn-${i}`, codeVerifier: verifier },
          remoteAddress: ATTACKER,
        });
        expect(res.status).toBe(400);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses /api/auth/refresh for a revoked device, ends its session, and mints no bootstrap token", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "player-one-auth-revoked-refresh-"));
    try {
      const bootstrapIssuer = vi.fn(async () => "bootstrap-token");
      const service = await createPlayerOneAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password",
        deviceBootstrapBaseDir: dir,
        bootstrapIssuer,
      });
      const handler = createPlayerOneAuthHttpHandler({ service });

      // Pair two browser devices and sign in with both, plus one unbound session.
      for (const deviceId of ["revoked-browser", "token-revoked-browser", "healthy-browser"]) {
        const pending = await requestDevicePairing(
          { deviceId, publicKey: `pub-${deviceId}`, role: "operator", scopes: ["operator.admin"] },
          dir,
        );
        await approveDevicePairing(pending.request.requestId, dir);
      }

      const revokedSession = await service.login("admin", "admin-password", "revoked-browser");
      const tokenRevokedSession = await service.login("admin", "admin-password", "token-revoked-browser");
      const healthySession = await service.login("admin", "admin-password", "healthy-browser");
      const unboundSession = await service.login("admin", "admin-password");
      expect(revokedSession && tokenRevokedSession && healthySession && unboundSession).toBeTruthy();

      // Revoke devices directly in the pairing store (e.g. CLI or failed UI cascade).
      await removePairedDevice("revoked-browser", dir, { revoke: true });
      await revokeDeviceToken({ deviceId: "token-revoked-browser", role: "operator", baseDir: dir });

      bootstrapIssuer.mockClear();

      // Both revoked devices are refused 401 on refresh, emit no bootstrap token, and their sessions are deleted.
      for (const session of [revokedSession!, tokenRevokedSession!]) {
        const res = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/refresh",
          headers: { authorization: `Bearer ${session.token}` },
        });
        expect(res.status).toBe(401);
        expect(res.body).toBe("");
        expect(service.validateToken(session.token)).toBeNull();
        // Subsequent refresh also answers 401.
        const retry = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/refresh",
          headers: { authorization: `Bearer ${session.token}` },
        });
        expect(retry.status).toBe(401);
      }
      expect(bootstrapIssuer).not.toHaveBeenCalled();

      // Unrevoked device and unbound session continue to refresh 200 normally.
      const healthyRes = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/refresh",
        headers: { authorization: `Bearer ${healthySession!.token}` },
      });
      expect(healthyRes.status).toBe(200);
      const unboundRes = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/refresh",
        headers: { authorization: `Bearer ${unboundSession!.token}` },
      });
      expect(unboundRes.status).toBe(200);
      expect(bootstrapIssuer).toHaveBeenCalledTimes(2);
      // The last refreshes save the sessions in the background: the folder goes only after that.
      await service.whenSessionsPersisted();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts and logs nothing when off", async () => {
    const service = await createService();
    const lines: string[] = [];
    const handler = createPlayerOneAuthHttpHandler({ service, loginThrottle: throttled("off", lines) });
    for (let i = 0; i < 12; i += 1) {
      expect((await attempt(handler, `guess-${i}`, ATTACKER)).status).toBe(401);
    }
    expect((await attempt(handler, "admin-password", ATTACKER)).status).toBe(200);
    expect(lines).toEqual([]);
  });
});

/**
 * Sign in with Player One, over a fake OIDC client: the three routes, the
 * password refusal, the status the login page reads, and sign-out ending the
 * auth server session too.
 */
describe("sign in with Player One", () => {
  const REDIRECT_URI = "https://instance.example.test/api/auth/oidc/callback";
  const LOGIN_URL = "https://instance.example.test/login";
  /** A second registered callback: the operator's Vite dev server, which proxies `/api` to the instance. */
  const DEV_ORIGIN = "https://localhost:3248";
  const DEV_REDIRECT_URI = `${DEV_ORIGIN}/api/auth/oidc/callback`;
  const DEV_LOGIN_URL = `${DEV_ORIGIN}/login`;
  const VERIFIER = "browser-verifier-that-is-long-enough-for-pkce-s256-1";
  const CHALLENGE = deriveCodeChallenge(VERIFIER);

  type FakeOidc = PlayerOneOidcClient & {
    exchanges: Array<{
      callbackQuery: string;
      redirectUri: string;
      codeVerifier: string;
      expectedState: string;
      expectedNonce: string;
    }>;
    revoked: string[];
    endSessions: Array<{ idToken: string; state: string; redirectUri: string }>;
    status: PlayerOneOidcStatus;
    /** Whether the issuer's discovery lists the token-exchange grant, as `offersTokenExchange` answers. */
    tokenExchange: boolean;
    exchangeError: Error | null;
    claims: { sub: string; email?: string | null; name?: string | null; appRole?: string | null };
  };

  function createFakeOidc(): FakeOidc {
    let counter = 0;
    const fake: FakeOidc = {
      redirectUris: [REDIRECT_URI, DEV_REDIRECT_URI],
      exchanges: [],
      revoked: [],
      endSessions: [],
      status: { ready: true },
      tokenExchange: true,
      exchangeError: null,
      claims: { sub: "guid-1", email: "ann@example.com", name: "Ann", appRole: null },
      // The handler draws the state first, then the nonce, then the verifier.
      randomState: () => `state-${++counter}`,
      randomNonce: () => `nonce-${counter}`,
      randomCodeVerifier: () => `verifier-${counter}`,
      codeChallenge: async (verifier) => deriveCodeChallenge(verifier),
      probe: async () => fake.status,
      buildAuthorizationUrl: async (params) =>
        `https://auth.example.test/connect/authorize?${new URLSearchParams({
          state: params.state,
          nonce: params.nonce,
          code_challenge: params.codeChallenge,
          redirect_uri: params.redirectUri,
          ...(params.prompt ? { prompt: params.prompt } : {}),
        }).toString()}`,
      exchangeCode: async (params) => {
        fake.exchanges.push(params);
        if (fake.exchangeError) {
          throw fake.exchangeError;
        }
        return {
          tokens: { refreshToken: "rt-1", idToken: "id-token-1", accessTokenExpiresAtMs: clock + 300_000 },
          claims: fake.claims,
        };
      },
      refresh: async () => ({
        ok: true,
        tokens: { refreshToken: "rt-2", idToken: null, accessTokenExpiresAtMs: clock + 300_000 },
      }),
      buildEndSessionUrl: async (params) => {
        fake.endSessions.push(params);
        return `https://auth.example.test/connect/logout?${new URLSearchParams({
          id_token_hint: params.idToken,
          // As the real adapter does: `/login` under the redirect URI the handler chose.
          post_logout_redirect_uri: `${new URL(params.redirectUri).origin}/login`,
          state: params.state,
        }).toString()}`;
      },
      revoke: async (token) => {
        fake.revoked.push(token);
      },
      verifyPlatformToken: async () => ({ ok: false, reason: "unavailable", detail: "unused" }),
      offersTokenExchange: async () => fake.tokenExchange,
    };
    return fake;
  }

  let baseDir: string;
  let clock = 0;
  let oidc: FakeOidc;
  let service: PlayerOneAuthService;
  let handler: PlayerOneAuthHttpHandler;

  beforeEach(async () => {
    baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-http-oidc-"));
    clock = 1_700_000_000_000;
    oidc = createFakeOidc();
    service = await createPlayerOneAuthService({
      env: {},
      platformSignIn: true,
      gatewayUrl: "wss://gateway.example.test",
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
      bootstrapIssuer: async ({ roles }) => `${roles.join("+")}-bootstrap`,
    });
    handler = createPlayerOneAuthHttpHandler({ service, oidc, now: () => new Date(clock) });
  });

  afterEach(async () => {
    await service.whenSessionsPersisted();
    rmSync(baseDir, { recursive: true, force: true });
  });

  async function start(
    query = `code_challenge=${CHALLENGE}`,
    from: { headers?: Record<string, string>; remoteAddress?: string } = {},
    via: PlayerOneAuthHttpHandler = handler,
  ): Promise<{ response: TestResponse; state: string }> {
    const response = await dispatch(via, { path: `/api/auth/oidc/start?${query}`, ...from });
    const state = response.headers.location ? (new URL(response.headers.location).searchParams.get("state") ?? "") : "";
    return { response, state };
  }

  async function callback(query: string, headers: Record<string, string> = {}): Promise<TestResponse> {
    return await dispatch(handler, { path: `/api/auth/oidc/callback?${query}`, headers });
  }

  function completionCode(response: TestResponse): string {
    return new URL(response.headers.location).searchParams.get("code") ?? "";
  }

  async function complete(body: Record<string, unknown>): Promise<TestResponse> {
    return await dispatch(handler, { method: "POST", path: "/api/auth/oidc/complete", body });
  }

  it("is absent, and the password form stays, when the platform is not configured", async () => {
    const passwordService = await createService();
    const passwordHandler = createPlayerOneAuthHttpHandler({ service: passwordService });
    for (const [method, route] of [
      ["GET", "/api/auth/oidc/start?code_challenge=x"],
      ["GET", "/api/auth/oidc/callback?code=x&state=y"],
      ["POST", "/api/auth/oidc/complete"],
    ] as const) {
      const response = await dispatch(passwordHandler, {
        method,
        path: route,
        body: method === "POST" ? {} : undefined,
      });
      expect(response.claimed, route).toBe(true);
      expect(response.status, route).toBe(404);
    }
    const login = await dispatch(passwordHandler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin", password: "admin-password" },
    });
    expect(login.status).toBe(200);
  });

  it("refuses the password route before reading a body, and reports platform sign-in on gateway-status", async () => {
    const login = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      rawBody: "this is not json",
      headers: { "content-type": "application/json" },
    });
    expect(login.status).toBe(403);
    expect(parseJson(login)).toEqual({ error: "password_login_disabled" });

    const ready = await dispatch(handler, { path: "/api/auth/gateway-status" });
    expect(parseJson(ready)).toEqual({
      gatewayReachable: true,
      gatewayUrl: "wss://gateway.example.test",
      signIn: {
        methods: ["platform"],
        platform: { ready: true },
        // A hosted gateway on a platform that mints instance tokens takes them on the connect frame; a phone reads this
        // before it sends one. The password install above says nothing, which is how a phone knows not to.
        platformToken: true,
        deviceCode: {
          platforms: ["windows", "macos", "linux", "browser", "ios", "android"],
          appRedirects: ["dev.1p.sidekick:/connect", "https://1p.dev/sidekick-app/connect"],
        },
      },
    });

    oidc.status = { ready: false, error: PLAYER_ONE_OIDC_UNAVAILABLE_REASONS.issuer_unreachable };
    const unavailable = await dispatch(handler, { path: "/api/auth/gateway-status" });
    expect(parseJson(unavailable)).toMatchObject({
      signIn: {
        methods: ["platform"],
        platform: { ready: false, error: "The Player One auth server could not be reached." },
      },
    });
  });

  it("advertises instance tokens on gateway-status only while the platform's discovery offers token exchange", async () => {
    // A platform from before the exchange (production on v1.0.385) mints none, so a phone told `true` there would try
    // an exchange that cannot succeed instead of pairing.
    oidc.tokenExchange = false;
    const before = parseJson(await dispatch(handler, { path: "/api/auth/gateway-status" }));
    expect(before).toMatchObject({
      signIn: { methods: ["platform"], platform: { ready: true }, platformToken: false },
    });

    oidc.tokenExchange = true;
    const after = parseJson(await dispatch(handler, { path: "/api/auth/gateway-status" }));
    expect(after).toMatchObject({ signIn: { platformToken: true } });
  });

  it("says no instance tokens on gateway-status when the owner turned device sign-in through the platform off", async () => {
    // `gateway.auth.platformDeviceSignIn: false` on an install with sign-in with Player One: the page still signs people
    // in through the platform, and phones pair the old way.
    oidc.tokenExchange = true;
    const off = createPlayerOneAuthHttpHandler({
      service,
      oidc,
      platformDeviceSignIn: false,
      now: () => new Date(clock),
    });
    expect(parseJson(await dispatch(off, { path: "/api/auth/gateway-status" }))).toMatchObject({
      signIn: { methods: ["platform"], platform: { ready: true }, platformToken: false },
    });
  });

  it("starts a flow with the page's challenge and sends the browser to the auth server", async () => {
    const { response, state } = await start();
    expect(response.status).toBe(302);
    expect(response.headers["cache-control"]).toBe("no-store");
    const authorize = new URL(response.headers.location);
    expect(authorize.origin).toBe("https://auth.example.test");
    expect(state).toBe("state-1");
    expect(authorize.searchParams.get("nonce")).toBe("nonce-1");
    expect(authorize.searchParams.get("code_challenge")).toBe(deriveCodeChallenge("verifier-1"));
    // No origin named: the default callback, the first configured.
    expect(authorize.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(authorize.searchParams.has("prompt")).toBe(false);

    const another = await start(`code_challenge=${CHALLENGE}&prompt=login`);
    expect(new URL(another.response.headers.location).searchParams.get("prompt")).toBe("login");
  });

  it("remembers who started a flow when that can be believed, so a flood from one address evicts only its own", async () => {
    const direct = await start(undefined, { remoteAddress: "198.51.100.7" });
    expect(service.takeOidcFlow(direct.state)).toMatchObject({ client: "198.51.100.7" });
    const loopback = await start(undefined, { remoteAddress: "127.0.0.1" });
    expect(service.takeOidcFlow(loopback.state)).toMatchObject({ client: null });
    const behindUntrustedProxy = await start(undefined, {
      remoteAddress: "203.0.113.9",
      headers: { "x-forwarded-for": "198.51.100.7" },
    });
    expect(service.takeOidcFlow(behindUntrustedProxy.state)).toMatchObject({ client: null });
    const trusting = createPlayerOneAuthHttpHandler({
      service,
      oidc,
      now: () => new Date(clock),
      resolveLoginClient: (req) => resolveLoginClient(req, { trustedProxies: ["10.0.0.0/8"] }),
    });
    const named = await start(
      undefined,
      { remoteAddress: "10.0.0.5", headers: { "x-forwarded-for": "198.51.100.7" } },
      trusting,
    );
    expect(service.takeOidcFlow(named.state)).toMatchObject({ client: "198.51.100.7" });

    // Ann starts, then one address starts a thousand flows inside her ten
    // minutes. The flood evicts its own; her state still answers.
    const ann = await start(undefined, { remoteAddress: "198.51.100.7" });
    const flood: string[] = [];
    for (let index = 0; index < PLAYER_ONE_OIDC_PENDING_MAX; index += 1) {
      flood.push((await start(undefined, { remoteAddress: "203.0.113.9" })).state);
    }
    expect((await callback(`code=c&state=${flood[0]}`)).headers.location).toBe(`${LOGIN_URL}?error=state_invalid`);
    const finished = await callback(`code=c&state=${ann.state}`);
    expect(finished.status).toBe(302);
    expect(new URL(finished.headers.location).searchParams.has("code")).toBe(true);
  });

  it("refuses a missing, malformed or oversized challenge and any other prompt", async () => {
    for (const query of [
      "",
      "code_challenge=",
      `code_challenge=${CHALLENGE.slice(0, 42)}`,
      `code_challenge=${CHALLENGE}A`,
      `code_challenge=${CHALLENGE.slice(0, 40)}%2B%2F%3D`,
      `code_challenge=${"A".repeat(10_000)}`,
      `code_challenge=${CHALLENGE}&prompt=none`,
      `code_challenge=${CHALLENGE}&prompt=consent`,
      `code_challenge=${CHALLENGE}&prompt=`,
    ]) {
      const { response } = await start(query);
      expect(response.status, query).toBe(400);
      expect(parseJson(response)).toEqual({ error: "Invalid request" });
    }
  });

  it("sends the browser to the login page with sign_in_failed when the auth server cannot be reached", async () => {
    oidc.buildAuthorizationUrl = async () => {
      throw new PlayerOneOidcError("not_ready", "discovery failed");
    };
    const { response } = await start();
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`${LOGIN_URL}?error=sign_in_failed`);
  });

  it("completes a sign-in: callback, one-time code, then the login shape bound to the browser's device", async () => {
    const { state } = await start();
    const answered = await callback(`code=auth-code-1&state=${state}`);
    expect(answered.status).toBe(302);
    expect(answered.headers["cache-control"]).toBe("no-store");
    const location = new URL(answered.headers.location);
    expect(location.origin + location.pathname).toBe(LOGIN_URL);
    const code = completionCode(answered);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(oidc.exchanges).toEqual([
      {
        callbackQuery: `?code=auth-code-1&state=${state}`,
        redirectUri: REDIRECT_URI,
        codeVerifier: "verifier-1",
        expectedState: state,
        expectedNonce: "nonce-1",
      },
    ]);
    expect(service.getUser("guid-1")).toMatchObject({ username: "ann@example.com", role: "admin", isSeedUser: false });

    const completed = await complete({ code, codeVerifier: VERIFIER, deviceId: "browser-1" });
    expect(completed.status).toBe(200);
    const body = parseJson(completed) as Record<string, unknown>;
    expect(body).toEqual({
      token: expect.any(String),
      bootstrapToken: "operator-bootstrap",
      bootstrapRole: "operator",
      gatewayUrl: "wss://gateway.example.test",
      expiresInMs: service.sessionLifetimeMs,
      user: { id: "guid-1", username: "ann@example.com", role: "admin" },
    });
    expect(JSON.stringify(body)).not.toContain("rt-1");
    expect(JSON.stringify(body)).not.toContain("id-token-1");
    const token = body.token as string;
    expect(service.getUserByDeviceId("browser-1")?.id).toBe("guid-1");
    expect(service.getPlatformSession(token)).toEqual({
      refreshToken: "rt-1",
      idToken: "id-token-1",
      accessTokenExpiresAtMs: clock + 300_000,
    });

    const me = await dispatch(handler, { path: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(parseJson(me)).toEqual({ id: "guid-1", username: "ann@example.com", role: "admin" });

    // The code is spent.
    const replay = await complete({ code, codeVerifier: VERIFIER, deviceId: "browser-2" });
    expect(replay.status).toBe(400);
    expect(parseJson(replay)).toEqual({ error: "Invalid or expired code" });
    expect(service.getUserByDeviceId("browser-2")).toBeNull();
  });

  it("comes back to the page's own origin when that is a registered callback: a dev-server sign-in lands on the dev server", async () => {
    const fromDev = `code_challenge=${CHALLENGE}&origin=${encodeURIComponent(DEV_ORIGIN)}`;
    const { response, state } = await start(fromDev);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.location).searchParams.get("redirect_uri")).toBe(DEV_REDIRECT_URI);

    // The callback reaches the gateway on the instance's own host (the dev
    // server proxies /api there); the page it lands on is the dev server's.
    const answered = await callback(`code=auth-code-1&state=${state}`, {
      host: "instance.example.test",
      origin: "https://instance.example.test",
    });
    expect(answered.status).toBe(302);
    const location = new URL(answered.headers.location);
    expect(location.origin + location.pathname).toBe(DEV_LOGIN_URL);
    expect(oidc.exchanges).toEqual([expect.objectContaining({ redirectUri: DEV_REDIRECT_URI })]);
    const completed = await complete({
      code: completionCode(answered),
      codeVerifier: VERIFIER,
      deviceId: "dev-browser",
    });
    expect(completed.status).toBe(200);
    expect(service.getUserByDeviceId("dev-browser")?.id).toBe("guid-1");

    // A refusal and a failed exchange land there too.
    const refused = await start(fromDev);
    expect((await callback(`error=access_denied&state=${refused.state}`)).headers.location).toBe(
      `${DEV_LOGIN_URL}?error=access_denied`,
    );
    oidc.exchangeError = new PlayerOneOidcError("invalid_grant", "code exchange failed: invalid_grant (HTTP 400)");
    const failed = await start(fromDev);
    expect((await callback(`code=c&state=${failed.state}`)).headers.location).toBe(
      `${DEV_LOGIN_URL}?error=exchange_failed`,
    );
    oidc.exchangeError = null;

    // And so does a start the auth server could not answer.
    oidc.buildAuthorizationUrl = async () => {
      throw new PlayerOneOidcError("not_ready", "discovery failed");
    };
    expect((await start(fromDev)).response.headers.location).toBe(`${DEV_LOGIN_URL}?error=sign_in_failed`);
  });

  it("takes the default callback for an origin that is not registered, malformed or absent: the parameter only picks from the list", async () => {
    for (const origin of [
      "https://evil.example.test",
      `${DEV_ORIGIN}.evil.example.test`,
      `${DEV_ORIGIN}/`,
      `${DEV_ORIGIN}?x=1`,
      DEV_REDIRECT_URI,
      "http://localhost:3248",
      "https://localhost",
      "HTTPS://LOCALHOST:3248",
      "localhost:3248",
      "null",
      "",
      "javascript:alert(1)",
      `${DEV_ORIGIN}\u0000`,
      "x".repeat(10_000),
    ]) {
      const { response, state } = await start(`code_challenge=${CHALLENGE}&origin=${encodeURIComponent(origin)}`);
      expect(response.status, origin).toBe(302);
      expect(new URL(response.headers.location).searchParams.get("redirect_uri"), origin).toBe(REDIRECT_URI);
      const answered = await callback(`code=c&state=${state}`);
      expect(answered.headers.location.startsWith(`${LOGIN_URL}?code=`), origin).toBe(true);
    }
    expect(oidc.exchanges.length).toBeGreaterThan(0);
    expect(oidc.exchanges.every((exchange) => exchange.redirectUri === REDIRECT_URI)).toBe(true);
  });

  it("reads the page's origin off the flow, never off the callback: its host, origin header and query pick nothing", async () => {
    // Started without an origin: the default, whatever the callback claims.
    const plain = await start();
    const steered = await callback(`code=c&state=${plain.state}&origin=${encodeURIComponent(DEV_ORIGIN)}`, {
      host: "localhost:3248",
      origin: DEV_ORIGIN,
      referer: `${DEV_ORIGIN}/login`,
      "x-forwarded-proto": "https",
    });
    expect(steered.headers.location.startsWith(`${LOGIN_URL}?code=`)).toBe(true);
    expect(oidc.exchanges.at(-1)).toMatchObject({ redirectUri: REDIRECT_URI });

    // Started from the dev server: the dev server, whatever the callback claims.
    const dev = await start(`code_challenge=${CHALLENGE}&origin=${encodeURIComponent(DEV_ORIGIN)}`);
    const hijacked = await callback(
      `code=c&state=${dev.state}&origin=${encodeURIComponent("https://evil.example.test")}`,
      {
        host: "evil.example.test",
        origin: "https://evil.example.test",
      },
    );
    expect(hijacked.headers.location.startsWith(`${DEV_LOGIN_URL}?code=`)).toBe(true);
    expect(oidc.exchanges.at(-1)).toMatchObject({ redirectUri: DEV_REDIRECT_URI });

    // No flow at all: the default's page, with nothing from the request on it.
    const stray = await callback(`code=c&state=never-started&origin=${encodeURIComponent(DEV_ORIGIN)}`, {
      host: "localhost:3248",
      origin: DEV_ORIGIN,
    });
    expect(stray.headers.location).toBe(`${LOGIN_URL}?error=state_invalid`);
  });

  it("mints the node bootstrap on request, and maps app_role onto the runtime role", async () => {
    oidc.claims = { sub: "guid-2", email: "bob@example.com", appRole: "member" };
    const { state } = await start();
    const code = completionCode(await callback(`code=c&state=${state}`));
    const completed = await complete({ code, codeVerifier: VERIFIER, deviceId: "companion-1", role: "node" });
    expect(parseJson(completed)).toMatchObject({
      bootstrapRole: "node",
      bootstrapToken: "node-bootstrap",
      user: { role: "user" },
    });
  });

  it("asks the plan source after a platform sign-in completes, in the background, and not before (A-1201-11)", async () => {
    plans.runClaimPlayerOnePlanCheck.mockClear();
    const { state } = await start();
    expect(plans.runClaimPlayerOnePlanCheck).not.toHaveBeenCalled();
    const answered = await callback(`code=c&state=${state}`);
    expect(answered.status).toBe(302);
    expect(plans.runClaimPlayerOnePlanCheck).toHaveBeenCalledTimes(1);
  });

  it("refuses a completion with the wrong verifier, and spends the code doing so", async () => {
    const { state } = await start();
    const code = completionCode(await callback(`code=c&state=${state}`));
    const wrong = await complete({
      code,
      codeVerifier: "another-verifier-that-is-long-enough-for-pkce-s256",
      deviceId: "browser-1",
    });
    expect(wrong.status).toBe(400);
    expect(parseJson(wrong)).toEqual({ error: "Invalid or expired code" });
    const right = await complete({ code, codeVerifier: VERIFIER, deviceId: "browser-1" });
    expect(right.status).toBe(400);
    expect(service.getUserByDeviceId("browser-1")).toBeNull();
  });

  it("refuses a completion code after two minutes, an unknown one, and a malformed request", async () => {
    const { state } = await start();
    const code = completionCode(await callback(`code=c&state=${state}`));
    clock += PLAYER_ONE_OIDC_COMPLETION_TTL_MS + 1;
    const late = await complete({ code, codeVerifier: VERIFIER, deviceId: "browser-1" });
    expect(late.status).toBe(400);
    expect(parseJson(late)).toEqual({ error: "Invalid or expired code" });

    const unknown = await complete({ code: "never-issued", codeVerifier: VERIFIER, deviceId: "browser-1" });
    expect(parseJson(unknown)).toEqual({ error: "Invalid or expired code" });

    for (const body of [
      {},
      { code, codeVerifier: VERIFIER },
      { code, codeVerifier: VERIFIER, deviceId: "" },
      { code, codeVerifier: VERIFIER, deviceId: 42 },
      { code, codeVerifier: VERIFIER, deviceId: "x".repeat(201) },
      { code, codeVerifier: "short", deviceId: "browser-1" },
      { code, codeVerifier: VERIFIER, deviceId: "browser-1", role: "admin" },
      { code: "not base64url!", codeVerifier: VERIFIER, deviceId: "browser-1" },
      { code: "a".repeat(257), codeVerifier: VERIFIER, deviceId: "browser-1" },
      { code: 7, codeVerifier: VERIFIER, deviceId: "browser-1" },
    ]) {
      const response = await complete(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(parseJson(response), JSON.stringify(body)).toEqual({ error: "Invalid request" });
    }
    const notJson = await dispatch(handler, { method: "POST", path: "/api/auth/oidc/complete", rawBody: "[1,2]" });
    expect(notJson.status).toBe(400);
  });

  it("refuses a callback whose state is unknown, forged, replayed or missing", async () => {
    const { state } = await start();
    for (const query of [
      "code=c",
      "code=c&state=",
      "code=c&state=forged-state",
      `code=c&state=${state}x`,
      "code=c&state=not%20base64url",
    ]) {
      const response = await callback(query);
      expect(response.status, query).toBe(302);
      expect(response.headers.location, query).toBe(`${LOGIN_URL}?error=state_invalid`);
    }
    expect(oidc.exchanges).toEqual([]);
    // The real one still works once, then is spent.
    expect(completionCode(await callback(`code=c&state=${state}`))).not.toBe("");
    expect((await callback(`code=c&state=${state}`)).headers.location).toBe(`${LOGIN_URL}?error=state_invalid`);
    expect(oidc.exchanges).toHaveLength(1);
  });

  it("maps the auth server's errors, never forwards its description, and never takes the target from the request", async () => {
    const cases: Array<[string, string]> = [
      ["access_denied", "access_denied"],
      ["login_required", "login_required"],
      ["server_error", "sign_in_failed"],
      ["invalid_scope", "sign_in_failed"],
      ["", "sign_in_failed"],
    ];
    for (const [error, expected] of cases) {
      const { state } = await start();
      const description = "Sign-in <script>alert(1)</script> to this application is switched off.";
      const response = await callback(
        `error=${encodeURIComponent(error)}&error_description=${encodeURIComponent(description)}&state=${state}`,
        { host: "evil.example.test", origin: "https://evil.example.test", "x-forwarded-proto": "http" },
      );
      expect(response.status, error).toBe(302);
      expect(response.headers.location, error).toBe(`${LOGIN_URL}?error=${expected}`);
      expect(response.headers.location).not.toContain("switched");
      expect(response.headers.location).not.toContain("evil");
    }
    expect(oidc.exchanges).toEqual([]);
  });

  it("sends the browser back with exchange_failed when the code exchange is refused", async () => {
    oidc.exchangeError = new PlayerOneOidcError("invalid_grant", "code exchange failed: invalid_grant (HTTP 400)");
    const { state } = await start();
    const response = await callback(`code=c&state=${state}`, { host: "evil.example.test" });
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`${LOGIN_URL}?error=exchange_failed`);
    expect(service.listUsers()).toEqual([]);

    // A subject that cannot join the roster is a failed sign-in, not an account taken over.
    const other = await createPlayerOneAuthService({
      env: {},
      platformSignIn: false,
      seedUsername: "admin",
      seedPassword: "admin-password",
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
      bootstrapIssuer: async () => null,
    });
    const otherHandler = createPlayerOneAuthHttpHandler({ service: other, oidc, now: () => new Date(clock) });
    oidc.exchangeError = null;
    oidc.claims = { sub: "seed-user", email: "impostor@example.com" };
    const started = await dispatch(otherHandler, { path: `/api/auth/oidc/start?code_challenge=${CHALLENGE}` });
    const state2 = new URL(started.headers.location).searchParams.get("state") ?? "";
    const refused = await dispatch(otherHandler, { path: `/api/auth/oidc/callback?code=c&state=${state2}` });
    expect(refused.headers.location).toBe(`${LOGIN_URL}?error=sign_in_failed`);
    expect(other.getUser("seed-user")?.username).toBe("admin");
    await other.whenSessionsPersisted();
  });

  it("signs out of the auth server too: end-session URL with the ID token hint, refresh token revoked", async () => {
    const { state } = await start();
    const code = completionCode(await callback(`code=c&state=${state}`));
    const token = (
      parseJson(await complete({ code, codeVerifier: VERIFIER, deviceId: "browser-1" })) as { token: string }
    ).token;

    // The session rotates like any other, and the platform half rides along.
    const refreshed = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/refresh",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(refreshed.status).toBe(200);
    const rotated = (parseJson(refreshed) as { token: string }).token;

    const logout = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { authorization: `Bearer ${rotated}` },
    });
    expect(logout.status).toBe(200);
    const body = parseJson(logout) as { message: string; endSessionUrl?: string };
    expect(body.message).toBe("Logged out");
    const endSession = new URL(body.endSessionUrl ?? "");
    expect(endSession.origin + endSession.pathname).toBe("https://auth.example.test/connect/logout");
    expect(endSession.searchParams.get("id_token_hint")).toBe("id-token-1");
    expect(endSession.searchParams.get("post_logout_redirect_uri")).toBe(LOGIN_URL);
    expect(endSession.searchParams.get("state")).toBeTruthy();
    expect(oidc.revoked).toEqual(["rt-1"]);
    expect(service.validateToken(rotated)).toBeNull();

    // Already gone: a plain answer, nothing to end at the auth server.
    const again = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { authorization: `Bearer ${rotated}` },
    });
    expect(parseJson(again)).toEqual({ message: "Logged out" });
    expect(oidc.endSessions).toHaveLength(1);

    // The end-session URL failing to build still signs the person out locally.
    const second = completionCode(await callback(`code=c&state=${(await start()).state}`));
    const token2 = (
      parseJson(await complete({ code: second, codeVerifier: VERIFIER, deviceId: "browser-2" })) as { token: string }
    ).token;
    oidc.buildEndSessionUrl = async () => {
      throw new PlayerOneOidcError("end_session_unsupported", "no end-session endpoint");
    };
    oidc.revoke = async () => {
      throw new Error("revocation down");
    };
    const degraded = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(parseJson(degraded)).toEqual({ message: "Logged out" });
    expect(service.validateToken(token2)).toBeNull();
  });

  it("sends a sign-out back to the page's own origin when that is a registered callback, else to the default", async () => {
    let devices = 0;
    async function signIn(): Promise<string> {
      const { state } = await start();
      const code = completionCode(await callback(`code=c&state=${state}`));
      const deviceId = `browser-${(devices += 1)}`;
      return (parseJson(await complete({ code, codeVerifier: VERIFIER, deviceId })) as { token: string }).token;
    }
    async function postLogoutRedirect(headers: Record<string, string>): Promise<string | null> {
      const token = await signIn();
      const logout = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/logout",
        headers: { authorization: `Bearer ${token}`, ...headers },
      });
      expect(logout.status).toBe(200);
      expect(service.validateToken(token)).toBeNull();
      const body = parseJson(logout) as { endSessionUrl?: string };
      return body.endSessionUrl ? new URL(body.endSessionUrl).searchParams.get("post_logout_redirect_uri") : null;
    }

    expect(await postLogoutRedirect({ origin: DEV_ORIGIN })).toBe(DEV_LOGIN_URL);
    expect(oidc.endSessions.at(-1)).toMatchObject({ redirectUri: DEV_REDIRECT_URI });
    expect(await postLogoutRedirect({ origin: "https://instance.example.test" })).toBe(LOGIN_URL);

    // The header picks from the configured list and is never itself a
    // destination; the Host is no stand-in for it.
    const elsewhere: Array<Record<string, string>> = [
      {},
      { host: "localhost:3248" },
      { host: "localhost:3248", "x-forwarded-proto": "https" },
      { origin: "https://evil.example.test" },
      { origin: `${DEV_ORIGIN}.evil.example.test` },
      { origin: "http://localhost:3248" },
      { origin: "null" },
      { origin: "not an origin" },
    ];
    for (const headers of elsewhere) {
      expect(await postLogoutRedirect(headers), JSON.stringify(headers)).toBe(LOGIN_URL);
      expect(oidc.endSessions.at(-1), JSON.stringify(headers)).toMatchObject({ redirectUri: REDIRECT_URI });
    }
    // The header is read as the origin it serializes (no browser sends a
    // path in it); a full URL on a configured origin still only picks that
    // configured entry, never the URL itself.
    expect(await postLogoutRedirect({ origin: `${DEV_ORIGIN}/some/page?x=1` })).toBe(DEV_LOGIN_URL);
    expect(oidc.endSessions.at(-1)).toMatchObject({ redirectUri: DEV_REDIRECT_URI });
  });

  it("answers a password session's logout without an end-session URL", async () => {
    const passwordService = await createService();
    const passwordHandler = createPlayerOneAuthHttpHandler({ service: passwordService, oidc });
    const session = await passwordService.login("admin", "admin-password", "browser-1");
    const logout = await dispatch(passwordHandler, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { authorization: `Bearer ${session!.token}` },
    });
    expect(parseJson(logout)).toEqual({ message: "Logged out" });
    expect(oidc.revoked).toEqual([]);
  });
});

describe("gateway-status selfHosted signal", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("includes selfHosted: true when PLAYER_ONE_DEPLOY is compose", async () => {
    vi.stubEnv("PLAYER_ONE_DEPLOY", "compose");
    const service = await createService();
    const handler = createPlayerOneAuthHttpHandler({ service, gatewayProbe: async () => true });
    const res = await dispatch(handler, { path: "/api/auth/gateway-status" });
    expect(res.status).toBe(200);
    expect(parseJson(res)).toMatchObject({ gatewayReachable: true, selfHosted: true });
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["helm", "helm"],
    ["mixed case", "Compose"],
  ])("omits selfHosted when PLAYER_ONE_DEPLOY is %s (hosted tenants and mai)", async (_label, value) => {
    vi.stubEnv("PLAYER_ONE_DEPLOY", value);
    const service = await createService();
    const handler = createPlayerOneAuthHttpHandler({ service, gatewayProbe: async () => true });
    const res = await dispatch(handler, { path: "/api/auth/gateway-status" });
    expect(res.status).toBe(200);
    const body = parseJson(res) as Record<string, unknown>;
    expect("selfHosted" in body).toBe(false);
  });
});

describe("sign-in provenance, takenInPage validation, and logout-other-devices", () => {
  const VERIFIER = "sidekick-provenance-verifier-long-enough-for-pkce-1";
  const CHALLENGE = deriveCodeChallenge(VERIFIER);
  const OWN = "https://instance.example";
  const SELF_RETURN = `${OWN}/connect-device`;
  const EXT_REDIRECT = `https://${SIDEKICK_EXTENSION_IDS[0]}.chromiumapp.org/`;
  let baseDir: string;
  let clock: number;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-provenance-"));
    clock = 1_700_000_000_000;
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  async function createRealService(opts: { platformSignIn?: boolean } = {}) {
    return await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password", // secret-scan-ok: inert fixture
      gatewayUrl: "wss://gateway.example.test",
      now: () => clock,
      deviceBootstrapBaseDir: baseDir,
      ...opts,
    });
  }

  async function verifyBootstrap(token: string, deviceId: string, role: "node" | "operator") {
    return await verifyDeviceBootstrapToken({
      token,
      deviceId,
      publicKey: `${deviceId}-key`,
      role,
      scopes: role === "operator" ? [...PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES] : [],
      baseDir,
    });
  }

  it("validates takenInPage strictly on POST /api/auth/device-code", async () => {
    const service = await createRealService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const session = (await service.login("admin", "admin-password", "browser-admin"))!;
    const headers = { authorization: `Bearer ${session.token}`, origin: OWN };

    // Valid on browser + self-return for both true and false.
    for (const takenInPage of [true, false]) {
      const okRes = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code",
        headers,
        body: {
          state: "state-nonce-taken-in-page",
          codeChallenge: CHALLENGE,
          redirectUri: SELF_RETURN,
          deviceName: "Brave on Windows",
          platform: "browser",
          takenInPage,
        },
      });
      expect(okRes.status, `takenInPage=${String(takenInPage)}`).toBe(200);
    }

    // Refused for non-boolean values or non-browser / non-self-return requests.
    const invalidBodies: Array<{ body: Record<string, unknown>; headers?: Record<string, string> }> = [
      {
        body: {
          state: "state-nonce-bad-type-1",
          codeChallenge: CHALLENGE,
          redirectUri: SELF_RETURN,
          deviceName: "Brave",
          platform: "browser",
          takenInPage: "true",
        },
      },
      {
        body: {
          state: "state-nonce-bad-type-2",
          codeChallenge: CHALLENGE,
          redirectUri: SELF_RETURN,
          deviceName: "Brave",
          platform: "browser",
          takenInPage: 1,
        },
      },
      {
        body: {
          state: "state-nonce-bad-type-3",
          codeChallenge: CHALLENGE,
          redirectUri: SELF_RETURN,
          deviceName: "Brave",
          platform: "browser",
          takenInPage: null,
        },
      },
      {
        body: {
          state: "state-nonce-bad-platform",
          codeChallenge: CHALLENGE,
          redirectUri: "http://127.0.0.1:53125/callback",
          deviceName: "Desktop",
          platform: "windows",
          takenInPage: true,
        },
      },
      {
        body: {
          state: "state-nonce-bad-platform-false",
          codeChallenge: CHALLENGE,
          redirectUri: "http://127.0.0.1:53125/callback",
          deviceName: "Desktop",
          platform: "windows",
          takenInPage: false,
        },
      },
      {
        body: {
          state: "state-nonce-bad-phone",
          codeChallenge: CHALLENGE,
          redirectUri: "https://1p.dev/sidekick-app/connect",
          deviceName: "Phone",
          platform: "ios",
          takenInPage: true,
        },
      },
      {
        body: {
          state: "state-nonce-bad-chromiumapp",
          codeChallenge: CHALLENGE,
          redirectUri: EXT_REDIRECT,
          deviceName: "Brave",
          platform: "browser",
          takenInPage: true,
        },
      },
      {
        body: {
          state: "state-nonce-missing-origin",
          codeChallenge: CHALLENGE,
          redirectUri: SELF_RETURN,
          deviceName: "Brave",
          platform: "browser",
          takenInPage: true,
        },
        headers: { authorization: `Bearer ${session.token}` },
      },
    ];
    for (const testCase of invalidBodies) {
      const res = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code",
        headers: testCase.headers ?? headers,
        body: testCase.body,
      });
      expect(res.status, JSON.stringify(testCase.body)).toBe(400);
    }
  });

  it("propagates server-authoritative signInMethod across every client flow and legacy stores", async () => {
    const service = await createRealService();
    const handler = createPlayerOneAuthHttpHandler({ service });
    const loginRes = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "admin", password: "admin-password", deviceId: "browser-admin" },
    });
    expect(loginRes.status).toBe(200);
    const loginBody = parseJson(loginRes) as { token: string; bootstrapToken: string };
    expect(await verifyBootstrap(loginBody.bootstrapToken, "browser-admin", "operator")).toMatchObject({
      ok: true,
      signInMethod: "password",
    });

    const refreshRes = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/refresh",
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = parseJson(refreshRes) as { token: string; bootstrapToken: string };
    expect(await verifyBootstrap(refreshBody.bootstrapToken, "browser-admin", "operator")).toMatchObject({
      ok: true,
      signInMethod: "password",
    });

    const authHeaders = { authorization: `Bearer ${refreshBody.token}`, origin: OWN };

    const exchangeFlow = async (
      deviceId: string,
      codeBody: Record<string, unknown>,
      expectedMethod: string,
      opts: { hasOperator?: boolean; qr?: boolean } = {},
    ) => {
      const issuedRes = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-code",
        headers: authHeaders,
        body: { state: `state-${deviceId}-12345678`, codeChallenge: CHALLENGE, ...codeBody },
      });
      expect(issuedRes.status, deviceId).toBe(200);
      const { code } = parseJson(issuedRes) as { code: string };
      if (opts.qr) {
        const claim = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-exchange",
          body: { code, codeVerifier: VERIFIER, deviceId, deviceName: "My Phone" },
        });
        expect(claim.status).toBe(202);
        const decide = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/device-code/decide",
          headers: authHeaders,
          body: { code, approve: true },
        });
        expect(decide.status).toBe(200);
      }
      const exRes = await dispatch(handler, {
        method: "POST",
        path: "/api/auth/device-exchange",
        body: { code, codeVerifier: VERIFIER, deviceId },
      });
      expect(exRes.status, deviceId).toBe(200);
      const ex = parseJson(exRes) as {
        bootstrapToken: string;
        operatorBootstrapToken?: string;
        companionKey?: string;
      };
      expect(await verifyBootstrap(ex.bootstrapToken, deviceId, "node"), `${deviceId} node`).toMatchObject({
        ok: true,
        signInMethod: expectedMethod,
      });
      if (opts.hasOperator !== false) {
        expect(ex.operatorBootstrapToken).toBeTruthy();
        expect(
          await verifyBootstrap(ex.operatorBootstrapToken!, opts.qr ? deviceId : `${deviceId}-panel`, "operator"),
          `${deviceId} operator`,
        ).toMatchObject({ ok: true, signInMethod: expectedMethod });
        expect(ex.companionKey).toBeTruthy();
        const renewRes = await dispatch(handler, {
          method: "POST",
          path: "/api/auth/companion/bootstrap",
          headers: { authorization: `Bearer ${ex.companionKey}` },
          body: { role: "operator" },
        });
        expect(renewRes.status, `${deviceId} renew`).toBe(200);
        const renew = parseJson(renewRes) as { bootstrapToken: string };
        expect(
          await verifyBootstrap(renew.bootstrapToken, opts.qr ? deviceId : `${deviceId}-panel-2`, "operator"),
          `${deviceId} renewed`,
        ).toMatchObject({ ok: true, signInMethod: expectedMethod });
      }
    };

    await exchangeFlow(
      "ext-page-1",
      { redirectUri: SELF_RETURN, deviceName: "Brave", platform: "browser", takenInPage: true },
      "extension-page",
    );
    await exchangeFlow(
      "ext-addr-1",
      { redirectUri: SELF_RETURN, deviceName: "Brave", platform: "browser" },
      "extension-address",
    );
    await exchangeFlow(
      "win-loop-1",
      { redirectUri: "http://127.0.0.1:53125/callback", deviceName: "PC", platform: "windows" },
      "loopback",
    );
    await exchangeFlow(
      "term-1",
      { redirectUri: SELF_RETURN, deviceName: "Server", platform: "linux" },
      "terminal-code",
      { hasOperator: false },
    );
    await exchangeFlow(
      "ios-app-1",
      { redirectUri: "https://1p.dev/sidekick-app/connect", deviceName: "iPhone", platform: "ios" },
      "phone-app",
    );
    await exchangeFlow(
      "android-qr-1",
      {
        redirectUri: "https://1p.dev/sidekick-app/connect",
        deviceName: "Pixel",
        platform: "android",
        approveAfterClaim: true,
      },
      "phone-qr",
      { qr: true },
    );

    // Legacy companion renewal key with no signInMethod carries "unknown" forward.
    const legacyKey = await service.issueCompanionKey({ userId: "seed-user", deviceId: "legacy-ext-1" });
    expect(legacyKey).toBeTruthy();
    const legacyRenewRes = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/companion/bootstrap",
      headers: { authorization: `Bearer ${legacyKey}` },
      body: { role: "operator" },
    });
    expect(legacyRenewRes.status).toBe(200);
    const legacyRenew = parseJson(legacyRenewRes) as { bootstrapToken: string };
    expect(await verifyBootstrap(legacyRenew.bootstrapToken, "legacy-panel-1", "operator")).toMatchObject({
      ok: true,
      signInMethod: "unknown",
    });

    // Legacy device code with no signInMethod carries "unknown" forward.
    const codesPath = path.join(baseDir, "devices", "device-codes.json");
    mkdirSync(path.dirname(codesPath), { recursive: true });
    writeFileSync(
      codesPath,
      JSON.stringify({
        inflightCode: {
          code: "inflightCode",
          ts: clock,
          userId: "seed-user",
          state: "state-inflight-12345",
          challenge: CHALLENGE,
          redirectUri: SELF_RETURN,
          deviceName: "Legacy Ext",
          platform: "browser",
          grant: ["node", "operator", "renewal-key"],
          createdAt: new Date(clock).toISOString(),
          attempts: 0,
        },
      }),
    );
    const inflightEx = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/device-exchange",
      body: { code: "inflightCode", codeVerifier: VERIFIER, deviceId: "inflight-ext-1" },
    });
    expect(inflightEx.status).toBe(200);
    const inflightBody = parseJson(inflightEx) as { bootstrapToken: string; companionKey: string };
    expect(await verifyBootstrap(inflightBody.bootstrapToken, "inflight-ext-1", "node")).toMatchObject({
      ok: true,
      signInMethod: "unknown",
    });
    const inflightRenew = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/companion/bootstrap",
      headers: { authorization: `Bearer ${inflightBody.companionKey}` },
      body: { role: "operator" },
    });
    expect(inflightRenew.status).toBe(200);
    expect(
      await verifyBootstrap((parseJson(inflightRenew) as { bootstrapToken: string }).bootstrapToken, "p", "operator"),
    ).toMatchObject({ ok: true, signInMethod: "unknown" });
  });

  it("marks OIDC complete and platform-backed session refresh bootstrap tokens as oidc", async () => {
    const service = await createRealService({ platformSignIn: true });
    const user = service.upsertPlatformUser({ sub: "oidc-user-1", email: "user@example.test", appRole: "admin" })!;
    const code = "oidc-completion-code-123456";
    service.storeOidcCompletion(code, {
      userId: user.id,
      challenge: CHALLENGE,
      platform: {
        refreshToken: "rt-1", // secret-scan-ok: inert fixture
        idToken: "id-1", // secret-scan-ok: inert fixture
        accessTokenExpiresAtMs: clock + 3_600_000,
      },
      createdAtMs: clock,
    });
    const handler = createPlayerOneAuthHttpHandler({
      service,
      oidc: {
        issuer: "https://auth.example.test/",
        redirectUris: ["https://instance.example/api/auth/oidc/callback"],
        probe: async () => ({ ready: true }),
        offersTokenExchange: async () => false,
        randomState: () => "s",
        randomNonce: () => "n",
        randomCodeVerifier: () => VERIFIER,
        codeChallenge: async () => CHALLENGE,
        buildAuthorizationUrl: async () => "https://auth.example.test/authorize",
        exchangeCode: async () => {
          throw new Error("unused");
        },
        refresh: async () => ({ ok: false, refused: false, message: "unused" }),
        buildEndSessionUrl: async () => "https://auth.example.test/logout",
        revoke: async () => {},
        verifyPlatformToken: async () => ({ ok: false, reason: "invalid" }),
      } as unknown as PlayerOneOidcClient,
    });

    const completeRes = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/oidc/complete",
      body: { code, codeVerifier: VERIFIER, deviceId: "oidc-browser-1" },
    });
    expect(completeRes.status).toBe(200);
    const completeBody = parseJson(completeRes) as { token: string; bootstrapToken: string };
    expect(await verifyBootstrap(completeBody.bootstrapToken, "oidc-browser-1", "operator")).toMatchObject({
      ok: true,
      signInMethod: "oidc",
    });

    const refreshRes = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/refresh",
      headers: { authorization: `Bearer ${completeBody.token}` },
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = parseJson(refreshRes) as { bootstrapToken: string };
    expect(await verifyBootstrap(refreshBody.bootstrapToken, "oidc-browser-1", "operator")).toMatchObject({
      ok: true,
      signInMethod: "oidc",
    });
  });

  it("POST /api/auth/logout-other-devices sweeps a user's other sessions, renewal keys, and pending codes while keeping the caller", async () => {
    const service = await createRealService({ platformSignIn: true });
    const ann = service.upsertPlatformUser({ sub: "ann-oidc", email: "ann@example.test", appRole: "user" })!;
    const bob = service.upsertPlatformUser({ sub: "bob-oidc", email: "bob@example.test", appRole: "user" })!;
    const handler = createPlayerOneAuthHttpHandler({ service });
    const platformTokens = {
      refreshToken: "rt-ann", // secret-scan-ok: inert fixture
      idToken: "id-ann", // secret-scan-ok: inert fixture
      accessTokenExpiresAtMs: clock + 3_600_000,
    };

    const keepToken = service.generateToken(ann, "ann-current", { platform: platformTokens });
    const otherToken = service.generateToken(ann, "ann-other", { platform: platformTokens });
    const bobToken = service.generateToken(bob, "bob-current", { platform: platformTokens });
    const annKey = (await service.issueCompanionKey({ userId: ann.id, deviceId: "ann-ext-1" }))!;
    const bobKey = (await service.issueCompanionKey({ userId: bob.id, deviceId: "bob-ext-1" }))!;
    const pendingBootstrap = (await service.issueBootstrapToken("operator", undefined, {
      userId: ann.id,
      signInMethod: "oidc",
    }))!;

    // Missing bearer is 401.
    expect((await dispatch(handler, { method: "POST", path: "/api/auth/logout-other-devices" })).status).toBe(401);

    const res = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/logout-other-devices",
      headers: { authorization: `Bearer ${keepToken}` },
    });
    expect(res.status).toBe(200);
    expect(parseJson(res)).toEqual({ ok: true });

    // Caller stays signed in; other sessions, renewal keys and pending bootstrap for ann are gone.
    expect(service.validateToken(keepToken)?.id).toBe(ann.id);
    expect(service.validateToken(otherToken)).toBeNull();
    expect(await service.redeemCompanionKey(annKey)).toBeNull();
    expect((await verifyBootstrap(pendingBootstrap, "ann-panel", "operator")).ok).toBe(false);

    // Other users are unaffected.
    expect(service.validateToken(bobToken)?.id).toBe(bob.id);
    expect((await service.redeemCompanionKey(bobKey))?.user.id).toBe(bob.id);

    // A revoked browser device's session is refused on logout-other-devices as on every bearer route.
    const revokedPending = await requestDevicePairing(
      { deviceId: "ann-current", publicKey: "ann-current-key", role: "operator", scopes: ["operator.read"] },
      baseDir,
    );
    await approveDevicePairing(revokedPending.request.requestId, baseDir);
    await removePairedDevice("ann-current", baseDir, { revoke: true });

    const revokedRes = await dispatch(handler, {
      method: "POST",
      path: "/api/auth/logout-other-devices",
      headers: { authorization: `Bearer ${keepToken}` },
    });
    expect(revokedRes.status).toBe(401);
    expect(service.validateToken(keepToken)).toBeNull();
  });

  it("POST /api/auth/logout-other-devices returns 401 on concurrent expiry and 503 with dedicated text on failure", async () => {
    const service = await createRealService({ platformSignIn: true });
    const ann = service.upsertPlatformUser({ sub: "ann-err", email: "ann-err@example.test", appRole: "user" })!;
    const token = service.generateToken(ann, "ann-cur");

    // Session expires while isDeviceRevoked awaits -> 401, not 503.
    const racingHandler = createPlayerOneAuthHttpHandler({
      service,
      isDeviceRevoked: async () => {
        clock += PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS + 1;
        return false;
      },
    });
    const expiredRes = await dispatch(racingHandler, {
      method: "POST",
      path: "/api/auth/logout-other-devices",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(expiredRes.status).toBe(401);

    // Listener failure -> 503 with dedicated logout-other-devices error text.
    const liveToken = service.generateToken(ann, "ann-live");
    service.onDeviceAccessEnded(() => {
      throw new Error("rotation failed");
    });
    const failingHandler = createPlayerOneAuthHttpHandler({ service });
    const failedRes = await dispatch(failingHandler, {
      method: "POST",
      path: "/api/auth/logout-other-devices",
      headers: { authorization: `Bearer ${liveToken}` },
    });
    expect(failedRes.status).toBe(503);
    expect(parseJson(failedRes)).toEqual({ error: OTHER_DEVICES_NOT_SIGNED_OUT_ERROR });
    expect(OTHER_DEVICES_NOT_SIGNED_OUT_ERROR).not.toContain("User change saved");

    // Session-mirror write failure -> 503 rather than 200.
    const brokenService = await createRealService({ platformSignIn: true });
    const user = brokenService.upsertPlatformUser({
      sub: "ann-disk",
      email: "ann-disk@example.test",
      appRole: "user",
    })!;
    const keep = brokenService.generateToken(user, "ann-keep");
    brokenService.generateToken(user, "ann-drop");
    await brokenService.whenSessionsPersisted();
    // Replace devices/auth-sessions.json with a directory so atomic write fails and marks sessionStoreBroken.
    const sessionsPath = path.join(baseDir, "devices", "auth-sessions.json");
    rmSync(sessionsPath, { force: true });
    mkdirSync(sessionsPath, { recursive: true });
    try {
      const brokenHandler = createPlayerOneAuthHttpHandler({ service: brokenService });
      const writeFailedRes = await dispatch(brokenHandler, {
        method: "POST",
        path: "/api/auth/logout-other-devices",
        headers: { authorization: `Bearer ${keep}` },
      });
      expect(writeFailedRes.status).toBe(503);
      expect(parseJson(writeFailedRes)).toEqual({ error: OTHER_DEVICES_NOT_SIGNED_OUT_ERROR });
    } finally {
      rmSync(sessionsPath, { recursive: true, force: true });
    }
  });
});
