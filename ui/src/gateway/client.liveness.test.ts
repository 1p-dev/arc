import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayClient } from "./client";
import type { GatewayConfig, HelloPayload } from "./types";

// The browser client's liveness deadlines, driven through a fake socket that
// behaves like a dead link: `close()` starts a closing handshake that nobody
// answers, so no close event ever arrives unless the test sends one. That is
// what an installed PWA meets after the phone suspends it, and each case below
// is a way the client used to sit on a dead socket until the app was restarted.

vi.mock("./device-identity", () => ({
  loadOrCreateDeviceIdentity: vi.fn(async () => ({ deviceId: "dev-1", publicKey: "pub", privateKey: "priv" })),
  signDevicePayload: vi.fn(async () => "sig"),
  buildDeviceAuthPayload: vi.fn(() => "payload"),
  loadDeviceToken: vi.fn(() => null),
  saveDeviceTokenStore: vi.fn(),
  clearDeviceTokenStore: vi.fn(),
  clearAllDeviceTokens: vi.fn(),
  clearDeviceIdentity: vi.fn(),
  storedDeviceId: vi.fn(() => "dev-1"),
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
  closeCalls = 0;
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

  /** A dead link: the closing handshake is never answered, so no close event. */
  close(): void {
    this.closeCalls += 1;
    this.readyState = FakeSocket.CLOSING;
  }

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.({});
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  serverClose(code = 1006, reason = ""): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  get detached(): boolean {
    return this.onopen === null && this.onmessage === null && this.onclose === null;
  }
}

const TICK_INTERVAL_MS = 31_000;

const CONFIG: GatewayConfig = {
  url: "wss://gw.example.test/ws",
  token: "",
  bootstrapToken: "boot",
  sessionKey: "agent:main:main",
  language: "English",
  sidecarUrl: "",
  sidecarToken: "",
};

const HELLO: HelloPayload = {
  type: "hello-ok",
  protocol: 3,
  server: { version: "0.0.0-test", host: "gw.example.test", connId: "conn-1" },
  features: { methods: [], events: [] },
  snapshot: { presence: [], health: { ok: true, agents: [] } },
  policy: { maxPayload: 1024, maxBufferedBytes: 2048, tickIntervalMs: TICK_INTERVAL_MS },
};

const clients: GatewayClient[] = [];

function newClient(): GatewayClient {
  const client = new GatewayClient();
  clients.push(client);
  return client;
}

function lastSocket(): FakeSocket {
  const socket = FakeSocket.all.at(-1);
  if (!socket) throw new Error("no socket opened");
  return socket;
}

/** Open the socket and answer the challenge; resolves once the connect frame is sent. */
async function openAndChallenge(socket: FakeSocket): Promise<{ id: string }> {
  socket.open();
  socket.receive({ type: "event", event: "connect.challenge", payload: { nonce: "nonce-1" } });
  // The connect request is signed asynchronously before it is sent.
  await vi.advanceTimersByTimeAsync(0);
  const frame = socket.sent.map((raw) => JSON.parse(raw) as { method?: string; id: string }).find((f) => f.method === "connect");
  if (!frame) throw new Error("connect request was not sent");
  return frame;
}

async function connected(): Promise<{ client: GatewayClient; socket: FakeSocket }> {
  const client = newClient();
  client.connect(CONFIG);
  const socket = lastSocket();
  const { id } = await openAndChallenge(socket);
  socket.receive({ type: "res", id, ok: true, payload: HELLO });
  expect(client.status).toBe("connected");
  return { client, socket };
}

/** The page comes back to the foreground. */
function resume(): void {
  window.dispatchEvent(new Event("focus"));
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  while (clients.length > 0) {
    clients.pop()?.disconnect();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("gateway client handshake deadline", () => {
  it("gives up on a first connect the runtime never answers, so it can be retried", async () => {
    const client = newClient();
    client.connect(CONFIG);
    const socket = lastSocket();
    socket.open();
    expect(client.status).toBe("challenge");

    // No challenge ever arrives. Short of the deadline the attempt is still live.
    await vi.advanceTimersByTimeAsync(19_000);
    expect(client.status).toBe("challenge");

    await vi.advanceTimersByTimeAsync(1_000);
    // "error" is the status ConnectionManager retries from.
    expect(client.status).toBe("error");
    expect(client.error).toBe("The runtime did not answer in time");
    expect(socket.closeCalls).toBe(1);
    expect(socket.detached).toBe(true);
  });

  it("retries a reconnect whose handshake stalls instead of sitting on Reconnecting", async () => {
    const { client, socket } = await connected();
    socket.serverClose();
    expect(client.status).toBe("reconnecting");

    // The first retry opens, then the link dies mid-handshake: the challenge
    // was sent but never arrives, and no close event fires either.
    await vi.advanceTimersByTimeAsync(1_000);
    const stalled = lastSocket();
    expect(stalled).not.toBe(socket);
    stalled.open();
    expect(client.status).toBe("challenge");

    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.status).toBe("reconnecting");
    expect(stalled.detached).toBe(true);

    // And the next attempt really goes out.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeSocket.all.length).toBe(3);
  });

  it("covers a socket that never finishes opening", async () => {
    const client = newClient();
    client.connect(CONFIG);
    const socket = lastSocket();
    expect(socket.readyState).toBe(FakeSocket.CONNECTING);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.status).toBe("error");
    expect(socket.closeCalls).toBe(1);
  });

  it("stops counting once the runtime answers, even when it keeps the socket open to wait for pairing", async () => {
    const client = newClient();
    client.connect(CONFIG);
    const socket = lastSocket();
    const { id } = await openAndChallenge(socket);
    socket.receive({ type: "res", id, ok: false, error: { code: "NOT_PAIRED", message: "pairing required" } });
    expect(client.status).toBe("pairing-required");

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(client.status).toBe("pairing-required");
    expect(socket.closeCalls).toBe(0);
  });

  it("does not fire on a connection that completed", async () => {
    const { client, socket } = await connected();
    // Ticks keep it alive well past the handshake deadline.
    for (let elapsed = 0; elapsed < 120_000; elapsed += TICK_INTERVAL_MS) {
      await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS);
      socket.receive({ type: "event", event: "tick", payload: {} });
    }
    expect(client.status).toBe("connected");
    expect(socket.closeCalls).toBe(0);
  });
});

describe("gateway client dead-tick deadline", () => {
  it("abandons a silent socket at the deadline without waiting for a close event that never comes", async () => {
    const { client, socket } = await connected();

    await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS * 2 - 1_000);
    expect(client.status).toBe("connected");
    // A request sent in the last second before the deadline.
    const settled = vi.fn();
    client.request("sessions.list").catch((err: Error) => settled(err.message));

    await vi.advanceTimersByTimeAsync(1_000);
    // It used to call close() and keep reporting "connected" until the
    // browser gave up on the closing handshake.
    expect(client.status).toBe("reconnecting");
    expect(socket.detached).toBe(true);
    expect(socket.closeCalls).toBe(1);
    // The caller is released now, not at its own 30s timeout.
    await Promise.resolve();
    expect(settled).toHaveBeenCalledWith("Connection closed");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all.length).toBe(2);
  });
});

