import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  AUTH_TOKEN,
  AUTH_NONE,
  createRequest,
  createResponse,
  createTestGatewayServer,
  dispatchRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";
import type { ReadinessChecker } from "./server/readiness.js";
import { withTempConfig } from "./test-temp-config.js";

describe("gateway probe endpoints", () => {
  it("returns detailed readiness payload for local /ready requests", async () => {
    const getReadiness: ReadinessChecker = () => ({
      ready: true,
      failing: [],
      uptimeMs: 45_000,
    });

    await withGatewayServer({
      prefix: "probe-ready",
      resolvedAuth: AUTH_NONE,
      overrides: { getReadiness },
      run: async (server) => {
        const req = createRequest({ path: "/ready" });
        const { res, getBody } = createResponse();
        await dispatchRequest(server, req, res);

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(getBody())).toEqual({ ready: true, failing: [], uptimeMs: 45_000 });
      },
    });
  });

  it("returns only readiness state for unauthenticated remote /ready requests", async () => {
    const getReadiness: ReadinessChecker = () => ({
      ready: false,
      failing: ["discord", "telegram"],
      uptimeMs: 8_000,
    });

    await withGatewayServer({
      prefix: "probe-not-ready",
      resolvedAuth: AUTH_NONE,
      overrides: { getReadiness },
      run: async (server) => {
        const req = createRequest({
          path: "/ready",
          remoteAddress: "10.0.0.8",
          host: "gateway.test",
        });
        const { res, getBody } = createResponse();
        await dispatchRequest(server, req, res);

        expect(res.statusCode).toBe(503);
        expect(JSON.parse(getBody())).toEqual({ ready: false });
      },
    });
  });

  it("returns detailed readiness payload for authenticated remote /ready requests", async () => {
    const getReadiness: ReadinessChecker = () => ({
      ready: false,
      failing: ["discord", "telegram"],
      uptimeMs: 8_000,
    });

    await withGatewayServer({
      prefix: "probe-remote-authenticated",
      resolvedAuth: AUTH_TOKEN,
      overrides: { getReadiness },
      run: async (server) => {
        const req = createRequest({
          path: "/ready",
          remoteAddress: "10.0.0.8",
          host: "gateway.test",
          authorization: "Bearer test-token",
        });
        const { res, getBody } = createResponse();
        await dispatchRequest(server, req, res);

        expect(res.statusCode).toBe(503);
        expect(JSON.parse(getBody())).toEqual({
          ready: false,
          failing: ["discord", "telegram"],
          uptimeMs: 8_000,
        });
      },
    });
  });

  it("returns typed internal error payload when readiness evaluation throws", async () => {
    const getReadiness: ReadinessChecker = () => {
      throw new Error("boom");
    };

    await withGatewayServer({
      prefix: "probe-throws",
      resolvedAuth: AUTH_NONE,
      overrides: { getReadiness },
      run: async (server) => {
        const req = createRequest({ path: "/ready" });
        const { res, getBody } = createResponse();
        await dispatchRequest(server, req, res);

        expect(res.statusCode).toBe(503);
        expect(JSON.parse(getBody())).toEqual({ ready: false, failing: ["internal"], uptimeMs: 0 });
      },
    });
  });

  it("keeps /healthz shallow even when readiness checker reports failing channels", async () => {
    const getReadiness: ReadinessChecker = () => ({
      ready: false,
      failing: ["discord"],
      uptimeMs: 999,
    });

    await withGatewayServer({
      prefix: "probe-healthz-unaffected",
      resolvedAuth: AUTH_NONE,
      overrides: { getReadiness },
      run: async (server) => {
        const req = createRequest({ path: "/healthz" });
        const { res, getBody } = createResponse();
        await dispatchRequest(server, req, res);

        expect(res.statusCode).toBe(200);
        expect(getBody()).toBe(JSON.stringify({ ok: true, status: "live" }));
      },
    });
  });

  it("reflects readiness status on HEAD /readyz without a response body", async () => {
    const getReadiness: ReadinessChecker = () => ({
      ready: false,
      failing: ["discord"],
      uptimeMs: 5_000,
    });

    await withGatewayServer({
      prefix: "probe-readyz-head",
      resolvedAuth: AUTH_NONE,
      overrides: { getReadiness },
      run: async (server) => {
        const req = createRequest({ path: "/readyz", method: "HEAD" });
        const { res, getBody } = createResponse();
        await dispatchRequest(server, req, res);

        expect(res.statusCode).toBe(503);
        expect(getBody()).toBe("");
      },
    });
  });

  // Shakedown F9, corrected. A readiness probe is the one request whose latency
  // IS its answer: kubectl fails it on a timeout and takes the pod out of
  // service. It used to be answered LAST, behind the Control UI's asset
  // resolution and its filesystem reads.
  //
  // The first attempt at this put the probe stage first outright, and broke the
  // contract these pin instead: a plugin may mount a route on a probe path and
  // it must win (server.plugin-http-auth.test.ts owns that direction). So the
  // position is exactly one place -- after the plugin stages, before the Control
  // UI -- and that is what is pinned here, by position and not by absence.
  for (const path of ["/healthz", "/ready", "/readyz"]) {
    it(`answers ${path} after the plugin stages and before the Control UI`, async () => {
      const getReadiness: ReadinessChecker = () => ({ ready: true, failing: [], uptimeMs: 1_000 });
      const stagesRun: string[] = [];
      const record = (name: string) => async () => {
        stagesRun.push(name);
        return false;
      };

      await withGatewayServer({
        prefix: `probe-order-${path.replace(/\W+/gu, "")}`,
        resolvedAuth: AUTH_NONE,
        overrides: {
          getReadiness,
          handlePluginRequest: record("plugins"),
          controlUiEnabled: true,
          controlUiBasePath: "",
          controlUiRoot: { kind: "missing" as const },
        },
        run: async (server) => {
          const req = createRequest({ path });
          const { res, getBody } = createResponse();
          await dispatchRequest(server, req, res);

          // The plugin handler was offered the path and declined, so the probe
          // answers -- and the Control UI never sees it, which is the part that
          // costs a probe its filesystem reads.
          expect(stagesRun).toEqual(["plugins"]);
          expect(res.statusCode).toBe(200);
          expect(getBody()).not.toContain("Control UI assets not found");
        },
      });
    });
  }

  it("lets a plugin route on a probe path win, and then answers nothing itself", async () => {
    // The direction the first attempt broke, pinned here too so this file cannot
    // be read as licence to move the stage earlier again.
    const handlePluginRequest = vi.fn(async (req: IncomingMessage, res: ServerResponse) => {
      if (new URL(req.url ?? "/", "http://localhost").pathname !== "/healthz") {
        return false;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: true, route: "plugin-health" }));
      return true;
    });

    await withGatewayServer({
      prefix: "probe-order-plugin-wins",
      resolvedAuth: AUTH_NONE,
      overrides: {
        getReadiness: () => ({ ready: true, failing: [], uptimeMs: 1_000 }),
        handlePluginRequest,
      },
      run: async (server) => {
        const req = createRequest({ path: "/healthz" });
        const { res, getBody } = createResponse();
        await dispatchRequest(server, req, res);

        expect(handlePluginRequest).toHaveBeenCalledTimes(1);
        expect(getBody()).toBe(JSON.stringify({ ok: true, route: "plugin-health" }));
      },
    });
  });

  it("still reaches the earlier stages for a path the probes do not own", async () => {
    // The control that the recorder above is live: without it, a stage list that
    // never ran and a stage list that ran and declined look identical.
    const stagesRun: string[] = [];
    await withGatewayServer({
      prefix: "probe-order-control",
      resolvedAuth: AUTH_NONE,
      overrides: {
        getReadiness: () => ({ ready: true, failing: [], uptimeMs: 1_000 }),
        handleConnectionRequest: async () => {
          stagesRun.push("connections");
          return false;
        },
      },
      run: async (server) => {
        const req = createRequest({ path: "/not-a-probe-path" });
        const { res } = createResponse();
        await dispatchRequest(server, req, res);

        expect(stagesRun).toEqual(["connections"]);
      },
    });
  });

  describe("readiness details with a loopback reverse proxy in trustedProxies", () => {
    const PROXIED_HEADERS: Array<Record<string, string>> = [
      { "x-forwarded-for": "127.0.0.1" },
      { "x-forwarded-for": "203.0.113.10" },
      { "x-real-ip": "127.0.0.1" },
      { forwarded: "for=127.0.0.1" },
      { "x-forwarded-proto": "https" },
      { via: "1.1 proxy" },
    ];

    const getReadiness: ReadinessChecker = () => ({
      ready: false,
      failing: ["discord", "telegram"],
      uptimeMs: 8_000,
    });

    it("returns detailed readiness payload for direct loopback /readyz probes", async () => {
      await withTempConfig({
        cfg: { gateway: { trustedProxies: ["127.0.0.1", "::1"] } },
        prefix: "probe-readyz-loopback-proxy-direct",
        run: async () => {
          const server = createTestGatewayServer({
            resolvedAuth: AUTH_TOKEN,
            overrides: { getReadiness },
          });
          for (const reqParams of [
            { path: "/readyz", remoteAddress: "127.0.0.1", host: "127.0.0.1:18789" },
            { path: "/readyz", remoteAddress: "::1", host: "[::1]:18789" },
            { path: "/ready", remoteAddress: "127.0.0.1", host: "localhost:18789" },
          ]) {
            const req = createRequest(reqParams);
            const { res, getBody } = createResponse();
            await dispatchRequest(server, req, res);

            expect(res.statusCode).toBe(503);
            expect(JSON.parse(getBody())).toEqual({
              ready: false,
              failing: ["discord", "telegram"],
              uptimeMs: 8_000,
            });
          }
        },
      });
    });

    it("withholds readiness details for unauthenticated proxied /readyz requests", async () => {
      await withTempConfig({
        cfg: { gateway: { trustedProxies: ["127.0.0.1", "::1"] } },
        prefix: "probe-readyz-loopback-proxy-proxied",
        run: async () => {
          const server = createTestGatewayServer({
            resolvedAuth: AUTH_TOKEN,
            overrides: { getReadiness },
          });
          for (const headers of PROXIED_HEADERS) {
            const req = createRequest({
              path: "/readyz",
              remoteAddress: "127.0.0.1",
              host: "127.0.0.1:18789",
              headers,
            });
            const { res, getBody } = createResponse();
            await dispatchRequest(server, req, res);

            expect(res.statusCode, JSON.stringify(Object.keys(headers))).toBe(503);
            expect(JSON.parse(getBody()), JSON.stringify(Object.keys(headers))).toEqual({ ready: false });
          }
        },
      });
    });

    it("withholds readiness details for loopback sockets with a non-loopback Host", async () => {
      await withTempConfig({
        cfg: { gateway: { trustedProxies: ["127.0.0.1", "::1"] } },
        prefix: "probe-readyz-loopback-proxy-host",
        run: async () => {
          const server = createTestGatewayServer({
            resolvedAuth: AUTH_TOKEN,
            overrides: { getReadiness },
          });
          for (const host of ["gateway.test", "box.tail1234.ts.net"]) {
            const req = createRequest({
              path: "/readyz",
              remoteAddress: "127.0.0.1",
              host,
            });
            const { res, getBody } = createResponse();
            await dispatchRequest(server, req, res);

            expect(res.statusCode, host).toBe(503);
            expect(JSON.parse(getBody()), host).toEqual({ ready: false });
          }
        },
      });
    });

    it("still returns details for authenticated proxied /readyz requests", async () => {
      await withTempConfig({
        cfg: { gateway: { trustedProxies: ["127.0.0.1", "::1"] } },
        prefix: "probe-readyz-loopback-proxy-auth",
        run: async () => {
          const server = createTestGatewayServer({
            resolvedAuth: AUTH_TOKEN,
            overrides: { getReadiness },
          });
          const req = createRequest({
            path: "/readyz",
            remoteAddress: "127.0.0.1",
            host: "gateway.test",
            authorization: "Bearer test-token",
            headers: { "x-forwarded-for": "203.0.113.10" },
          });
          const { res, getBody } = createResponse();
          await dispatchRequest(server, req, res);

          expect(res.statusCode).toBe(503);
          expect(JSON.parse(getBody())).toEqual({
            ready: false,
            failing: ["discord", "telegram"],
            uptimeMs: 8_000,
          });
        },
      });
    });
  });
});
