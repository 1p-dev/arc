import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discardSessionAfterRevoke, startSessionRenewal } from "@/gateway/sessionRefresh";
import { isConfigured, isSignedOut, loadConfig, saveConfig } from "@/gateway/settings";

/**
 * Regression test for PR #779 P2-1 (adapted from the independent review probe):
 * DEVICE_REVOKED arriving on the parallel device-token WebSocket while
 * POST /api/auth/refresh is still in flight must NOT be undone when the
 * refresh resolves.
 */

const ids = vi.hoisted(() => ({ token: "dev-tok-1" as string | null, device: null as string | null }));
vi.mock("@/gateway/device-identity", () => ({
  hasStoredDeviceToken: () => ids.token !== null,
  loadOrCreateDeviceIdentity: vi.fn(async () => ({
    deviceId: "dev-1",
    publicKey: "pub-1",
    privateKey: "priv-1",
  })),
  signDevicePayload: vi.fn(async () => "sig-1"),
  buildDeviceAuthPayload: vi.fn(() => "payload-1"),
  loadDeviceToken: vi.fn(() => ids.token),
  saveDeviceTokenStore: vi.fn(),
  clearDeviceTokenStore: () => {
    ids.token = null;
  },
  clearAllDeviceTokens: () => {
    ids.token = null;
  },
  clearDeviceIdentity: vi.fn(),
  // The revoke has cleared it.
  storedDeviceId: () => ids.device,
  TOKEN_STORAGE_KEY: "player-one-device-auth",
}));
vi.mock("@/components/ui/sonner", () => ({ toast: { warning: () => {} } }));
vi.mock("@/monitors/instances", () => ({
  agentsMonitor: { start: () => {}, stop: () => {}, refresh: async () => {} },
}));
vi.mock("@/lib/ui-build-check", () => ({
  probeUiBuild: async () => "current",
  uiBuildKnownStale: () => false,
}));
vi.mock("@/gateway/providerChanges", () => ({ refreshProvidersAfterConfigChange: () => {} }));

class FakeSocket {
  static all: FakeSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(f: unknown) {
    this.onmessage?.({ data: JSON.stringify(f) });
  }
}

const DAY = 86_400_000;
const URL0 = "wss://gw.example.test/ws";

interface AuthRequest {
  url: string;
  method: string;
  authorization: string;
}

function holdRefresh(gatewayUrl: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const requests: AuthRequest[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, window.location.origin).pathname;
    const method = init?.method ?? "GET";
    const authorization = new Headers(init?.headers).get("Authorization") ?? "";
    requests.push({ url, method, authorization });
    if (url === "/api/auth/logout") {
      return { ok: true, status: 204, statusText: "", json: async () => ({}), text: async () => "" } as Response;
    }
    await gate;
    const body = {
      token: "session-1", // secret-scan-ok: test fixture
      bootstrapToken: "bootstrap-1", // secret-scan-ok: test fixture
      gatewayUrl,
      expiresInMs: DAY,
    };
    return {
      ok: true,
      status: 200,
      statusText: "",
      json: async () => body,
      text: async () => "",
    } as Response;
  });
  return { release: () => release(), requests };
}

