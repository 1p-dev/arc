import { describe, expect, it, vi } from "vitest";
import { emitSharesChanged } from "../../sharing/events.js";
import { SHARES_CHANGED_EVENT } from "../../sharing/types.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { GATEWAY_EVENTS } from "../server-methods-list.js";
import { wireSharesChangedEvents } from "./shares-events.js";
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

describe("shares.changed (private-repo/1p/plans/shared-documents/ D30)", () => {
  it("reaches every operator connection that may read, with ids and a rising revision only, and no node connection", () => {
    const reader = connection("conn-read", "operator", ["operator.read"]);
    const writer = connection("conn-write", "operator", ["operator.write"]);
    const node = connection("conn-node", "node", ["operator.read"]);
    const blind = connection("conn-blind", "operator", []);
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([reader.client, writer.client, node.client, blind.client]),
    });
    const off = wireSharesChangedEvents({ broadcast: (event, payload) => broadcaster.broadcast(event, payload) });
    emitSharesChanged({ shareId: "s-1", sessionKey: "agent:general:dashboard:x" });
    emitSharesChanged({ shareId: "s-1" });
    off();
    emitSharesChanged({ shareId: "s-2" });

    expect(reader.socket.send).toHaveBeenCalledTimes(2);
    expect(writer.socket.send).toHaveBeenCalledTimes(2);
    expect(node.socket.send).not.toHaveBeenCalled();
    expect(blind.socket.send).not.toHaveBeenCalled();
    const frames = reader.socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    expect(frames[0]).toMatchObject({ event: SHARES_CHANGED_EVENT });
    expect(Object.keys(frames[0].payload).toSorted()).toEqual(["rev", "sessionKey", "shareId"]);
    expect(frames[1].payload.rev).toBeGreaterThan(frames[0].payload.rev);
  });

  it("is advertised in the hello frame", () => {
    expect(GATEWAY_EVENTS).toContain(SHARES_CHANGED_EVENT);
  });
});
