import { afterEach, describe, expect, it } from "vitest";
import {
  recordNodeProcessStreamObservedLimit,
  resetNodeProcessStreamsForTests,
  resolveNodeProcessStreamLimit,
} from "../infra/node-process-streams.js";
import { harnessComputerDeps } from "./harness-computer-deps.js";
import { teardownNodeConnection } from "./node-connection-teardown.js";
import { NodeRegistry } from "./node-registry.js";
import type { GatewayWsClient } from "./server/ws-types.js";

afterEach(() => {
  resetNodeProcessStreamsForTests();
});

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
      client: { id: "node-host", displayName: "WORKSTATION1", platform: "windows" },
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
    registry.register(nodeClient({ connId: "conn-old", deviceId: "workstation1" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "workstation1" }), {});

    expect(registry.unregister("conn-old")).toBeNull();

    expect(registry.listConnected().map((n) => n.nodeId)).toEqual(["workstation1"]);
    expect(registry.get("workstation1")?.connId).toBe("conn-new");
  });

  it("still drops the node when its own connection closes", () => {
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-old", deviceId: "workstation1" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "workstation1" }), {});
    registry.unregister("conn-old");

    expect(registry.unregister("conn-new")).toBe("workstation1");
    expect(registry.listConnected()).toEqual([]);
    expect(registry.get("workstation1")).toBeUndefined();
  });

  it("forgets the superseded connection id, so its close is a no-op twice over", () => {
    // The old conn mapping is dropped at register time as well as at
    // unregister: a socket that never closes must not leave a row in
    // `nodesByConn` pointing at a node id it no longer owns.
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-old", deviceId: "workstation1" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "workstation1" }), {});
    registry.register(nodeClient({ connId: "conn-newer", deviceId: "workstation1" }), {});

    expect(registry.unregister("conn-old")).toBeNull();
    expect(registry.unregister("conn-new")).toBeNull();
    expect(registry.get("workstation1")?.connId).toBe("conn-newer");
  });

  it("does not touch another computer's session", () => {
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-a", deviceId: "workstation1" }), {});
    registry.register(nodeClient({ connId: "conn-b", deviceId: "franks-mac" }), {});

    expect(registry.unregister("conn-a")).toBe("workstation1");
    expect(registry.listConnected().map((n) => n.nodeId)).toEqual(["franks-mac"]);
  });

  it("reports the reconnected computer as connected in a node.list row", () => {
    // The symptom the probe saw, one layer up: `node.list` builds its rows from
    // the pairing store unioned with `listConnected()`, so a node missing from
    // the registry comes back paired, `connected: false`, caps cleared -- and
    // `oc_nodes devices` then calls the live Full-access machine an offline
    // node-host with a last-seen stamp from its pairing record.
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-old", deviceId: "workstation1" }), {});
    registry.register(nodeClient({ connId: "conn-new", deviceId: "workstation1" }), {});
    registry.unregister("conn-old");

    const live = new Map(registry.listConnected().map((n) => [n.nodeId, n]));
    const row = {
      nodeId: "workstation1",
      caps: live.get("workstation1")?.caps ?? [],
      connected: Boolean(live.get("workstation1")),
    };

    expect(row.connected).toBe(true);
    expect(row.caps).toContain("sidekick.mode:full");
  });

  it("clears a stale refusal-observed stream limit when a newer connection supersedes an old socket", () => {
    const registry = new NodeRegistry();
    const computerDeps = harnessComputerDeps(registry);

    registry.register(
      nodeClient({ connId: "conn-old", deviceId: "workstation1", caps: ["sidekick.process:stream"] }),
      {},
    );
    recordNodeProcessStreamObservedLimit("workstation1", 8);
    expect(resolveNodeProcessStreamLimit("workstation1", computerDeps.facts("workstation1").streamLimit)).toBe(8);

    // Sidekick restarts on a new socket advertising a raised limit before the old socket closes.
    registry.register(
      nodeClient({
        connId: "conn-new",
        deviceId: "workstation1",
        caps: ["sidekick.process:stream", "sidekick.process:stream-limit:48"],
      }),
      {},
    );
    expect(
      teardownNodeConnection({
        connId: "conn-old",
        nodeRegistry: registry,
        nodeUnsubscribeAll: () => {},
      }),
    ).toBeNull();

    expect(computerDeps.facts("workstation1").streamLimit).toBe(48);
    expect(resolveNodeProcessStreamLimit("workstation1", computerDeps.facts("workstation1").streamLimit)).toBe(48);
  });
});

