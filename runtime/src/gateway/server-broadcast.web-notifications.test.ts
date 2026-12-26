import { describe, expect, test, vi } from "vitest";
import { WEB_UI_ALERT_EVENT } from "../notifications/web-ui.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * Broadcaster-level scope and role guards for `notification.web.alert`.
 * Proves independently of `isConnectedWebUiBrowser` that `EVENT_SCOPE_GUARDS`
 * enforces WRITE_SCOPE and operator-only role even when a non-browser or
 * read-only client's connId is passed directly to `broadcast` / `broadcastToConnIds`.
 */
function connection(role: string, scopes: string[], opts?: { connId?: string; localRuntimeCapability?: boolean }) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client: GatewayWsClient = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role, scopes } as unknown as GatewayWsClient["connect"],
    connId: opts?.connId ?? `conn-${role}-${scopes.join("+") || "none"}`,
    ...(opts?.localRuntimeCapability
      ? { internal: { localRuntimeCapability: { token: "local" } } as unknown as GatewayWsClient["internal"] }
      : {}),
  } as GatewayWsClient;
  return { client, socket };
}

const SAMPLE_PAYLOAD = { type: "deliver", itemId: "op_1", kind: "question", level: "normal", ts: 1 };

describe("notification.web.alert broadcast scope and role guards", () => {
  test("reaches admin-scoped operators and withholds from write-only, read-only, pairing, node, and local-runtime clients", () => {
    const reader = connection("operator", ["operator.read"]);
    const pairing = connection("operator", ["operator.pairing"]);
    const writer = connection("operator", ["operator.write"]);
    const admin = connection("operator", ["operator.admin"]);
    const node = connection("node", ["operator.write"]);
    const localRuntime = connection("operator", ["operator.admin"], {
      connId: "conn-local-runtime",
      localRuntimeCapability: true,
    });

    const clients = new Set([
      reader.client,
      pairing.client,
      writer.client,
      admin.client,
      node.client,
      localRuntime.client,
    ]);
    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({ clients });

    // Broadcast path: EVENT_SCOPE_GUARDS alone must block writer, reader, pairing, node, and localRuntime.
    broadcast(WEB_UI_ALERT_EVENT, SAMPLE_PAYLOAD);
    expect(writer.socket.send).not.toHaveBeenCalled();
    expect(admin.socket.send).toHaveBeenCalledTimes(1);
    expect(reader.socket.send).not.toHaveBeenCalled();
    expect(pairing.socket.send).not.toHaveBeenCalled();
    expect(node.socket.send).not.toHaveBeenCalled();
    expect(localRuntime.socket.send).not.toHaveBeenCalled();

    // Targeted broadcastToConnIds path: even if all connIds are explicitly passed, guards still hold.
    const allIds = new Set([...clients].map((c) => c.connId));
    broadcastToConnIds(WEB_UI_ALERT_EVENT, SAMPLE_PAYLOAD, allIds);
    expect(writer.socket.send).not.toHaveBeenCalled();
    expect(admin.socket.send).toHaveBeenCalledTimes(2);
    expect(reader.socket.send).not.toHaveBeenCalled();
    expect(pairing.socket.send).not.toHaveBeenCalled();
    expect(node.socket.send).not.toHaveBeenCalled();
    expect(localRuntime.socket.send).not.toHaveBeenCalled();
  });
});
