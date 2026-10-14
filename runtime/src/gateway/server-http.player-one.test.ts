import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createPlayerOneAuthHttpHandler } from "./player-one-auth-http.js";
import { createPlayerOneAuthService } from "./player-one-auth-service.js";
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
});
