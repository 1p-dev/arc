import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentsMonitor } from "../monitors/agents";
import { GatewayClient } from "./client";
import type { GatewayConfig, HealthSnapshot, HelloPayload, ResponseFrame } from "./types";

// The hello's snapshot is the only health a full fetch of the agents page reads,
// and a tab stays connected for hours. These pin that the client keeps
// `snapshot.health` at the newest health the runtime has broadcast, so a full
// fetch never puts the agents back to the numbers they had at connect.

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

const CONFIG: GatewayConfig = {
  url: "wss://gw.example.test/ws",
  token: "",
  bootstrapToken: "boot",
  sessionKey: "agent:main:main",
  language: "English",
  sidecarUrl: "",
  sidecarToken: "",
};

const healthWith = (count: number): HealthSnapshot => ({
  ok: true,
  ts: count,
  agents: [
    {
      agentId: "alpha",
      isDefault: true,
      heartbeat: { enabled: true, every: "30m" },
      sessions: { count, recent: [] },
    },
  ],
});

const helloWith = (health: HealthSnapshot): HelloPayload => ({
  type: "hello-ok",
  protocol: 3,
  server: { version: "0.0.0-test", host: "gw.example.test", connId: "conn-1" },
  features: { methods: [], events: [] },
  snapshot: { presence: [], health, bootedAtMs: 1 },
  policy: { maxPayload: 1024, maxBufferedBytes: 2048, tickIntervalMs: 31_000 },
});

const clients: GatewayClient[] = [];

async function connected(hello: HelloPayload): Promise<{ client: GatewayClient; socket: FakeSocket }> {
  const client = new GatewayClient();
  clients.push(client);
  client.connect(CONFIG);
  const socket = FakeSocket.all.at(-1);
  if (!socket) throw new Error("no socket opened");
  socket.open();
  socket.receive({ type: "event", event: "connect.challenge", payload: { nonce: "nonce-1" } });
  await vi.advanceTimersByTimeAsync(0);
  const connect = socket.sent
    .map((raw) => JSON.parse(raw) as { method?: string; id: string })
    .find((frame) => frame.method === "connect");
  if (!connect) throw new Error("connect request was not sent");
  socket.receive({ type: "res", id: connect.id, ok: true, payload: hello });
  expect(client.status).toBe("connected");
  return { client, socket };
}

const healthEvent = (payload: unknown) => ({ type: "event", event: "health", payload });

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

describe("gateway client snapshot health", () => {
  it("takes each health broadcast, and keeps the rest of the hello's snapshot", async () => {
    const { client, socket } = await connected(helloWith(healthWith(1)));
    expect(client.snapshot?.health.agents[0].sessions.count).toBe(1);

    socket.receive(healthEvent(healthWith(7)));

    expect(client.snapshot?.health.agents[0].sessions.count).toBe(7);
    expect(client.snapshot?.bootedAtMs).toBe(1);
  });

  it("has the new health in place before a subscriber hears the event", async () => {
    const { client, socket } = await connected(helloWith(healthWith(1)));
    const seen: number[] = [];
    client.on("health", () => {
      seen.push(client.snapshot?.health.agents[0].sessions.count ?? -1);
    });

    socket.receive(healthEvent(healthWith(4)));

    expect(seen).toEqual([4]);
  });

  it("ignores a health event that carries no agent list", async () => {
    const { client, socket } = await connected(helloWith(healthWith(3)));

    socket.receive(healthEvent(null));
    socket.receive(healthEvent({ ok: true }));

    expect(client.snapshot?.health.agents[0].sessions.count).toBe(3);
  });
});

class FetchingAgentsMonitor extends AgentsMonitor {
  fetch(gateway: GatewayClient) {
    return this.fetchData(gateway);
  }
}

describe("agents page full fetch on a long-lived connection", () => {
  it("shows the session counts and heartbeat of the last health broadcast, not the ones from connect", async () => {
    const { client, socket } = await connected(helloWith(healthWith(1)));
    const later = healthWith(9);
    later.agents[0].heartbeat = { enabled: false, every: "1h" };
    socket.receive(healthEvent(later));

    vi.spyOn(client, "request").mockImplementation(async (method: string): Promise<ResponseFrame> => {
      if (method === "agents.list") {
        return {
          type: "res",
          id: "r1",
          ok: true,
          payload: { defaultId: "alpha", mainKey: "agent:alpha:main", agents: [{ id: "alpha" }] },
        };
      }
      return { type: "res", id: "r2", ok: false, error: { code: "UNAVAILABLE", message: method } };
    });

    const state = await new FetchingAgentsMonitor().fetch(client);

    expect(state.agents[0].sessions.count).toBe(9);
    expect(state.agents[0].heartbeat).toEqual({ enabled: false, every: "1h" });
  });
});
