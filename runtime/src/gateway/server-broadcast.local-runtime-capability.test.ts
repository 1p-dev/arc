import { describe, expect, test, vi } from "vitest";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import type { GatewayWsClient } from "./server/ws-types.js";

describe("gateway local runtime capability broadcasts", () => {
  test("does not deliver broadcast or targeted events to capability connections", () => {
    const socket = {
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };
    const client: GatewayWsClient = {
      socket: socket as unknown as GatewayWsClient["socket"],
      connect: { role: "operator", scopes: [] } as unknown as GatewayWsClient["connect"],
      connId: "local-runtime-1",
      internal: {
        localRuntimeCapability: {
          capabilityId: "capability-1",
          agentId: "agent-1",
          allowedMethods: ["health"],
          allowedHttpOperations: [],
          issuedAtMs: 1,
          expiresAtMs: 2,
        },
      },
    };
    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({
      clients: new Set([client]),
    });

    broadcast("tick", { ts: 1 });
    broadcast("agent", { runId: "run-1" });
    broadcastToConnIds("chat", { message: "private" }, new Set([client.connId]));

    expect(socket.send).not.toHaveBeenCalled();
  });
});