async function revokeFirstSocket() {
  const s = FakeSocket.all[0];
  s.open();
  s.receive({ type: "event", event: "connect.challenge", payload: { nonce: "n-1" } });
  await vi.advanceTimersByTimeAsync(0);
  const frame = s.sent
    .map((r) => JSON.parse(r) as { method?: string; id: string })
    .find((f) => f.method === "connect");
  if (!frame) throw new Error("no connect frame");
  s.receive({
    type: "res",
    id: frame.id,
    ok: false,
    error: {
      code: "NOT_PAIRED",
      message: "device revoked",
      details: { code: "DEVICE_REVOKED" },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  ids.token = "dev-tok-1";
  ids.device = null;
  localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "debug").mockImplementation(() => {});
  saveConfig({
    url: URL0,
    token: "",
    bootstrapToken: "bootstrap-0", // secret-scan-ok: test fixture
    sessionKey: "agent:main:main",
    language: "English",
    sidecarUrl: "",
    sidecarToken: "session-0", // secret-scan-ok: test fixture
    sidecarIssuedAtMs: Date.now(),
    sidecarExpiresAtMs: Date.now() + DAY,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("DEVICE_REVOKED during parallel auth refresh", () => {
  it("a revoke that lands before the refresh answers still forces sign-in and logs out the new token (same URL)", async () => {
    const auth = holdRefresh(URL0);
    vi.resetModules();
    const store = await import("@/gateway/store");
    await revokeFirstSocket();

    expect(store.gatewayClient.status).toBe("pairing-required");
    expect(isConfigured()).toBe(false);

    auth.release();
    await store.initialConnectPromise;
    await vi.advanceTimersByTimeAsync(0);

    const cfg = loadConfig();
    expect(cfg.sidecarToken).toBe("");
    expect(cfg.bootstrapToken).toBe("");
    expect(cfg.url).toBe("");
    expect(cfg.sidecarIssuedAtMs).toBeUndefined();
    expect(cfg.sidecarExpiresAtMs).toBeUndefined();
    // The refresh wrote the server's address again: still as a person's own sign-out leaves it.
    expect(isSignedOut()).toBe(true);
    expect(isConfigured()).toBe(false);
    expect(store.gatewayClient.status).toBe("pairing-required");
    expect(FakeSocket.all).toHaveLength(1);
    expect(auth.requests).toContainEqual({
      url: "/api/auth/logout",
      method: "POST",
      authorization: "Bearer session-1",
    });
  });

  it("a revoke that lands before the refresh answers opens no new socket and logs out the new token (URL changed)", async () => {
    const auth = holdRefresh("wss://gw2.example.test/ws");
    vi.resetModules();
    const store = await import("@/gateway/store");
    await revokeFirstSocket();

    auth.release();
    await store.initialConnectPromise;
    await vi.advanceTimersByTimeAsync(0);

    const cfg = loadConfig();
    expect(FakeSocket.all).toHaveLength(1);
    expect(cfg.sidecarToken).toBe("");
    expect(cfg.bootstrapToken).toBe("");
    expect(cfg.url).toBe("");
    expect(isConfigured()).toBe(false);
    expect(store.gatewayClient.status).toBe("pairing-required");
    expect(auth.requests).toContainEqual({
      url: "/api/auth/logout",
      method: "POST",
      authorization: "Bearer session-1",
    });
  });

  it("updateConfig refuses to reopen a socket after a revoke even with a changed URL", async () => {
    const auth = holdRefresh(URL0);
    vi.resetModules();
    const store = await import("@/gateway/store");
    await revokeFirstSocket();

    store.gatewayClient.updateConfig({
      ...loadConfig(),
      url: "wss://gw2.example.test/ws",
      bootstrapToken: "bootstrap-2", // secret-scan-ok: test fixture
      sidecarToken: "session-2", // secret-scan-ok: test fixture
    });

    expect(FakeSocket.all).toHaveLength(1);
    expect(store.gatewayClient.status).toBe("pairing-required");

    auth.release();
    await store.initialConnectPromise;
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("startSessionRenewal discards the refreshed session and logs out when a revoke happens while renewal is in flight", async () => {
    const auth = holdRefresh(URL0);
    let revokeEpoch = 0;
    const onSignedOut = vi.fn();
    const stop = startSessionRenewal(onSignedOut, () => revokeEpoch);

    try {
      // Advance past 80% of the 24h session lifetime and mark the tab active.
      vi.advanceTimersByTime(Math.ceil(DAY * 0.85));
      window.dispatchEvent(new Event("pointerdown"));
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();

      // Simulate a device revoke arriving while the renewal request is in flight.
      revokeEpoch += 1;
      saveConfig({
        ...loadConfig(),
        url: "",
        token: "",
        bootstrapToken: "",
        sidecarToken: "",
        sidecarIssuedAtMs: undefined,
        sidecarExpiresAtMs: undefined,
      });

      auth.release();
      await vi.advanceTimersByTimeAsync(0);

      const cfg = loadConfig();
      expect(cfg.sidecarToken).toBe("");
      expect(cfg.bootstrapToken).toBe("");
      expect(cfg.url).toBe("");
      expect(isConfigured()).toBe(false);
      expect(onSignedOut).not.toHaveBeenCalled();
      expect(auth.requests).toContainEqual({
        url: "/api/auth/logout",
        method: "POST",
        authorization: "Bearer session-1",
      });
    } finally {
      stop();
    }
  });

  it("does not take it for the sign-out of a person who has signed in since, as a new device", () => {
    ids.device = "dev-2";
    saveConfig({ ...loadConfig(), sidecarUrl: "https://gw.example.test" });
    discardSessionAfterRevoke({ kind: "signed-out" });
    expect(isConfigured()).toBe(false);
    expect(isSignedOut()).toBe(false);
  });
});
