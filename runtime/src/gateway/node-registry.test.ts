import { describe, expect, it } from "vitest";
import { NodeRegistry } from "./node-registry.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * A node connection, reduced to what the registry reads: the connection id, the
 * device id it declares, and the caps it advertises. The socket is never
 * written to in these tests.
 */
function nodeClient(params: { connId: string; deviceId: string; caps?: string[] }): GatewayWsClient {
  return {
    socket: { send: () => {} } as never,
    connId: params.connId,
    connect: {
      role: "node",
      device: { id: params.deviceId },
      client: { id: "node-host", displayName: "host.example.com", platform: "windows" },
      caps: params.caps ?? ["sidekick.mode:full"],
    } as never,
  };
}

describe("NodeRegistry reconnect window", () => {
  it("keeps the live session when the superseded connection closes late", () => {
    // The companion reconnects on a new socket while the old one is still
    // half-open. The close of the old socket arrives AFTER the new hello, and
    // used to delete the entry the reconnect had just written: the computer was
    // connected, invoking fine, and absent from `listConnected()`.
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-old", deviceId: "host.example.com" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "host.example.com" }), {});

    expect(registry.unregister("conn-old")).toBeNull();

    expect(registry.listConnected().map((n) => n.nodeId)).toEqual(["host.example.com"]);
    expect(registry.get("host.example.com")?.connId).toBe("conn-new");
  });

  it("still drops the node when its own connection closes", () => {
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-old", deviceId: "host.example.com" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "host.example.com" }), {});
    registry.unregister("conn-old");

    expect(registry.unregister("conn-new")).toBe("host.example.com");
    expect(registry.listConnected()).toEqual([]);
    expect(registry.get("host.example.com")).toBeUndefined();
  });

  it("forgets the superseded connection id, so its close is a no-op twice over", () => {
    // The old conn mapping is dropped at register time as well as at
    // unregister: a socket that never closes must not leave a row in
    // `nodesByConn` pointing at a node id it no longer owns.
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-old", deviceId: "host.example.com" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "host.example.com" }), {});
    registry.register(nodeClient({ connId: "conn-newer", deviceId: "host.example.com" }), {});

    expect(registry.unregister("conn-old")).toBeNull();
    expect(registry.unregister("conn-new")).toBeNull();
    expect(registry.get("host.example.com")?.connId).toBe("conn-newer");
  });

  it("does not touch another computer's session", () => {
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-a", deviceId: "host.example.com" }), {});
    registry.register(nodeClient({ connId: "conn-b", deviceId: "franks-mac" }), {});

    expect(registry.unregister("conn-a")).toBe("host.example.com");
    expect(registry.listConnected().map((n) => n.nodeId)).toEqual(["franks-mac"]);
  });

  it("reports the reconnected computer as connected in a node.list row", () => {
    // The symptom the probe saw, one layer up: `node.list` builds its rows from
    // the pairing store unioned with `listConnected()`, so a node missing from
    // the registry comes back paired, `connected: false`, caps cleared -- and
    // `oc_nodes devices` then calls the live Full-access machine an offline
    // node-host with a last-seen stamp from its pairing record.
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-old", deviceId: "host.example.com" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "host.example.com" }), {});
    registry.unregister("conn-old");

    const live = new Map(registry.listConnected().map((n) => [n.nodeId, n]));
    const row = {
      nodeId: "host.example.com",
      caps: live.get("host.example.com")?.caps ?? [],
      connected: Boolean(live.get("host.example.com")),
    };

    expect(row.connected).toBe(true);
    expect(row.caps).toContain("sidekick.mode:full");
  });
});

describe("NodeRegistry device labels", () => {
  it("takes the operator's name for the computer at register time", () => {
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-1", deviceId: "host.example.com" }), { label: "Studio PC" });

    expect(registry.get("host.example.com")?.label).toBe("Studio PC");
    // The machine's own name is untouched: the two answer different questions.
    expect(registry.get("host.example.com")?.displayName).toBe("host.example.com");
  });

  it("renames a computer that is connected right now", () => {
    // A rename must reach the standing prompt line and the live listings at
    // once, not at the computer's next reconnect.
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-1", deviceId: "host.example.com" }), {});

    expect(registry.setNodeLabel("host.example.com", "Studio PC")).toBe(true);
    expect(registry.get("host.example.com")?.label).toBe("Studio PC");

    expect(registry.setNodeLabel("host.example.com", undefined)).toBe(true);
    expect(registry.get("host.example.com")?.label).toBeUndefined();
  });

  it("says so when the computer is not connected", () => {
    // The pairing record is the durable home of the label; the next connect
    // reads it from there.
    const registry = new NodeRegistry();
    expect(registry.setNodeLabel("never-connected", "Studio PC")).toBe(false);
  });
});
