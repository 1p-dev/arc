import { describe, expect, it, vi } from "vitest";
import { emitAppsChanged } from "../../apps/events.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { GATEWAY_EVENTS } from "../server-methods-list.js";
import { APPS_CHANGED_EVENT, wireAppsChangedEvents } from "./apps-events.js";
import type { GatewayWsClient } from "./ws-types.js";

function connection(connId: string, role: string, scopes: string[]) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role, scopes } as unknown as GatewayWsClient["connect"],
    connId,
  } as GatewayWsClient;
  return { client, socket };
}

describe("apps.changed", () => {
  it("reaches every operator connection that may read, with the revision only, and no node or scope-less connection", () => {
    const reader = connection("conn-read", "operator", ["operator.read"]);
    const node = connection("conn-node", "node", ["operator.read"]);
    const blind = connection("conn-blind", "operator", []);
    const broadcaster = createGatewayBroadcaster({ clients: new Set([reader.client, node.client, blind.client]) });
    const off = wireAppsChangedEvents({ broadcast: (event, payload) => broadcaster.broadcast(event, payload) });
    emitAppsChanged();
    off();
    emitAppsChanged();

    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    expect(node.socket.send).not.toHaveBeenCalled();
    expect(blind.socket.send).not.toHaveBeenCalled();
    const frame = JSON.parse(String(reader.socket.send.mock.calls[0]?.[0]));
    expect(frame).toMatchObject({ event: APPS_CHANGED_EVENT });
    expect(Object.keys(frame.payload)).toEqual(["rev"]);
  });

  it("is advertised in the hello frame", () => {
    expect(GATEWAY_EVENTS).toContain(APPS_CHANGED_EVENT);
  });
});
