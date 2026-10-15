import { afterEach, describe, expect, it, vi } from "vitest";
import { emitUiCardsChanged } from "../../ui-cards/events.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { UI_CARDS_CHANGED_EVENT, wireUiCardsChangedEvents } from "./ui-cards-events.js";
import type { GatewayWsClient } from "./ws-types.js";

/**
 * A card moved: the pages that have its chat open hear it with the card's
 * numbers, no other connection does, and through the real broadcaster only an
 * operator who may read cards receives the frame.
 */

const CHAT = "agent:main:main";
const OTHER = "agent:main:other";
const CHANGE = { uiId: "ui_abcdefghijklmnopqrst", sessionKey: CHAT, state: "open" as const, round: 2, revision: 2 };

let stop: () => void = () => {};

afterEach(() => {
  stop();
});

function connection(connId: string, role: string, scopes: string[]) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role, scopes } as unknown as GatewayWsClient["connect"],
    connId,
  } as GatewayWsClient;
  return { client, socket };
}

describe("ui.cards.changed", () => {
  it("goes to the card's chat's own subscribers with the numbers only, and to nobody for a chat nobody has open", () => {
    const subscribers = new Map<string, ReadonlySet<string>>([[CHAT, new Set(["conn-a", "conn-b"])]]);
    const sent: Array<{ event: string; payload: unknown; connIds: string[] }> = [];
    stop = wireUiCardsChangedEvents({
      subscribersOf: (sessionKey) => subscribers.get(sessionKey) ?? new Set<string>(),
      broadcastToConnIds: (event, payload, connIds) => sent.push({ event, payload, connIds: [...connIds] }),
    });

    emitUiCardsChanged(CHANGE);
    emitUiCardsChanged({ ...CHANGE, sessionKey: OTHER });

    expect(sent).toEqual([{ event: UI_CARDS_CHANGED_EVENT, payload: CHANGE, connIds: ["conn-a", "conn-b"] }]);
    expect(UI_CARDS_CHANGED_EVENT).toBe("ui.cards.changed");
  });

  it("reaches read-scoped operators and no node or unscoped connection through the real broadcaster", () => {
    const reader = connection("reader", "operator", ["operator.read"]);
    const writer = connection("writer", "operator", ["operator.write"]);
    const unscoped = connection("unscoped", "operator", ["operator.pairing"]);
    const node = connection("node", "node", []);
    const { broadcastToConnIds } = createGatewayBroadcaster({
      clients: new Set([reader.client, writer.client, unscoped.client, node.client]),
    });
    stop = wireUiCardsChangedEvents({
      subscribersOf: () => new Set(["reader", "writer", "unscoped", "node"]),
      broadcastToConnIds: (event, payload, connIds) => broadcastToConnIds(event, payload, connIds),
    });

    emitUiCardsChanged(CHANGE);

    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    expect(writer.socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(reader.socket.send.mock.calls[0]?.[0] as string)).toMatchObject({
      type: "event",
      event: "ui.cards.changed",
      payload: CHANGE,
    });
    // In the subscriber set and still told nothing: the guard asks READ.
    expect(unscoped.socket.send).not.toHaveBeenCalled();
    expect(node.socket.send).not.toHaveBeenCalled();
  });

  it("stops when the gateway closes", () => {
    const sent: unknown[] = [];
    stop = wireUiCardsChangedEvents({
      subscribersOf: () => new Set(["conn-a"]),
      broadcastToConnIds: (event) => sent.push(event),
    });
    stop();
    emitUiCardsChanged(CHANGE);
    expect(sent).toEqual([]);
  });
});
