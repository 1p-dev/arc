import { describe, expect, it, vi } from "vitest";
import { emitTeamsChanged } from "../../teams/events.js";
import { TEAMS_CHANGED_EVENT } from "../../teams/types.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { GATEWAY_EVENTS } from "../server-methods-list.js";
import { wireTeamsChangedEvents } from "./teams-events.js";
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

describe("teams.changed (private-repo/1p/plans/teams/PLAN.md)", () => {
  it("reaches every operator connection that may read, with the team ids only, and no node or scope-less connection", () => {
    const reader = connection("conn-read", "operator", ["operator.read"]);
    const writer = connection("conn-write", "operator", ["operator.write"]);
    const node = connection("conn-node", "node", ["operator.read"]);
    const blind = connection("conn-blind", "operator", []);
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([reader.client, writer.client, node.client, blind.client]),
    });
    const off = wireTeamsChangedEvents({ broadcast: (event, payload) => broadcaster.broadcast(event, payload) });
    emitTeamsChanged(["team-b", "team-a", "team-b"]);
    emitTeamsChanged([]);
    off();
    emitTeamsChanged(["team-c"]);

    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    expect(writer.socket.send).toHaveBeenCalledTimes(1);
    expect(node.socket.send).not.toHaveBeenCalled();
    expect(blind.socket.send).not.toHaveBeenCalled();
    const frame = JSON.parse(String(reader.socket.send.mock.calls[0]?.[0]));
    expect(frame).toMatchObject({ event: TEAMS_CHANGED_EVENT });
    expect(frame.payload).toEqual({ teamIds: ["team-a", "team-b"] });
  });

  it("is advertised in the hello frame", () => {
    expect(GATEWAY_EVENTS).toContain(TEAMS_CHANGED_EVENT);
  });
});
