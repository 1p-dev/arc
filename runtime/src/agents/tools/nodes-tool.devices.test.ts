import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
}));

vi.mock("./gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: () => ({}),
}));

import { buildRiderDeviceList, runNodesDeviceAction } from "./nodes-tool.devices.js";

const GATEWAY_OPTS = {};

function pairedRow(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: "rider-1",
    displayName: "Frank's PC",
    platform: "win32",
    clientId: "node-host",
    role: "node",
    approvedAtMs: 1_757_000_000_000,
    tokens: [{ role: "node", lastUsedAtMs: 1_757_100_000_000 }],
    reserved: false,
    ...overrides,
  };
}

function liveNode(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "rider-1",
    displayName: "Frank's PC",
    platform: "win32",
    caps: ["vault.substitute", "rider.mode:control"],
    connected: true,
    connectedAtMs: 1_757_200_000_000,
    ...overrides,
  };
}

/**
 * A row as `node.list` returns it for a PAIRED computer that is not connected:
 * present in the list, flagged false, with the caps the gateway clears when
 * there is no live session behind them.
 */
function offlineNode(overrides: Record<string, unknown> = {}) {
  return liveNode({ connected: false, caps: [], connectedAtMs: undefined, paired: true, ...overrides });
}

/** The tool returns JSON text; read the structured payload back off the result. */
function payloadOf(result: { details?: unknown }): Record<string, unknown> {
  return (result as { details: Record<string, unknown> }).details;
}

describe("nodes devices", () => {
  it("lists a connected companion with its current mode", () => {
    // The mode is the LABEL the connection page shows, not the wire spelling:
    // `rider.mode:control` reads as "Change things" since the four-choice
    // picker of 2026-09-07 (rider-mode.ts MODE_LABELS). Written out rather
    // than read back from `riderModeLabel`, because a pin that imports the
    // table it is pinning cannot notice the table moving.
    const { devices } = buildRiderDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [liveNode()],
    });

    expect(devices).toEqual([
      {
        device: "rider-1",
        name: "Frank's PC",
        platform: "win32",
        kind: "easy-rider",
        connected: true,
        mode: "Change things",
        connectedSince: new Date(1_757_200_000_000).toISOString(),
        lastSeen: undefined,
      },
    ]);
  });

  it("gives a disconnected pairing a last-seen stamp and no mode", () => {
    const { devices } = buildRiderDeviceList({ paired: { paired: [pairedRow()] }, nodes: [] });

    expect(devices[0]).toMatchObject({
      device: "rider-1",
      connected: false,
      kind: "node-host",
      mode: undefined,
      lastSeen: new Date(1_757_100_000_000).toISOString(),
    });
  });

  it("calls a paired computer offline when node.list flags it offline", () => {
    // `node.list` returns a row for every PAIRING, not only for a live session,
    // so an offline computer is present with `connected: false`. Reading the
    // row's existence instead of its flag listed every paired computer as
    // connected, with no last-seen stamp on any of them (mai probe 2026-09-06).
    const { devices } = buildRiderDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [offlineNode()],
    });

    expect(devices).toEqual([
      {
        device: "rider-1",
        name: "Frank's PC",
        platform: "win32",
        kind: "node-host",
        connected: false,
        mode: undefined,
        connectedSince: undefined,
        lastSeen: new Date(1_757_100_000_000).toISOString(),
      },
    ]);
  });

  it("dates an offline computer from the session that has just ended", () => {
    // A row that still carries `connectedAtMs` was connected more recently than
    // the token was last used, so that stamp is the honest last-seen.
    const { devices } = buildRiderDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [offlineNode({ connectedAtMs: 1_757_200_000_000 })],
    });

    expect(devices[0]).toMatchObject({
      connected: false,
      connectedSince: undefined,
      lastSeen: new Date(1_757_200_000_000).toISOString(),
    });
  });

  it("does not read a stale mode capability as a live session", () => {
    // Caps left on a disconnected row must not promote it to a connected
    // companion: the flag decides, and the mode is a live property.
    const { devices } = buildRiderDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [offlineNode({ caps: ["rider.mode:control"] })],
    });

    expect(devices[0]).toMatchObject({ connected: false, kind: "node-host", mode: undefined });
  });

  it("includes a headless node host and labels it rather than hiding it", () => {
    // A headless host and a disconnected companion declare the same client id,
    // so the listing labels what it cannot tell apart. Filtering here would hide
    // the stale rows this action exists to find.
    const { devices, note } = buildRiderDeviceList({
      paired: { paired: [pairedRow({ deviceId: "headless-1", displayName: "build box" })] },
      nodes: [{ nodeId: "headless-1", displayName: "build box", caps: [], connected: true }],
    });

    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ device: "headless-1", kind: "node-host", connected: true, mode: undefined });
    expect(note).toContain("headless node host");
  });

  it("leaves out browsers, phones and the reserved gateway identity", () => {
    const { devices } = buildRiderDeviceList({
      paired: {
        paired: [
          pairedRow(),
          pairedRow({ deviceId: "browser-1", clientId: "webchat-ui", role: "operator" }),
          pairedRow({ deviceId: "phone-1", clientId: "openclaw-ios" }),
          pairedRow({ deviceId: "gateway-1", reserved: true }),
        ],
      },
      nodes: [liveNode()],
    });

    expect(devices.map((device) => device.device)).toEqual(["rider-1"]);
  });

  it("sorts connected computers first", () => {
    const { devices } = buildRiderDeviceList({
      paired: {
        paired: [pairedRow({ deviceId: "a-offline", displayName: "A offline" }), pairedRow()],
      },
      nodes: [liveNode(), offlineNode({ nodeId: "a-offline", displayName: "A offline" })],
    });

    expect(devices.map((device) => device.device)).toEqual(["rider-1", "a-offline"]);
    expect(devices.map((device) => device.connected)).toEqual([true, false]);
  });
});

