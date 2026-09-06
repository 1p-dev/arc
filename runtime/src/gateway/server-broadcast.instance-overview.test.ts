import { describe, expect, test, vi } from "vitest";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * `instance.overview.changed` broadcasts to read-scoped operators only;
 * node watchers receive updates via the per-watcher fan-out.
 */
function connection(role: string, scopes: string[]) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client: GatewayWsClient = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role, scopes } as unknown as GatewayWsClient["connect"],
    connId: `conn-${role}-${scopes.join("+") || "none"}`,
  } as GatewayWsClient;
  return { client, socket };
}

describe("instance.overview.changed broadcast scope", () => {
  test("reaches read-scoped operators and no node connection", () => {
    const reader = connection("operator", ["operator.read"]);
    const writer = connection("operator", ["operator.write"]);
    const admin = connection("operator", ["operator.admin"]);
    const node = connection("node", []);
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([reader.client, writer.client, admin.client, node.client]),
    });

    broadcast("instance.overview.changed", { server: { version: "1.0.0" } });

    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    expect(writer.socket.send).toHaveBeenCalledTimes(1);
    expect(admin.socket.send).toHaveBeenCalledTimes(1);
    // The node is in the same set and still hears nothing.
    expect(node.socket.send).not.toHaveBeenCalled();
  });

  test("withholds it from an operator with no read-bearing scope", () => {
    const unscoped = connection("operator", ["operator.pairing"]);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([unscoped.client]) });

    broadcast("instance.overview.changed", { server: { version: "1.0.0" } });

    expect(unscoped.socket.send).not.toHaveBeenCalled();
  });
});
