import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  removeRemoteNodeInfo: vi.fn(),
  clearInstanceOverviewNodeWatcher: vi.fn(),
  announceSidekickConnectionChange: vi.fn(),
  failCdpRelayEndpointForNode: vi.fn(async () => {}),
  notifyNodeProcessStreamNodeDisconnected: vi.fn(),
}));

vi.mock("../browser/cdp-relay/registry.js", () => ({
  failCdpRelayEndpointForNode: mocks.failCdpRelayEndpointForNode,
}));
vi.mock("../infra/node-process-streams.js", () => ({
  notifyNodeProcessStreamNodeDisconnected: mocks.notifyNodeProcessStreamNodeDisconnected,
}));
vi.mock("../infra/skills-remote.js", () => ({ removeRemoteNodeInfo: mocks.removeRemoteNodeInfo }));
vi.mock("./server/instance-overview-events.js", () => ({
  clearInstanceOverviewNodeWatcher: mocks.clearInstanceOverviewNodeWatcher,
}));
vi.mock("./sidekick-mode-entry.js", () => ({
  announceSidekickConnectionChange: mocks.announceSidekickConnectionChange,
}));

import { teardownNodeConnection } from "./node-connection-teardown.js";
import { lastNodeDisconnectMs, resetNodeDisconnectsForTests } from "./node-last-disconnect.js";

describe("teardownNodeConnection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNodeDisconnectsForTests();
  });

  it("drops every piece of state a live node connection holds", () => {
    // Two callers end a node connection now -- the socket close handler and
    // node.unpair.self -- and the bug this guards against is one of them
    // dropping three of the four and leaving an overview watcher pushing at a
    // nodeId that no longer exists.
    const nodeRegistry = { sessionForConnection: vi.fn(), unregister: vi.fn().mockReturnValue("node-1") };
    const nodeUnsubscribeAll = vi.fn();

    const nodeId = teardownNodeConnection({
      connId: "conn-1",
      nodeRegistry: nodeRegistry as never,
      nodeUnsubscribeAll,
    });

    expect(nodeId).toBe("node-1");
    expect(nodeRegistry.unregister).toHaveBeenCalledWith("conn-1");
    expect(mocks.removeRemoteNodeInfo).toHaveBeenCalledWith("node-1");
    expect(nodeUnsubscribeAll).toHaveBeenCalledWith("node-1");
    expect(mocks.clearInstanceOverviewNodeWatcher).toHaveBeenCalledWith("node-1");
    // A CDP relay endpoint is a loopback socket onto a browser that has gone:
    // failed rather than detached, because there is nothing left to detach.
    expect(mocks.failCdpRelayEndpointForNode).toHaveBeenCalledWith("node-1", "the browser disconnected");
    expect(mocks.notifyNodeProcessStreamNodeDisconnected).toHaveBeenCalledWith("node-1");
  });

  it("does nothing for a connection that had no node registered", () => {
    // The close handler runs after node.unpair.self has already torn down, so
    // the second call has to be a clean no-op rather than a teardown of "".
    const nodeRegistry = { sessionForConnection: vi.fn(), unregister: vi.fn().mockReturnValue(null) };
    const nodeUnsubscribeAll = vi.fn();

    expect(
      teardownNodeConnection({ connId: "conn-1", nodeRegistry: nodeRegistry as never, nodeUnsubscribeAll }),
    ).toBeNull();
    expect(mocks.removeRemoteNodeInfo).not.toHaveBeenCalled();
    expect(nodeUnsubscribeAll).not.toHaveBeenCalled();
    expect(mocks.clearInstanceOverviewNodeWatcher).not.toHaveBeenCalled();
    expect(mocks.failCdpRelayEndpointForNode).not.toHaveBeenCalled();
    expect(mocks.notifyNodeProcessStreamNodeDisconnected).not.toHaveBeenCalled();
  });
});

describe("the disconnect a conversation is told about", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNodeDisconnectsForTests();
  });

  /** A live session as the registry holds it; only the fields teardown reads. */
  function session(caps: string[]) {
    return { nodeId: "node-1", connId: "conn-1", displayName: "WORKSTATION1", caps };
  }

  it("announces the real disconnect once, with the mode the computer was in", () => {
    const nodeRegistry = {
      sessionForConnection: vi.fn().mockReturnValue(session(["sidekick.mode:full-access"])),
      unregister: vi.fn().mockReturnValue("node-1"),
    };

    teardownNodeConnection({ connId: "conn-1", nodeRegistry: nodeRegistry as never, nodeUnsubscribeAll: vi.fn() });

    expect(mocks.announceSidekickConnectionChange).toHaveBeenCalledTimes(1);
    expect(mocks.announceSidekickConnectionChange).toHaveBeenCalledWith({
      nodeId: "node-1",
      connected: false,
      computer: "WORKSTATION1",
      mode: "full-access",
    });
    // The moment is recorded here because nothing else records one: every
    // pairing stamp is written when a computer ARRIVES.
    expect(lastNodeDisconnectMs("node-1")).toBeGreaterThan(0);
  });

  it("announces nothing when a superseded connection closes late", () => {
    // The registry answers null for a connection that no longer owns its node
    // id, and undefined for its session. Telling a chat the computer had gone
    // while it was sitting there connected is the same reconnect-race defect as
    // the standing line disappearing.
    const nodeRegistry = {
      sessionForConnection: vi.fn().mockReturnValue(undefined),
      unregister: vi.fn().mockReturnValue(null),
    };

    expect(
      teardownNodeConnection({ connId: "conn-old", nodeRegistry: nodeRegistry as never, nodeUnsubscribeAll: vi.fn() }),
    ).toBeNull();
    expect(mocks.announceSidekickConnectionChange).not.toHaveBeenCalled();
    expect(lastNodeDisconnectMs("node-1")).toBeUndefined();
  });

  it("carries no mode for a headless node host, which the entry writer then drops", () => {
    const nodeRegistry = {
      sessionForConnection: vi.fn().mockReturnValue(session(["system.run"])),
      unregister: vi.fn().mockReturnValue("node-1"),
    };

    teardownNodeConnection({ connId: "conn-1", nodeRegistry: nodeRegistry as never, nodeUnsubscribeAll: vi.fn() });

    expect(mocks.announceSidekickConnectionChange).toHaveBeenCalledWith({
      nodeId: "node-1",
      connected: false,
      computer: "WORKSTATION1",
    });
  });
});
