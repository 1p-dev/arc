import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayClient } from "./client";
import { isSignedOut, saveConfig } from "./settings";
import type { GatewayConfig, HelloPayload } from "./types";

const identityMocks = vi.hoisted(() => ({
  deviceToken: "dev-tok-1" as string | null,
  clearDeviceTokenStore: vi.fn(),
  clearAllDeviceTokens: vi.fn(),
  clearDeviceIdentity: vi.fn(),
  saveDeviceTokenStore: vi.fn(),
  storedDeviceId: vi.fn(() => "dev-1"),
}));

vi.mock("./device-identity", () => ({
  loadOrCreateDeviceIdentity: vi.fn(async () => ({
    deviceId: "dev-1",
    publicKey: "pub-1",
    privateKey: "priv-1",
  })),
  signDevicePayload: vi.fn(async () => "sig-1"),
  buildDeviceAuthPayload: vi.fn(() => "payload-1"),
  loadDeviceToken: vi.fn(() => identityMocks.deviceToken),
  saveDeviceTokenStore: (params: { deviceId: string; token: string; role: string; scopes: string[] }) => {
    identityMocks.saveDeviceTokenStore(params);
    identityMocks.deviceToken = params.token; // secret-scan-ok: mock helper copies parameter
  },
  clearDeviceTokenStore: (id: string) => {
    identityMocks.clearDeviceTokenStore(id);
    identityMocks.deviceToken = null;
  },
  clearAllDeviceTokens: () => {
    identityMocks.clearAllDeviceTokens();
    identityMocks.deviceToken = null;
  },
  clearDeviceIdentity: identityMocks.clearDeviceIdentity,
  storedDeviceId: identityMocks.storedDeviceId,
}));

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED;
  }

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.({});
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const STALE_CONFIG: GatewayConfig = {
  url: "wss://gw.example.test/ws",
  token: "",
  bootstrapToken: "stale-bootstrap-0", // secret-scan-ok: test fixture
  sessionKey: "agent:main:main",
  language: "English",
  sidecarUrl: "",
  sidecarToken: "session-0",
};

const FRESH_CONFIG: GatewayConfig = {
  ...STALE_CONFIG,
  bootstrapToken: "fresh-bootstrap-1", // secret-scan-ok: test fixture
  sidecarToken: "session-1",
};

const HELLO_OK: HelloPayload = {
  type: "hello-ok",
  protocol: 3,
  server: { version: "0.0.0-test", host: "gw.example.test", connId: "conn-1" },
  features: { methods: ["job.list"], events: [] },
  snapshot: { presence: [], health: { ok: true, agents: [] }, bootedAtMs: 1 },
  policy: { maxPayload: 1024, maxBufferedBytes: 2048, tickIntervalMs: 31_000 },
  auth: { deviceToken: "dev-tok-2", role: "operator", scopes: ["operator.admin"] },
};

const clients: GatewayClient[] = [];

