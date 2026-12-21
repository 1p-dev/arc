import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_LOOPBACK_HANDSHAKE_TIMEOUT_MS,
  MAX_PREAUTH_PAYLOAD_BYTES,
  getHandshakeTimeoutMs,
  getLoopbackHandshakeTimeoutMs,
} from "./server-constants.js";
import {
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  readConnectChallengeNonce,
} from "./test-helpers.server.js";

installGatewayTestHooks();

let cleanupEnv: Array<() => void> = [];

afterEach(async () => {
  while (cleanupEnv.length > 0) {
    cleanupEnv.pop()?.();
  }
});

describe("gateway pre-auth hardening", () => {
  it("defaults outside handshake timeout to 10 s and loopback token handshake timeout to 30 s", () => {
    const prevGlobal = process.env.PLAYER_ONE_HANDSHAKE_TIMEOUT_MS;
    const prevTest = process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    const prevLoopback = process.env.PLAYER_ONE_LOOPBACK_HANDSHAKE_TIMEOUT_MS;
    const prevTestLoopback = process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS;
    delete process.env.PLAYER_ONE_HANDSHAKE_TIMEOUT_MS;
    delete process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    delete process.env.PLAYER_ONE_LOOPBACK_HANDSHAKE_TIMEOUT_MS;
    delete process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS;
    cleanupEnv.push(() => {
      if (prevGlobal !== undefined) {
        process.env.PLAYER_ONE_HANDSHAKE_TIMEOUT_MS = prevGlobal;
      }
      if (prevTest !== undefined) {
        process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = prevTest;
      }
      if (prevLoopback !== undefined) {
        process.env.PLAYER_ONE_LOOPBACK_HANDSHAKE_TIMEOUT_MS = prevLoopback;
      }
      if (prevTestLoopback !== undefined) {
        process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS = prevTestLoopback;
      }
    });

    expect(DEFAULT_HANDSHAKE_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_LOOPBACK_HANDSHAKE_TIMEOUT_MS).toBe(30_000);
    expect(getHandshakeTimeoutMs()).toBe(10_000);
    expect(getLoopbackHandshakeTimeoutMs()).toBe(30_000);
  });

  it("closes idle unauthenticated sockets after the handshake timeout", async () => {
    const previous = process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = "200";
    cleanupEnv.push(() => {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
      } else {
        process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = previous;
      }
    });

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      const startedAt = Date.now();
      const closePromise = new Promise<{ code: number; reason: string; elapsedMs: number }>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("idle unauthenticated socket was not closed after handshake timeout"));
        }, 5_000);
        ws.once("close", (code, reason) => {
          clearTimeout(timer);
          resolve({ code, reason: reason.toString(), elapsedMs: Date.now() - startedAt });
        });
      });
      const nonce = await readConnectChallengeNonce(ws);
      expect(nonce).toBeTruthy();
      const close = await closePromise;
      expect(close.code).toBe(1000);
      expect(close.reason).toBe("handshake timeout");
      expect(close.elapsedMs).toBeGreaterThan(0);
      expect(close.elapsedMs).toBeLessThan(1_000);
    } finally {
      await harness.close();
    }
  });

  it("grants the longer handshake window only to direct loopback upgrades with the gateway token, and still enforces connect auth", async () => {
    const prevGlobal = process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    const prevLoopback = process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS;
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = "150";
    process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS = "900";
    cleanupEnv.push(() => {
      if (prevGlobal === undefined) {
        delete process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
      } else {
        process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = prevGlobal;
      }
      if (prevLoopback === undefined) {
        delete process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS;
      } else {
        process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS = prevLoopback;
      }
    });

    const token = "loopback-handshake-fixture"; // secret-scan-ok: test fixture
    const harness = await createGatewaySuiteHarness({
      serverOptions: { auth: { mode: "token", token } },
    });
    const waitClose = (ws: Awaited<ReturnType<typeof harness.openWs>>, startedAt: number) =>
      new Promise<{ code: number; reason: string; elapsedMs: number }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("socket did not close")), 5_000);
        ws.once("close", (code, reason) => {
          clearTimeout(timer);
          resolve({ code, reason: reason.toString(), elapsedMs: Date.now() - startedAt });
        });
      });

    try {
      // 1. Direct loopback with the gateway's own token gets the longer window (stays open past 150 ms).
      const authedStart = Date.now();
      const authedWs = await harness.openWs({ authorization: `Bearer ${token}` });
      await readConnectChallengeNonce(authedWs);
      const authedClose = await waitClose(authedWs, authedStart);
      expect(authedClose.code).toBe(1000);
      expect(authedClose.reason).toBe("handshake timeout");
      expect(authedClose.elapsedMs).toBeGreaterThanOrEqual(700);

      // 2. Missing token keeps the short window.
      const missingStart = Date.now();
      const missingWs = await harness.openWs();
      const missingClose = await waitClose(missingWs, missingStart);
      expect(missingClose.code).toBe(1000);
      expect(missingClose.reason).toBe("handshake timeout");
      expect(missingClose.elapsedMs).toBeLessThan(600);

      // 3. Wrong token keeps the short window.
      const wrongStart = Date.now();
      const wrongWs = await harness.openWs({ authorization: "Bearer wrong-token" });
      const wrongClose = await waitClose(wrongWs, wrongStart);
      expect(wrongClose.code).toBe(1000);
      expect(wrongClose.reason).toBe("handshake timeout");
      expect(wrongClose.elapsedMs).toBeLessThan(600);

      // 4. Untrusted forwarded header (non-local) keeps the short window even with the token.
      const forwardedStart = Date.now();
      const forwardedWs = await harness.openWs({
        authorization: `Bearer ${token}`,
        "x-forwarded-for": "203.0.113.10",
      });
      const forwardedClose = await waitClose(forwardedWs, forwardedStart);
      expect(forwardedClose.code).toBe(1000);
      expect(forwardedClose.reason).toBe("handshake timeout");
      expect(forwardedClose.elapsedMs).toBeLessThan(600);

      // 5. Valid upgrade Authorization header does NOT grant access when connect frame auth is wrong.
      const badConnectWs = await harness.openWs({ authorization: `Bearer ${token}` });
      await readConnectChallengeNonce(badConnectWs);
      const badConnectClosed = waitClose(badConnectWs, Date.now());
      badConnectWs.send(
        JSON.stringify({
          type: "req",
          id: "connect-bad-auth",
          method: "connect",
          params: {
            minProtocol: 3,
            maxProtocol: 3,
            client: { id: "gateway-client", version: "1.0.0", platform: "linux", mode: "backend" },
            role: "operator",
            auth: { token: "wrong-connect-fixture" }, // secret-scan-ok: test fixture
          },
        }),
      );
      const badConnectResult = await badConnectClosed;
      expect(badConnectResult.code).toBe(1008);
    } finally {
      await harness.close();
    }
  });

  it("rejects oversized pre-auth connect frames before application-level auth responses", async () => {
    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      await readConnectChallengeNonce(ws);

      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.once("close", (code, reason) => {
          resolve({ code, reason: reason.toString() });
        });
      });

      const large = "A".repeat(MAX_PREAUTH_PAYLOAD_BYTES + 1024);
      ws.send(
        JSON.stringify({
          type: "req",
          id: "oversized-connect",
          method: "connect",
          params: {
            minProtocol: 3,
            maxProtocol: 3,
            client: { id: "test", version: "1.0.0", platform: "test", mode: "test" },
            pathEnv: large,
            role: "operator",
          },
        }),
      );

      const result = await closed;
      expect(result.code).toBe(1009);
    } finally {
      await harness.close();
    }
  });
});
