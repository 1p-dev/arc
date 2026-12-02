import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createPlayerOneAuthHttpHandler } from "./player-one-auth-http.js";
import { createPlayerOneAuthService } from "./player-one-auth-service.js";
import { PUSH_GATEWAY_KEY_HTTP_PATH } from "./push-gateway-key-http.js";
import { createPlayerOneCompatibilityHttpServer } from "./server-http.js";
import {
  AUTH_NONE,
  createRequest,
  createResponse,
  dispatchRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";

describe("Player One HTTP integration", () => {
  it("runs Player One core routes before plugin routes", async () => {
    const pluginHandler = vi.fn(async () => false);
    const playerOneHandler = vi.fn(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url !== "/api/auth/login") {
        return false;
      }
      res.statusCode = 401;
      res.end("Unauthorized");
      return true;
    });

    await withGatewayServer({
      prefix: "player-one-core-precedence",
      resolvedAuth: AUTH_NONE,
      overrides: {
        handlePlayerOneRequest: playerOneHandler,
        handlePluginRequest: pluginHandler,
      },
      run: async (server) => {
        const response = createResponse();
        await dispatchRequest(server, createRequest({ path: "/api/auth/login", method: "POST" }), response.res);

        expect(response.res.statusCode).toBe(401);
        expect(pluginHandler).not.toHaveBeenCalled();
      },
    });
  });

  it("leaves /healthz on the existing shallow liveness route", async () => {
    const playerOneHandler = vi.fn(async () => false);
    await withGatewayServer({
      prefix: "player-one-healthz-fallback",
      resolvedAuth: AUTH_NONE,
      overrides: { handlePlayerOneRequest: playerOneHandler },
      run: async (server) => {
        const response = createResponse();
        await dispatchRequest(server, createRequest({ path: "/healthz" }), response.res);

        expect(response.res.statusCode).toBe(200);
        expect(JSON.parse(response.getBody())).toEqual({ ok: true, status: "live" });
      },
    });
  });

  it("keeps compatibility listeners narrow", async () => {
    const playerOneHandler = vi.fn(async () => false);
    const pluginHandler = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 200;
      res.end("internal");
      return true;
    });
    const server = createPlayerOneCompatibilityHttpServer({
      handlePlayerOneRequest: playerOneHandler,
      handlePluginRequest: pluginHandler,
    });

    const internal = createResponse();
    await dispatchRequest(server, createRequest({ path: "/internal/sites/config" }), internal.res);
    expect(internal.res.statusCode).toBe(200);
    expect(pluginHandler).toHaveBeenCalledTimes(1);

    const unrelated = createResponse();
    await dispatchRequest(server, createRequest({ path: "/__jobs__/status" }), unrelated.res);
    expect(unrelated.res.statusCode).toBe(404);
    expect(pluginHandler).toHaveBeenCalledTimes(1);
  });

  it("serves shared Player One auth and internal routes on a real compatibility socket", async () => {
    const service = await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      bootstrapIssuer: async () => "bootstrap-token",
    });
    const playerOneHandler = createPlayerOneAuthHttpHandler({
      service,
      allowInternal: true,
      internalSecret: "internal-secret",
      readinessReader: async () => ({ status: "ready", elapsedMs: 12 }),
    });
    let localPort = 0;
    const pluginHandler = vi.fn(async (req: IncomingMessage, res: ServerResponse) => {
      expect(req.socket.localPort).toBe(localPort);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ source: "plugin" }));
      return true;
    });
    const server = createPlayerOneCompatibilityHttpServer({
      handlePlayerOneRequest: playerOneHandler,
      handlePluginRequest: pluginHandler,
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("missing listener address");
      }
      localPort = address.port;
      const baseUrl = `http://127.0.0.1:${localPort}`;

      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "admin-password" }),
      });
      expect(login.status).toBe(200);
      expect(await login.json()).toMatchObject({ bootstrapToken: "bootstrap-token" });

      const internal = await fetch(`${baseUrl}/internal/health`, {
        headers: { "X-Internal-Secret": "internal-secret" },
      });
      expect(internal.status).toBe(200);
      expect(await internal.json()).toMatchObject({ status: "healthy" });

      const hosting = await fetch(`${baseUrl}/internal/sites/config`, {
        headers: { "X-Internal-Secret": "internal-secret" },
      });
      expect(hosting.status).toBe(200);
      expect(await hosting.json()).toEqual({ source: "plugin" });
      expect(pluginHandler).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serves GET/HEAD /api/push/gateway-key on the public 8080 compatibility socket while keeping other non-auth paths 404 (T-838ac74f33a5)", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "compat-push-gateway-key-"));
    try {
      await withEnvAsync({ PLAYER_ONE_STATE_DIR: stateDir }, async () => {
        const service = await createPlayerOneAuthService({
          seedUsername: "admin",
          seedPassword: "admin-password",
          bootstrapIssuer: async () => "bootstrap-token",
        });
        const publicPlayerOneHandler = createPlayerOneAuthHttpHandler({ service });
        const publicServer = createPlayerOneCompatibilityHttpServer({
          handlePlayerOneRequest: publicPlayerOneHandler,
          allowPushGatewayKey: true,
        });
        const internalServer = createPlayerOneCompatibilityHttpServer({
          handlePlayerOneRequest: publicPlayerOneHandler,
        });

        try {
          await new Promise<void>((resolve, reject) => {
            publicServer.once("error", reject);
            publicServer.listen(0, "127.0.0.1", () => resolve());
          });
          await new Promise<void>((resolve, reject) => {
            internalServer.once("error", reject);
            internalServer.listen(0, "127.0.0.1", () => resolve());
          });
          const publicAddr = publicServer.address();
          const internalAddr = internalServer.address();
          if (!publicAddr || typeof publicAddr === "string" || !internalAddr || typeof internalAddr === "string") {
            throw new Error("missing compatibility listener address");
          }
          const publicUrl = `http://127.0.0.1:${publicAddr.port}`;
          const internalUrl = `http://127.0.0.1:${internalAddr.port}`;

          // GET returns 200 with Cache-Control: no-store and the gateway's raw Ed25519 public key.
          const getRes = await fetch(`${publicUrl}${PUSH_GATEWAY_KEY_HTTP_PATH}`);
          expect(getRes.status).toBe(200);
          expect(getRes.headers.get("cache-control")).toBe("no-store");
          expect(getRes.headers.get("content-type")).toContain("application/json");
          const body = (await getRes.json()) as { publicKey: string };
          expect(Object.keys(body)).toEqual(["publicKey"]);
          expect(body.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
          const own = loadOrCreateDeviceIdentity(path.join(stateDir, "identity", "device.json"));
          expect(createHash("sha256").update(Buffer.from(body.publicKey, "base64url")).digest("hex")).toBe(
            own.deviceId,
          );

          // HEAD returns 200 with Cache-Control: no-store and empty body.
          const headRes = await fetch(`${publicUrl}${PUSH_GATEWAY_KEY_HTTP_PATH}`, { method: "HEAD" });
          expect(headRes.status).toBe(200);
          expect(headRes.headers.get("cache-control")).toBe("no-store");
          expect(await headRes.text()).toBe("");

          // POST returns 405 with Allow: GET, HEAD.
          const postRes = await fetch(`${publicUrl}${PUSH_GATEWAY_KEY_HTTP_PATH}`, { method: "POST" });
          expect(postRes.status).toBe(405);
          expect(postRes.headers.get("allow")).toBe("GET, HEAD");

          // All other non-auth paths stay strictly 404 on the public compatibility listener.
          for (const forbiddenPath of [
            "/api/push/gateway-keys",
            "/api/push/other",
            "/__jobs__/status",
            "/internal/health",
            "/",
          ]) {
            const res = await fetch(`${publicUrl}${forbiddenPath}`);
            expect(res.status, forbiddenPath).toBe(404);
          }

          // Internal compatibility listener (allowPushGatewayKey omitted/false) keeps /api/push/gateway-key 404.
          const internalKeyRes = await fetch(`${internalUrl}${PUSH_GATEWAY_KEY_HTTP_PATH}`);
          expect(internalKeyRes.status).toBe(404);
        } finally {
          await new Promise<void>((resolve) => publicServer.close(() => resolve()));
          await new Promise<void>((resolve) => internalServer.close(() => resolve()));
        }
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