describe("NodeRegistry device labels", () => {
  it("takes the operator's name for the computer at register time", () => {
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-1", deviceId: "workstation1" }), { label: "Studio PC" });

    expect(registry.get("workstation1")?.label).toBe("Studio PC");
    // The machine's own name is untouched: the two answer different questions.
    expect(registry.get("workstation1")?.displayName).toBe("WORKSTATION1");
  });

  it("renames a computer that is connected right now", () => {
    // A rename must reach the standing prompt line and the live listings at
    // once, not at the computer's next reconnect.
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-1", deviceId: "workstation1" }), {});

    expect(registry.setNodeLabel("workstation1", "Studio PC")).toBe(true);
    expect(registry.get("workstation1")?.label).toBe("Studio PC");

    expect(registry.setNodeLabel("workstation1", undefined)).toBe(true);
    expect(registry.get("workstation1")?.label).toBeUndefined();
  });

  it("says so when the computer is not connected", () => {
    // The pairing record is the durable home of the label; the next connect
    // reads it from there.
    const registry = new NodeRegistry();
    expect(registry.setNodeLabel("never-connected", "Studio PC")).toBe(false);
  });
});

describe("NodeRegistry waitForNode", () => {
  it("resolves immediately when the node is already connected", async () => {
    const registry = new NodeRegistry();
    registry.register(nodeClient({ connId: "conn-1", deviceId: "workstation1" }), {});

    await expect(registry.waitForNode("workstation1", { timeoutMs: 5_000 })).resolves.toBe(true);
  });

  it("wakes all waiters for that node as soon as it registers, ignoring other nodes", async () => {
    const registry = new NodeRegistry();
    const w1 = registry.waitForNode("workstation1", { timeoutMs: 5_000 });
    const w2 = registry.waitForNode("workstation1", { timeoutMs: 5_000 });
    const other = registry.waitForNode("franks-mac", { timeoutMs: 40 });

    registry.register(nodeClient({ connId: "conn-1", deviceId: "workstation1" }), {});

    await expect(Promise.all([w1, w2])).resolves.toEqual([true, true]);
    await expect(other).resolves.toBe(false);
  });

  it("resolves false on timeout and on abort without leaking waiters", async () => {
    const registry = new NodeRegistry();
    await expect(registry.waitForNode("offline-node", { timeoutMs: 15 })).resolves.toBe(false);

    const controller = new AbortController();
    const pending = registry.waitForNode("offline-node", { timeoutMs: 5_000, signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toBe(false);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(
      registry.waitForNode("offline-node", { timeoutMs: 5_000, signal: alreadyAborted.signal }),
    ).resolves.toBe(false);
    await expect(registry.waitForNode("offline-node", { timeoutMs: 0 })).resolves.toBe(false);
  });

  it("wires waitForConnected through harnessComputerDeps to NodeRegistry.waitForNode", async () => {
    const registry = new NodeRegistry();
    const deps = harnessComputerDeps(registry);
    expect(deps.facts("workstation1").connected).toBe(false);
    expect(deps.waitForConnected).toBeTypeOf("function");

    const waiting = deps.waitForConnected?.("workstation1", { timeoutMs: 5_000 });
    registry.register(nodeClient({ connId: "conn-1", deviceId: "workstation1" }), { label: "WSL PC" });

    await expect(waiting).resolves.toBe(true);
    expect(deps.facts("workstation1")).toMatchObject({ connected: true, displayName: "WSL PC" });
  });
});
