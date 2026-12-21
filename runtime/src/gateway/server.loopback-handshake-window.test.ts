import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { callGatewayTool } from "../agents/tools/gateway.js";
import {
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  readConnectChallengeNonce,
  testState,
} from "./test-helpers.js";

installGatewayTestHooks();

// A fake token: no real credential appears in this file.
const GATEWAY_TOKEN = "loopback-window-fixture"; // secret-scan-ok: test fixture

// Scaled stand-ins for the live 10 s / 30 s windows.
const SHORT_WINDOW_MS = 300;
const LOOPBACK_WINDOW_MS = 4_000;

const ENV_KEYS = [
  "PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS",
  "PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS",
  "PLAYER_ONE_GATEWAY_TOKEN",
] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    if (process.env[key] !== undefined) {
      savedEnv[key] = process.env[key];
    }
  }
  delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
  process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = String(SHORT_WINDOW_MS);
  process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS = String(LOOPBACK_WINDOW_MS);
});

// A reverse proxy on loopback is trusted, as on a live install behind one.
async function startHarness(): Promise<Harness> {
  const { writeConfigFile } = await import("../config/config.js");
  await writeConfigFile({ gateway: { trustedProxies: ["127.0.0.1", "::1"] } });
  testState.gatewayAuth = { mode: "token", token: GATEWAY_TOKEN };
  return await createGatewaySuiteHarness();
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});

type Harness = Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

function waitClose(ws: WebSocket, startedAt: number) {
  return new Promise<{ code: number; reason: string; elapsedMs: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket did not close")), LOOPBACK_WINDOW_MS + 4_000);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString(), elapsedMs: Date.now() - startedAt });
    });
  });
}

async function idleCloseAfter(harness: Harness, headers?: Record<string, string>) {
  const startedAt = Date.now();
  const ws = await harness.openWs(headers);
  await readConnectChallengeNonce(ws);
  return await waitClose(ws, startedAt);
}

function sendConnect(ws: WebSocket, auth: Record<string, string> | undefined) {
  ws.send(
    JSON.stringify({
      type: "req",
      id: "connect-1",
      method: "connect",
      params: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "gateway-client", version: "1.0.0", platform: "linux", mode: "backend" },
        role: "operator",
        ...(auth ? { auth } : {}),
      },
    }),
  );
}

describe("loopback handshake window with a loopback reverse proxy in trustedProxies", () => {
  it("gives a direct loopback upgrade with the gateway token the long window", async () => {
    const harness = await startHarness();
    try {
      const closed = await idleCloseAfter(harness, { authorization: `Bearer ${GATEWAY_TOKEN}` });
      expect(closed.code).toBe(1000);
      expect(closed.reason).toBe("handshake timeout");
      expect(closed.elapsedMs).toBeGreaterThanOrEqual(LOOPBACK_WINDOW_MS - 200);
    } finally {
      await harness.close();
    }
  });

  it("keeps the short window for a missing or wrong token", async () => {
    const harness = await startHarness();
    try {
      for (const headers of [undefined, { authorization: "Bearer wrong-fixture" }]) {
        const closed = await idleCloseAfter(harness, headers);
        expect(closed.reason).toBe("handshake timeout");
        expect(closed.elapsedMs).toBeLessThan(LOOPBACK_WINDOW_MS / 2);
      }
    } finally {
      await harness.close();
    }
  });

  it("keeps the short window for a proxied request, even with the right token", async () => {
    const harness = await startHarness();
    const proxied: Array<Record<string, string>> = [
      { "x-forwarded-for": "203.0.113.10" },
      { "x-forwarded-for": "127.0.0.1" },
      { "x-real-ip": "127.0.0.1" },
      { forwarded: "for=127.0.0.1" },
      { "x-forwarded-host": "gateway.example.com" },
      { "x-forwarded-proto": "https" },
      { via: "1.1 proxy" },
    ];
    try {
      for (const extra of proxied) {
        const closed = await idleCloseAfter(harness, { authorization: `Bearer ${GATEWAY_TOKEN}`, ...extra });
        expect(closed.reason, JSON.stringify(Object.keys(extra))).toBe("handshake timeout");
        expect(closed.elapsedMs, JSON.stringify(Object.keys(extra))).toBeLessThan(LOOPBACK_WINDOW_MS / 2);
      }
    } finally {
      await harness.close();
    }
  });

  it("still refuses at connect a socket that had the long window but sends a wrong or missing token", async () => {
    const harness = await startHarness();
    const wrongConnectAuth = { token: "wrong-connect-fixture" }; // secret-scan-ok: test fixture
    try {
      for (const auth of [wrongConnectAuth, undefined]) {
        const ws = await harness.openWs({ authorization: `Bearer ${GATEWAY_TOKEN}` });
        await readConnectChallengeNonce(ws);
        const closed = waitClose(ws, Date.now());
        sendConnect(ws, auth);
        expect((await closed).code).toBe(1008);
      }
    } finally {
      await harness.close();
    }
  });

  it("an in-process tool call survives a pre-hello stall longer than the short window and its own timeout", async () => {
    const harness = await startHarness();
    const stallMs = SHORT_WINDOW_MS * 5;
    const originalSend = Reflect.get(WebSocket.prototype, "send") as (...args: unknown[]) => void;
    // Hold the client's `connect` frame back, as a busy event loop does.
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
      this: WebSocket,
      data: unknown,
      ...rest: unknown[]
    ) {
      if (typeof data === "string" && data.includes('"method":"connect"')) {
        setTimeout(() => originalSend.call(this, data, ...rest), stallMs);
        return;
      }
      originalSend.call(this, data, ...rest);
    } as never);
    try {
      // Without the long window the gateway closes the socket before `connect`
      // lands, on both tries, and the call rejects with "handshake timeout".
      // The caller's own timeout is shorter than the stall too, as a teammate
      // start's 10 s is: it counts from hello for an in-process call.
      const result = await callGatewayTool<{ ok?: boolean }>("health", { timeoutMs: stallMs - 500 });
      expect(result).toBeTruthy();
    } finally {
      await harness.close();
    }
  });
});
