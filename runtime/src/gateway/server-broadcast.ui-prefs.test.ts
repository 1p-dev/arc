import { describe, expect, test, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { READ_SCOPE, resolveRequiredOperatorScopeForMethod } from "./method-scopes.js";
import { createGatewayBroadcaster, EVENT_SCOPE_GUARDS } from "./server-broadcast.js";
import { appConnectionMark } from "./server/ws-connection/app-credential-connect.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * `ui.prefs.updated` carries a changed preference to every open window, so the folders, the text size and the side of
 * the tabs are the same in each. It asks the scope `ui.prefs.get` asks.
 */
const EVENT = "ui.prefs.updated";
const PAYLOAD = { prefs: { "panels.side": "left" }, sourceId: "browser-tab-a" };

function connection(role: string | undefined, scopes: string[], internal?: GatewayWsClient["internal"]) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role, scopes } as unknown as GatewayWsClient["connect"],
    connId: `conn-${role ?? "default"}-${scopes.join("+") || "none"}${internal ? "-app" : ""}`,
    ...(internal ? { internal } : {}),
  } as GatewayWsClient;
  return { client, socket };
}

function appConnection() {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Arc live",
    mintedByOwner: true,
  });
  return connection("operator", ["operator.read", "operator.write"], { app: appConnectionMark(record) });
}

function send(connections: Array<ReturnType<typeof connection>>) {
  const { broadcast } = createGatewayBroadcaster({ clients: new Set(connections.map(({ client }) => client)) });
  broadcast(EVENT, PAYLOAD, { dropIfSlow: true });
}

describe("ui.prefs.updated broadcast scope", () => {
  test("asks the scope ui.prefs.get asks", () => {
    expect(resolveRequiredOperatorScopeForMethod("ui.prefs.get")).toBe(READ_SCOPE);
    expect(EVENT_SCOPE_GUARDS[EVENT]).toEqual([READ_SCOPE]);
  });

  test.each([
    [
      "a web window with every scope",
      () => connection("operator", ["operator.admin", "operator.read", "operator.write"]),
    ],
    ["an admin connection", () => connection("operator", ["operator.admin"])],
    ["a write connection", () => connection("operator", ["operator.write"])],
    ["a read connection", () => connection("operator", ["operator.read"])],
    ["a connection that names no role, which is an operator's", () => connection(undefined, ["operator.read"])],
    ["this installation's own app", appConnection],
  ])("reaches %s, with the changed value", (_name, make) => {
    const target = make();
    send([target]);
    expect(target.socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(target.socket.send.mock.calls[0]?.[0]))).toMatchObject({
      type: "event",
      event: EVENT,
      payload: PAYLOAD,
    });
  });

  test("goes to operators with a read-bearing scope only", () => {
    const others = [
      connection("operator", []),
      connection("operator", ["operator.pairing", "operator.approvals"]),
      connection("node", []),
      connection("node", ["operator.read", "operator.admin"]),
    ];
    const reader = connection("operator", ["operator.read"]);
    send([...others, reader]);
    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    for (const { client, socket } of others) {
      expect(socket.send, client.connId).not.toHaveBeenCalled();
    }
  });
});
