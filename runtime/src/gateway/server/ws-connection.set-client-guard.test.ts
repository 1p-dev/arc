import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import type { GatewayWsClient } from "./ws-types.js";

const captured = vi.hoisted(() => ({
  params: undefined as
    | undefined
    | {
        close: (code?: number, reason?: string) => void;
        isClosed: () => boolean;
        getClient: () => GatewayWsClient | null;
        setClient: (next: GatewayWsClient) => boolean;
        socket: WebSocket;
        connId: string;
      },
}));

vi.mock("./ws-connection/message-handler.js", () => ({
  attachGatewayWsMessageHandler: (params: NonNullable<typeof captured.params>) => {
    captured.params = params;
  },
}));

import { attachGatewayWsConnectionHandler } from "./ws-connection.js";

describe("ws-connection setClient guard", () => {
  const servers: WebSocketServer[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    captured.params = undefined;
    for (const ws of sockets.splice(0)) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    for (const wss of servers.splice(0)) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("refuses to register a client in clients once the connection is closed", async () => {
    const clients = new Set<GatewayWsClient>();
    const { broadcast } = createGatewayBroadcaster({ clients });
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected numeric ws server port");
    }

    attachGatewayWsConnectionHandler({
      wss,
      clients,
      port: addr.port,
      canvasHostEnabled: false,
      resolvedAuth: { mode: "token", token: "set-client-guard-fixture", allowTailscale: false }, // secret-scan-ok: test fixture
      gatewayMethods: [],
      events: ["tick"],
      extraHandlers: {},
      logGateway: createSubsystemLogger("test/gateway"),
      logHealth: createSubsystemLogger("test/health"),
      logWsControl: createSubsystemLogger("test/ws"),
      broadcast,
      buildRequestContext: () =>
        ({
          unsubscribeAllSessionEvents: vi.fn(),
          nodeRegistry: { unregister: vi.fn() },
          nodeUnsubscribeAll: vi.fn(),
        }) as unknown as GatewayRequestContext,
    });

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await expect.poll(() => captured.params, { timeout: 5_000 }).toBeDefined();

    const handler = captured.params!;
    const sendSpy = vi.spyOn(handler.socket, "send");
    const closedPromise = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    handler.close(1000, "handshake timeout");
    await closedPromise;

    expect(handler.isClosed()).toBe(true);
    const registered = handler.setClient({
      socket: handler.socket,
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "test", version: "1.0.0", platform: "linux", mode: "ui" },
        role: "operator",
        scopes: ["operator.read"],
      },
      connId: handler.connId,
    });

    expect(registered).toBe(false);
    expect(handler.getClient()).toBeNull();
    expect(clients.size).toBe(0);

    sendSpy.mockClear();
    broadcast("tick", { ts: Date.now() });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("refuses a second setClient registration on the same open socket without leaving an orphan in clients", async () => {
    const clients = new Set<GatewayWsClient>();
    const { broadcast } = createGatewayBroadcaster({ clients });
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected numeric ws server port");
    }

    attachGatewayWsConnectionHandler({
      wss,
      clients,
      port: addr.port,
      canvasHostEnabled: false,
      resolvedAuth: { mode: "token", token: "set-client-guard-fixture", allowTailscale: false }, // secret-scan-ok: test fixture
      gatewayMethods: [],
      events: ["tick"],
      extraHandlers: {},
      logGateway: createSubsystemLogger("test/gateway"),
      logHealth: createSubsystemLogger("test/health"),
      logWsControl: createSubsystemLogger("test/ws"),
      broadcast,
      buildRequestContext: () =>
        ({
          unsubscribeAllSessionEvents: vi.fn(),
          nodeRegistry: { unregister: vi.fn() },
          nodeUnsubscribeAll: vi.fn(),
        }) as unknown as GatewayRequestContext,
    });

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await expect.poll(() => captured.params, { timeout: 5_000 }).toBeDefined();

    const handler = captured.params!;
    const first: GatewayWsClient = {
      socket: handler.socket,
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "test", version: "1.0.0", platform: "linux", mode: "ui" },
        role: "operator",
        scopes: ["operator.read"],
      },
      connId: handler.connId,
    };
    const second: GatewayWsClient = {
      socket: handler.socket,
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "cli", version: "1.0.0", platform: "linux", mode: "cli" },
        role: "node",
        scopes: [],
      },
      connId: handler.connId,
    };

    expect(handler.setClient(first)).toBe(true);
    expect(handler.setClient(second)).toBe(false);
    expect(handler.getClient()).toBe(first);
    expect(clients.size).toBe(1);
    expect(clients.has(first)).toBe(true);
    expect(clients.has(second)).toBe(false);

    const closedPromise = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    handler.close(1000, "done");
    await closedPromise;
    expect(clients.size).toBe(0);
  });
});
