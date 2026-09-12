/**
 * `node.list` and `node.describe` name a computer the way everything else does.
 *
 * The operator's label lives on the pairing record, so an OFFLINE row carries it
 * too; a connected session holds a copy taken at connect. Both surfaces return
 * the pair -- `displayName` is still the machine's own answer -- and the sort
 * follows the name a person actually sees (operator ruling 2026-09-12).
 */
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listDevicePairing: vi.fn(),
  lastNodeDisconnectMs: vi.fn(() => undefined),
}));

vi.mock("../../infra/device-pairing.js", () => ({
  listDevicePairing: mocks.listDevicePairing,
}));

vi.mock("../node-last-disconnect.js", () => ({
  lastNodeDisconnectMs: mocks.lastNodeDisconnectMs,
  recordNodeDisconnect: vi.fn(),
}));

import { nodeHandlers } from "./nodes.js";

function pairedNode(overrides: Record<string, unknown>) {
  return {
    publicKey: "public-key",
    role: "node",
    roles: ["node"],
    createdAtMs: 1,
    approvedAtMs: 1,
    ...overrides,
  };
}

async function callNodeHandler(
  method: "node.list" | "node.describe",
  params: Record<string, unknown>,
  connected: unknown[],
) {
  const respond = vi.fn();
  await nodeHandlers[method]({
    req: { type: "req", id: "req-1", method },
    params,
    respond: respond as never,
    context: { nodeRegistry: { listConnected: () => connected } } as never,
    client: null,
    isWebchatConnect: () => false,
  });
  return respond;
}

function listedNodes(respond: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
  const payload = respond.mock.calls[0]?.[1] as { nodes?: Array<Record<string, unknown>> } | undefined;
  return payload?.nodes ?? [];
}

describe("node.list device labels", () => {
  it("returns the label beside the machine's own name, offline as well as live", async () => {
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [
        pairedNode({ deviceId: "offline-node", displayName: "host.example.com", label: "Spare PC" }),
        pairedNode({ deviceId: "live-node", displayName: "WORKSTATION2" }),
      ],
    });

    const respond = await callNodeHandler("node.list", {}, [
      {
        nodeId: "live-node",
        displayName: "WORKSTATION2",
        label: "Studio PC",
        caps: [],
        commands: [],
        connectedAtMs: 5,
      },
    ]);

    const nodes = listedNodes(respond);
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    expect(byId.get("offline-node")).toMatchObject({ displayName: "host.example.com", label: "Spare PC" });
    // The live session's copy wins for a connected computer: a rename that
    // landed since the last store read is already on it.
    expect(byId.get("live-node")).toMatchObject({ displayName: "WORKSTATION2", label: "Studio PC" });
  });

  it("orders by the name shown, not by the machine's own", async () => {
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [
        pairedNode({ deviceId: "zed", displayName: "Zed machine", label: "Alpha" }),
        pairedNode({ deviceId: "alpha", displayName: "Alpha machine", label: "Zulu" }),
      ],
    });

    const respond = await callNodeHandler("node.list", {}, []);
    const nodes = listedNodes(respond);
    expect(nodes.map((node) => node.nodeId)).toEqual(["zed", "alpha"]);
  });
});

describe("node.describe device labels", () => {
  it("carries the label for an offline computer", async () => {
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [pairedNode({ deviceId: "offline-node", displayName: "host.example.com", label: "Spare PC" })],
    });

    const respond = await callNodeHandler("node.describe", { nodeId: "offline-node" }, []);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({
      nodeId: "offline-node",
      displayName: "host.example.com",
      label: "Spare PC",
      connected: false,
    });
  });
});
