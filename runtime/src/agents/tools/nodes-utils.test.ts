import { beforeEach, describe, expect, it, vi } from "vitest";

const gatewayMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
}));
vi.mock("./gateway.js", () => ({
  callGatewayTool: (...args: unknown[]) => gatewayMocks.callGatewayTool(...args),
}));

import type { NodeListNode } from "./nodes-utils.js";
import { listNodes, resolveNodeIdFromList } from "./nodes-utils.js";

function node({ nodeId, ...overrides }: Partial<NodeListNode> & { nodeId: string }): NodeListNode {
  return {
    nodeId,
    caps: ["canvas"],
    connected: true,
    ...overrides,
  };
}

beforeEach(() => {
  gatewayMocks.callGatewayTool.mockReset();
});

describe("resolveNodeIdFromList defaults", () => {
  it("falls back to most recently connected node when multiple non-Mac candidates exist", () => {
    const nodes: NodeListNode[] = [
      node({ nodeId: "ios-1", platform: "ios", connectedAtMs: 1 }),
      node({ nodeId: "android-1", platform: "android", connectedAtMs: 2 }),
    ];

    expect(resolveNodeIdFromList(nodes, undefined, true)).toBe("android-1");
  });

  it("preserves local Mac preference when exactly one local Mac candidate exists", () => {
    const nodes: NodeListNode[] = [
      node({ nodeId: "ios-1", platform: "ios" }),
      node({ nodeId: "mac-1", platform: "macos" }),
    ];

    expect(resolveNodeIdFromList(nodes, undefined, true)).toBe("mac-1");
  });

  it("uses stable nodeId ordering when connectedAtMs is unavailable", () => {
    const nodes: NodeListNode[] = [
      node({ nodeId: "z-node", platform: "ios", connectedAtMs: undefined }),
      node({ nodeId: "a-node", platform: "android", connectedAtMs: undefined }),
    ];

    expect(resolveNodeIdFromList(nodes, undefined, true)).toBe("a-node");
  });
});

describe("listNodes", () => {
  it("falls back to node.pair.list only when node.list is unavailable", async () => {
    gatewayMocks.callGatewayTool.mockRejectedValueOnce(new Error("unknown method: node.list")).mockResolvedValueOnce({
      pending: [],
      paired: [{ nodeId: "pair-1", displayName: "Pair 1", platform: "ios", remoteIp: "1.2.3.4" }],
    });

    await expect(listNodes({})).resolves.toEqual([
      {
        nodeId: "pair-1",
        displayName: "Pair 1",
        platform: "ios",
        remoteIp: "1.2.3.4",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).toHaveBeenNthCalledWith(1, "node.list", {}, {});
    expect(gatewayMocks.callGatewayTool).toHaveBeenNthCalledWith(2, "node.pair.list", {}, {});
  });

  it("rethrows unexpected node.list failures without fallback", async () => {
    gatewayMocks.callGatewayTool.mockRejectedValueOnce(new Error("gateway closed (1008): unauthorized"));

    await expect(listNodes({})).rejects.toThrow("gateway closed (1008): unauthorized");
    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledTimes(1);
    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith("node.list", {}, {});
  });
});

// A browser serves screens, input, shells and files not at all, so picked by
// default it answers every nodes call SIDEKICK_UNKNOWN_COMMAND, and on an
// instance whose only connected node is somebody's extension that is every
// call. The browser tool and the gateway's browser route already skip it.
describe("a person's own browser is never the default node", () => {
  // A real browser node advertises its surface and its access, and nothing
  // else; a computer advertises the canvas this picker asks for. So the
  // capability filter already skipped it, and the guard added beside it is
  // there for the day a caller asks for no capability at all.
  const browser = {
    nodeId: "ext-1",
    connected: true,
    caps: ["sidekick.surface:browser", "sidekick.mode:observe"],
    displayName: "Brave on Windows",
  };
  const computer = { nodeId: "pc-1", connected: true, caps: ["canvas"], displayName: "host.example.com" };

  it("is skipped when the caller named none", () => {
    expect(resolveNodeIdFromList([browser, computer] as never, undefined, true)).toBe("pc-1");
    expect(resolveNodeIdFromList([computer, browser] as never, undefined, true)).toBe("pc-1");
  });

  it("is still reached when it is named, because naming it is a decision", () => {
    expect(resolveNodeIdFromList([browser, computer] as never, "ext-1", true)).toBe("ext-1");
    expect(resolveNodeIdFromList([browser, computer] as never, "Brave on Windows", true)).toBe("ext-1");
  });
});