describe("nodes forget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function respondTo(handlers: Record<string, unknown>) {
    mocks.callGatewayTool.mockImplementation(async (method: string) => {
      if (!(method in handlers)) {
        throw new Error(`unexpected gateway call: ${method}`);
      }
      return handlers[method];
    });
  }

  it("removes a disconnected pairing straight away, without revoking it", async () => {
    respondTo({
      "node.list": { nodes: [{ nodeId: "rider-1", displayName: "Old laptop", connected: false, paired: true }] },
      "device.pair.remove": { deviceId: "rider-1", revoked: false },
    });

    const result = await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { device: "Old laptop" },
    });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.remove", GATEWAY_OPTS, {
      deviceId: "rider-1",
      revoke: false,
    });
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.anything(),
    );
    expect(payloadOf(result)).toMatchObject({
      forgot: "rider-1",
      wasConnected: false,
      confirmed: false,
      revoked: false,
    });
  });

  it("asks the user before unpairing a connected computer", async () => {
    respondTo({
      "node.list": { nodes: [liveNode()] },
      "exec.approval.request": { decision: "allow-once" },
      "device.pair.remove": { deviceId: "rider-1", revoked: false },
    });

    const result = await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { device: "rider-1" },
      agentId: "agent-1",
      sessionKey: "session-1",
    });

    const approval = mocks.callGatewayTool.mock.calls.find((call) => call[0] === "exec.approval.request");
    const approvalParams = approval?.[2] as { command?: unknown } | undefined;
    expect(approvalParams).toMatchObject({ agentId: "agent-1", sessionKey: "session-1" });
    expect(String(approvalParams?.command)).toContain("Frank's PC");
    expect(payloadOf(result)).toMatchObject({ wasConnected: true, confirmed: true });
  });

  it("leaves a connected computer paired when the user says no", async () => {
    respondTo({
      "node.list": { nodes: [liveNode()] },
      "exec.approval.request": { decision: "deny" },
    });

    await expect(
      runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: { device: "rider-1" } }),
    ).rejects.toThrow(/kept Frank's PC paired/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith("device.pair.remove", expect.anything(), expect.anything());
  });

  it("treats a timed-out confirmation as a refusal", async () => {
    respondTo({
      "node.list": { nodes: [liveNode()] },
      "exec.approval.request": {},
    });

    await expect(
      runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: { device: "rider-1" } }),
    ).rejects.toThrow(/nobody confirmed/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith("device.pair.remove", expect.anything(), expect.anything());
  });

  it("needs no approval for a computer node.list knows but flags offline", async () => {
    // The listing and this action read one predicate, so a row the listing
    // calls offline is one `forget` removes without interrupting the user --
    // even with a mode capability still hanging off the row.
    respondTo({
      "node.list": { nodes: [offlineNode({ caps: ["rider.mode:control"] })] },
      "device.pair.remove": { deviceId: "rider-1", revoked: false },
    });

    const result = await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { device: "rider-1" },
    });

    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.anything(),
    );
    expect(payloadOf(result)).toMatchObject({ wasConnected: false, confirmed: false });
  });

  it("accepts the computer under the tool's usual `node` parameter too", async () => {
    respondTo({
      "node.list": { nodes: [{ nodeId: "rider-1", displayName: "Old laptop", connected: false, paired: true }] },
      "device.pair.remove": { deviceId: "rider-1", revoked: false },
    });

    await runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: { node: "Old laptop" } });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.remove", GATEWAY_OPTS, {
      deviceId: "rider-1",
      revoke: false,
    });
  });

  it("refuses to guess which computer to forget", async () => {
    respondTo({ "node.list": { nodes: [] } });

    await expect(runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: {} })).rejects.toThrow(
      /device \(the computer to forget\) required/,
    );
  });
});

describe("the devices action end to end", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads both the pairing store and the live registry", async () => {
    mocks.callGatewayTool.mockImplementation(async (method: string) => {
      if (method === "device.pair.list") {
        return { paired: [pairedRow()] };
      }
      if (method === "node.list") {
        return { nodes: [liveNode()] };
      }
      throw new Error(`unexpected gateway call: ${method}`);
    });

    const result = await runNodesDeviceAction("devices", { gatewayOpts: GATEWAY_OPTS, params: {} });

    expect(payloadOf(result).devices).toEqual([expect.objectContaining({ device: "rider-1", mode: "Change things" })]);
  });
});
