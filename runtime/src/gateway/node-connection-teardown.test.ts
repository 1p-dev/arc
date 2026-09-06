import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  removeRemoteNodeInfo: vi.fn(),
  clearInstanceOverviewNodeWatcher: vi.fn(),
}));

vi.mock("../infra/skills-remote.js", () => ({ removeRemoteNodeInfo: mocks.removeRemoteNodeInfo }));
vi.mock("./server/instance-overview-events.js", () => ({
  clearInstanceOverviewNodeWatcher: mocks.clearInstanceOverviewNodeWatcher,
}));

import { teardownNodeConnection } from "./node-connection-teardown.js";

describe("teardownNodeConnection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("drops every piece of state a live node connection holds", () => {
    // Two callers end a node connection now -- the socket close handler and
    // node.unpair.self -- and the bug this guards against is one of them
    // dropping three of the four and leaving an overview watcher pushing at a
    // nodeId that no longer exists.
    const nodeRegistry = { unregister: vi.fn().mockReturnValue("node-1") };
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
  });

  it("does nothing for a connection that had no node registered", () => {
    // The close handler runs after node.unpair.self has already torn down, so
    // the second call has to be a clean no-op rather than a teardown of "".
    const nodeRegistry = { unregister: vi.fn().mockReturnValue(null) };
    const nodeUnsubscribeAll = vi.fn();

    expect(
      teardownNodeConnection({ connId: "conn-1", nodeRegistry: nodeRegistry as never, nodeUnsubscribeAll }),
    ).toBeNull();
    expect(mocks.removeRemoteNodeInfo).not.toHaveBeenCalled();
    expect(nodeUnsubscribeAll).not.toHaveBeenCalled();
    expect(mocks.clearInstanceOverviewNodeWatcher).not.toHaveBeenCalled();
  });
});
