import { describe, expect, test, vi } from "vitest";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * `platform.upgrade.changed` is the platform link telling operators that the
 * control plane's upgrade status for this instance moved. Every connected
 * client is in the broadcast set, node-role companions included, and an event
 * absent from the guard table reaches all of them; this pins the guard so a
 * typo in its key cannot quietly send the event to companions, which have no
 * upgrade banner to draw. The name is the literal the poller broadcasts.
 */
const EVENT = "platform.upgrade.changed";

const STATUS = {
  upgradeAvailable: true,
  current: { gateway: "0.3.300", ui: "0.3.300" },
  target: { name: "0.3.301", gateway: "0.3.301", ui: "0.3.301" },
  deadline: null,
  state: null,
  operationId: null,
};

function connection(role: string, scopes: string[]) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client: GatewayWsClient = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role, scopes } as unknown as GatewayWsClient["connect"],
    connId: `conn-${role}-${scopes.join("+") || "none"}`,
  } as GatewayWsClient;
  return { client, socket };
}

describe("platform.upgrade.changed broadcast scope", () => {
  test("reaches read-scoped operators and no node connection", () => {
    const reader = connection("operator", ["operator.read"]);
    const writer = connection("operator", ["operator.write"]);
    const admin = connection("operator", ["operator.admin"]);
    const node = connection("node", []);
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([reader.client, writer.client, admin.client, node.client]),
    });

    broadcast(EVENT, { status: STATUS }, { dropIfSlow: true });

    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    expect(writer.socket.send).toHaveBeenCalledTimes(1);
    expect(admin.socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(reader.socket.send.mock.calls[0][0] as string)).toMatchObject({
      type: "event",
      event: EVENT,
      payload: { status: STATUS },
    });
    // The node is in the same set and still hears nothing.
    expect(node.socket.send).not.toHaveBeenCalled();
  });

  test("withholds it from an operator with no read-bearing scope", () => {
    const unscoped = connection("operator", ["operator.pairing"]);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([unscoped.client]) });

    broadcast(EVENT, { status: STATUS }, { dropIfSlow: true });

    expect(unscoped.socket.send).not.toHaveBeenCalled();
  });

  test("withholds it from a node even when it claims operator scopes", () => {
    // The guard rejects any role that is not `operator`, scopes or not: a
    // companion that claims read scopes under the node role hears nothing.
    const claimant = connection("node", ["operator.read", "operator.admin"]);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([claimant.client]) });

    broadcast(EVENT, { status: null });

    expect(claimant.socket.send).not.toHaveBeenCalled();
  });
});