async function challenge(socket: FakeSocket): Promise<{ id: string; params: { auth?: Record<string, string> } }> {
  socket.open();
  socket.receive({ type: "event", event: "connect.challenge", payload: { nonce: "nonce-1" } });
  await vi.advanceTimersByTimeAsync(0);
  const frame = socket.sent
    .map((raw) => JSON.parse(raw) as { method?: string; id: string; params: { auth?: Record<string, string> } })
    .find((f) => f.method === "connect");
  if (!frame) throw new Error("expected connect request");
  return frame;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  identityMocks.deviceToken = "dev-tok-1";
  identityMocks.clearDeviceTokenStore.mockReset();
  identityMocks.clearAllDeviceTokens.mockReset();
  identityMocks.clearDeviceIdentity.mockReset();
  identityMocks.saveDeviceTokenStore.mockReset();
  localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  while (clients.length > 0) clients.pop()?.disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("GatewayClient parallel device-token connect and bootstrap fallback", () => {
  it("waits for the in-flight auth refresh before falling back to bootstrapToken when deviceToken is rejected", async () => {
    let resolveBootstrap!: (cfg: GatewayConfig | null) => void;
    const bootstrapPromise = new Promise<GatewayConfig | null>((resolve) => {
      resolveBootstrap = resolve;
    });

    const client = new GatewayClient();
    clients.push(client);
    client.connect(STALE_CONFIG, { awaitBootstrapConfig: () => bootstrapPromise });

    const firstSocket = FakeSocket.all[0];
    const firstConnect = await challenge(firstSocket);
    expect(firstConnect.params.auth).toEqual({ deviceToken: "dev-tok-1" });

    // Server rejects stale device token (e.g. pairing reset while session is still valid).
    firstSocket.receive({
      type: "res",
      id: firstConnect.id,
      ok: false,
      error: { code: "INVALID_REQUEST", message: "device token mismatch" },
    });

    // Must NOT immediately retry with the stale bootstrapToken from the prior load.
    expect(identityMocks.clearDeviceTokenStore).toHaveBeenCalledWith("dev-1");
    expect(FakeSocket.all).toHaveLength(1);
    expect(client.status).toBe("connecting");

    // In-flight refresh settles with a fresh bootstrapToken; client retries with it.
    resolveBootstrap(FRESH_CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all).toHaveLength(2);

    const secondSocket = FakeSocket.all[1];
    const secondConnect = await challenge(secondSocket);
    expect(secondConnect.params.auth).toEqual({ bootstrapToken: "fresh-bootstrap-1" }); // secret-scan-ok: test fixture

    secondSocket.receive({ type: "res", id: secondConnect.id, ok: true, payload: HELLO_OK });
    expect(client.status).toBe("connected");
    expect(identityMocks.saveDeviceTokenStore).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: "dev-1", token: "dev-tok-2" }),
    );
  });

  it("opens no retry socket when the parallel auth refresh signs out", async () => {
    let resolveBootstrap!: (cfg: GatewayConfig | null) => void;
    const bootstrapPromise = new Promise<GatewayConfig | null>((resolve) => {
      resolveBootstrap = resolve;
    });

    const client = new GatewayClient();
    clients.push(client);
    client.connect(STALE_CONFIG, { awaitBootstrapConfig: () => bootstrapPromise });

    const firstSocket = FakeSocket.all[0];
    const firstConnect = await challenge(firstSocket);
    firstSocket.receive({
      type: "res",
      id: firstConnect.id,
      ok: false,
      error: { code: "INVALID_REQUEST", message: "device token mismatch" },
    });
    expect(FakeSocket.all).toHaveLength(1);

    // Parallel refresh returns 401 -> store disconnects and bootstrap resolves null.
    client.disconnect();
    resolveBootstrap(null);
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeSocket.all).toHaveLength(1);
    expect(client.status).toBe("disconnected");
  });

  it("wipes identity and credentials immediately on DEVICE_REVOKED without retrying", async () => {
    const client = new GatewayClient();
    clients.push(client);
    saveConfig({ ...STALE_CONFIG, sidecarUrl: "https://gw.example.test" });
    client.connect(STALE_CONFIG, { awaitBootstrapConfig: async () => FRESH_CONFIG });

    const firstSocket = FakeSocket.all[0];
    const firstConnect = await challenge(firstSocket);
    firstSocket.receive({
      type: "res",
      id: firstConnect.id,
      ok: false,
      error: {
        code: "NOT_PAIRED",
        message: "device revoked",
        details: { code: "DEVICE_REVOKED" },
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(identityMocks.clearAllDeviceTokens).toHaveBeenCalledTimes(1);
    expect(identityMocks.clearDeviceIdentity).toHaveBeenCalledTimes(1);
    expect(FakeSocket.all).toHaveLength(1);
    expect(client.status).toBe("pairing-required");
    // As after a person's own sign-out.
    expect(isSignedOut()).toBe(true);
  });

  it("does not take a removed device for the sign-out of a person who has signed in since, as a new device", async () => {
    const client = new GatewayClient();
    clients.push(client);
    client.connect(STALE_CONFIG);
    const socket = FakeSocket.all[0];
    await challenge(socket);
    saveConfig({ ...FRESH_CONFIG, sidecarUrl: "https://gw.example.test" });
    identityMocks.storedDeviceId.mockReturnValueOnce("dev-2");
    sessionStorage.setItem("uc-draft:ui_market:1", "typed on the removed device");
    socket.onclose?.({ code: 1008, reason: "device removed" });
    expect(client.status).toBe("pairing-required");
    expect(isSignedOut()).toBe(false);
    // This page's own typing goes all the same.
    expect(sessionStorage.getItem("uc-draft:ui_market:1")).toBeNull();
  });

  it("updates config in place without reconnecting when URL is unchanged, and reconnects when URL changes", async () => {
    const client = new GatewayClient();
    clients.push(client);
    client.connect(STALE_CONFIG);

    const firstSocket = FakeSocket.all[0];
    const firstConnect = await challenge(firstSocket);
    firstSocket.receive({ type: "res", id: firstConnect.id, ok: true, payload: HELLO_OK });
    expect(client.status).toBe("connected");

    client.updateConfig(FRESH_CONFIG);
    expect(FakeSocket.all).toHaveLength(1);
    expect(client.status).toBe("connected");

    client.updateConfig({ ...FRESH_CONFIG, url: "wss://other.example.test/ws" });
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1].url).toBe("wss://other.example.test/ws");
  });

  it("resets _skipDevice on hello-ok so a later reconnect uses the newly saved device token instead of the spent bootstrap token", async () => {
    const client = new GatewayClient();
    clients.push(client);
    client.connect(FRESH_CONFIG);

    // 1. Stale device token rejected -> falls back to bootstrap token (latches _skipDevice).
    const firstSocket = FakeSocket.all[0];
    const firstConnect = await challenge(firstSocket);
    expect(firstConnect.params.auth).toEqual({ deviceToken: "dev-tok-1" });
    firstSocket.receive({
      type: "res",
      id: firstConnect.id,
      ok: false,
      error: { code: "INVALID_REQUEST", message: "device token mismatch" },
    });

    // 2. Bootstrap connect succeeds and saves fresh deviceToken `dev-tok-2`.
    expect(FakeSocket.all).toHaveLength(2);
    const secondSocket = FakeSocket.all[1];
    const secondConnect = await challenge(secondSocket);
    expect(secondConnect.params.auth).toEqual({ bootstrapToken: "fresh-bootstrap-1" }); // secret-scan-ok: test fixture
    secondSocket.receive({ type: "res", id: secondConnect.id, ok: true, payload: HELLO_OK });
    expect(client.status).toBe("connected");
    expect(identityMocks.deviceToken).toBe("dev-tok-2");

    // 3. Gateway restarts later without page reload -> reconnect must present dev-tok-2, not the spent bootstrap token.
    secondSocket.readyState = FakeSocket.CLOSED;
    secondSocket.onclose?.({ code: 1006, reason: "" });
    await vi.advanceTimersByTimeAsync(1_500);

    expect(FakeSocket.all).toHaveLength(3);
    const thirdSocket = FakeSocket.all[2];
    const thirdConnect = await challenge(thirdSocket);
    expect(thirdConnect.params.auth).toEqual({ deviceToken: "dev-tok-2" });
  });

  it("clears the stale device token while keeping device identity on 1008 platform sign-in ended so re-login uses the fresh bootstrap token", async () => {
    const client = new GatewayClient();
    clients.push(client);
    client.connect(STALE_CONFIG);

    const firstSocket = FakeSocket.all[0];
    const firstConnect = await challenge(firstSocket);
    firstSocket.receive({ type: "res", id: firstConnect.id, ok: true, payload: HELLO_OK });
    expect(client.status).toBe("connected");
    expect(identityMocks.deviceToken).toBe("dev-tok-2");

    // Server ends the platform session, rotating the operator device token and closing with 1008.
    firstSocket.readyState = FakeSocket.CLOSED;
    firstSocket.onclose?.({ code: 1008, reason: "token expired: platform sign-in ended" });

    expect(identityMocks.clearAllDeviceTokens).toHaveBeenCalledTimes(1);
    expect(identityMocks.clearDeviceIdentity).not.toHaveBeenCalled();
    expect(identityMocks.deviceToken).toBeNull();

    // After OIDC re-sign-in mints a fresh bootstrap token, the first connect must send bootstrapToken, not the rotated device token.
    client.connect(FRESH_CONFIG);
    const secondSocket = FakeSocket.all[1];
    const secondConnect = await challenge(secondSocket);
    expect(secondConnect.params.auth).toEqual({ bootstrapToken: "fresh-bootstrap-1" }); // secret-scan-ok: test fixture
  });
});
