import { describe, expect, it, vi } from "vitest";
import { ARC_CHANGED_EVENT, emitArcChanged, onArcChanged } from "../../arc-live/events.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { GATEWAY_EVENTS } from "../server-methods-list.js";
import { wireArcChangedEvents } from "./arc-events.js";
import type { GatewayWsClient } from "./ws-types.js";

/**
 * `arc.changed`: what a page showing an arc live hears when the journal, a
 * session row or a division changes. Operators that may read hear it; a node
 * or a connection with no read scope does not.
 */

function connection(connId: string, role: string, scopes: string[]) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role, scopes } as unknown as GatewayWsClient["connect"],
    connId,
  } as GatewayWsClient;
  return { client, socket };
}

const ENTRY = {
  id: 7,
  at: 1_000,
  kind: "event" as const,
  status: "waiting" as const,
  taskId: "T-1",
  note: "Which database?",
  runtime: false,
};

describe("arc.changed", () => {
  it("reaches every operator that may read, saying what changed, and no node or scope-less connection", () => {
    const reader = connection("conn-read", "operator", ["operator.read"]);
    const writer = connection("conn-write", "operator", ["operator.write"]);
    const node = connection("conn-node", "node", ["operator.read"]);
    const blind = connection("conn-blind", "operator", []);
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([reader.client, writer.client, node.client, blind.client]),
    });
    const off = wireArcChangedEvents({
      broadcast: (event, payload, opts) => broadcaster.broadcast(event, payload, opts),
    });
    emitArcChanged(
      { what: "journal", sessionKey: "agent:main:w1", rootKey: "agent:main:main", divisionIds: ["d1"], entry: ENTRY },
      5,
    );
    off();
    emitArcChanged({ what: "session", sessionKey: "agent:main:w1", reason: "run" });

    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    expect(writer.socket.send).toHaveBeenCalledTimes(1);
    expect(node.socket.send).not.toHaveBeenCalled();
    expect(blind.socket.send).not.toHaveBeenCalled();
    const frame = JSON.parse(String(reader.socket.send.mock.calls[0]?.[0]));
    expect(frame).toMatchObject({ event: ARC_CHANGED_EVENT });
    expect(frame.payload).toEqual({
      what: "journal",
      sessionKey: "agent:main:w1",
      rootKey: "agent:main:main",
      divisionIds: ["d1"],
      entry: ENTRY,
      ts: 5,
    });
  });

  it("is advertised in the hello frame", () => {
    expect(GATEWAY_EVENTS).toContain(ARC_CHANGED_EVENT);
  });

  it("keeps announcing to the other listeners when one throws", () => {
    const heard: string[] = [];
    const offBad = onArcChanged(() => {
      throw new Error("boom");
    });
    const offGood = onArcChanged((change) => heard.push(change.what));
    expect(() =>
      emitArcChanged({ what: "division", sessionKey: "k", divisionIds: ["d"], reason: "placed" }),
    ).not.toThrow();
    offBad();
    offGood();
    expect(heard).toEqual(["division"]);
  });
});
