import { describe, expect, it } from "vitest";
import {
  AUTH_TOKEN,
  AUTH_NONE,
  createRequest,
  createResponse,
  dispatchRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";
import type { ReadinessChecker } from "./server/readiness.js";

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

  // Shakedown F9. A readiness probe is the one request whose latency IS its
  // answer: kubectl fails it on a timeout and takes the pod out of service. The
  // stage list is awaited one entry at a time, so every stage the probe sits
  // behind is another point at which its answer waits on whatever else the
  // event loop is doing -- and the probe used to sit behind ALL of them,
  // including every plugin route and the Control UI's filesystem reads. These
  // pin that no other stage runs first.
  for (const path of ["/healthz", "/ready", "/readyz"]) {
    it(`answers ${path} before any other request stage runs`, async () => {
      const getReadiness: ReadinessChecker = () => ({ ready: true, failing: [], uptimeMs: 1_000 });
      const stagesRun: string[] = [];
      const record = (name: string) => async () => {
        stagesRun.push(name);
        return false;
      };

      await withGatewayServer({
        prefix: `probe-first-${path.replace(/\W+/gu, "")}`,
        resolvedAuth: AUTH_NONE,
        overrides: {
          getReadiness,
          handleConnectionRequest: record("connections"),
          handlePluginRequest: record("plugins"),
        },
        run: async (server) => {
          const req = createRequest({ path });
          const { res } = createResponse();
          await dispatchRequest(server, req, res);

          expect(res.statusCode).toBe(200);
          expect(stagesRun).toEqual([]);
        },
      });
    });
  }

  it("still reaches the later stages for a path the probes do not own", async () => {
    // The control that the recorder above is live: without it, "no stage ran"
    // is what a dead handler reports for every path.
    const stagesRun: string[] = [];
    await withGatewayServer({
      prefix: "probe-first-control",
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
});