describe("gateway client resume", () => {
  it("abandons a socket that went silent while the app was suspended after a short grace, not a full window", async () => {
    const { client, socket } = await connected();

    // The phone suspends the app: the clock moves, no timer runs, no frame arrives.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    resume();

    await vi.advanceTimersByTimeAsync(2_999);
    expect(client.status).toBe("connected");

    await vi.advanceTimersByTimeAsync(1);
    expect(client.status).toBe("reconnecting");
    expect(socket.detached).toBe(true);
  });

  it("keeps a socket that delivers its queued tick inside the grace", async () => {
    const { client, socket } = await connected();

    vi.setSystemTime(Date.now() + 5 * 60_000);
    resume();
    await vi.advanceTimersByTimeAsync(500);
    socket.receive({ type: "event", event: "tick", payload: {} });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.status).toBe("connected");
    expect(socket.closeCalls).toBe(0);
  });

  it("keeps the rest of the window when the last tick is recent", async () => {
    const { client, socket } = await connected();
    await vi.advanceTimersByTimeAsync(10_000);
    socket.receive({ type: "event", event: "tick", payload: {} });

    // Twenty seconds in the background, then back.
    vi.setSystemTime(Date.now() + 20_000);
    resume();

    // The deadline is still measured from the tick: 62s after it, 42s from now.
    await vi.advanceTimersByTimeAsync(41_000);
    expect(client.status).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.status).toBe("reconnecting");
  });
});
