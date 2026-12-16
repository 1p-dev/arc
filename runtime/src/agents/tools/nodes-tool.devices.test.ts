import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
}));

vi.mock("./gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: () => ({}),
}));

import { buildSidekickNodeFragment } from "../../infra/sidekick-node-prompt.js";
import { buildSidekickDeviceList, runNodesDeviceAction } from "./nodes-tool.devices.js";

const GATEWAY_OPTS = {};

function pairedRow(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: "sidekick-1",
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
    nodeId: "sidekick-1",
    displayName: "Frank's PC",
    platform: "win32",
    caps: ["vault.substitute", "sidekick.mode:control"],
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
    // `sidekick.mode:control` reads as "Change things" since the four-choice
    // picker of 2026-09-07 (sidekick-mode.ts MODE_LABELS). Written out rather
    // than read back from `sidekickModeLabel`, because a pin that imports the
    // table it is pinning cannot notice the table moving. This companion ticks
    // nothing, so the label is the whole of its access; the ticks and the
    // granted folders are pinned in "the access a listing reports" below.
    const { devices } = buildSidekickDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [liveNode()],
    });

    expect(devices).toEqual([
      {
        device: "sidekick-1",
        name: "Frank's PC",
        platform: "win32",
        kind: "sidekick",
        connected: true,
        mode: "Change things",
        connectedSince: new Date(1_757_200_000_000).toISOString(),
        lastSeen: undefined,
      },
    ]);
  });

  it("calls a computer what its owner called it", () => {
    // The agent and the person have to be talking about the same row: the label
    // wins over the machine's own name here exactly as it does on the Devices
    // page and in the standing prompt line (operator ruling 2026-09-12).
    const { devices } = buildSidekickDeviceList({
      paired: { paired: [pairedRow({ label: "Studio PC" })] },
      nodes: [liveNode({ label: "Studio PC" })],
    });

    expect(devices[0]).toMatchObject({ device: "sidekick-1", name: "Studio PC" });
  });

  it("reads the label off the pairing when the computer is offline", () => {
    const { devices } = buildSidekickDeviceList({
      paired: { paired: [pairedRow({ label: "Spare PC" })] },
      nodes: [offlineNode()],
    });

    expect(devices[0]).toMatchObject({ name: "Spare PC", connected: false });
  });

  it("gives a disconnected pairing a last-seen stamp and no mode", () => {
    const { devices } = buildSidekickDeviceList({ paired: { paired: [pairedRow()] }, nodes: [] });

    expect(devices[0]).toMatchObject({
      device: "sidekick-1",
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
    const { devices } = buildSidekickDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [offlineNode()],
    });

    expect(devices).toEqual([
      {
        device: "sidekick-1",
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

  it("says what machine each computer is, live or offline", () => {
    // Operator ruling 2026-09-11. The live session's claim wins, because the
    // machine may have been rebuilt since it paired; the stored phrase answers
    // for a computer that is not there to ask, which is the case the pairing
    // record exists for.
    const live = buildSidekickDeviceList({
      paired: { paired: [pairedRow({ hardware: "MacBook Air (Mac15,12), Apple M3, 8 GB" })] },
      nodes: [liveNode({ hardware: "MacBook Air (Mac15,12), Apple M3, 16 GB" })],
    });
    expect(live.devices[0]).toMatchObject({
      connected: true,
      hardware: "MacBook Air (Mac15,12), Apple M3, 16 GB",
    });

    const offline = buildSidekickDeviceList({
      paired: { paired: [pairedRow({ hardware: "Dell XPS 15 9530, Intel Core i7-13700H, 32 GB" })] },
      nodes: [offlineNode()],
    });
    expect(offline.devices[0]).toMatchObject({
      connected: false,
      hardware: "Dell XPS 15 9530, Intel Core i7-13700H, 32 GB",
    });

    // A computer that never said leaves the key out rather than guessing.
    const silent = buildSidekickDeviceList({ paired: { paired: [pairedRow()] }, nodes: [liveNode()] });
    expect(silent.devices[0]?.hardware).toBeUndefined();
  });

  it("carries the hashed machine, so two rows can be read as one computer", () => {
    // A reinstall mints a fresh keypair and so a fresh row; the hash is the only
    // thing the two share (mai, 2026-09-11). The live session wins over the
    // stored value for the same reason the phrase does -- the machine may have
    // been rebuilt since it paired -- and an offline row still answers.
    const machineId = "9".repeat(64);
    const live = buildSidekickDeviceList({
      paired: { paired: [pairedRow({ machineId: "8".repeat(64) })] },
      nodes: [liveNode({ machineId })],
    });
    expect(live.devices[0]).toMatchObject({ connected: true, machineId });

    const offline = buildSidekickDeviceList({
      paired: { paired: [pairedRow({ machineId })] },
      nodes: [offlineNode()],
    });
    expect(offline.devices[0]).toMatchObject({ connected: false, machineId });

    // A computer that never said leaves the key out rather than guessing.
    const silent = buildSidekickDeviceList({ paired: { paired: [pairedRow()] }, nodes: [liveNode()] });
    expect(silent.devices[0]?.machineId).toBeUndefined();
  });

  it("dates an offline computer from the session that has just ended", () => {
    // A row that still carries `connectedAtMs` was connected more recently than
    // the token was last used, so that stamp is the honest last-seen.
    const { devices } = buildSidekickDeviceList({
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
    const { devices } = buildSidekickDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [offlineNode({ caps: ["sidekick.mode:control"] })],
    });

    expect(devices[0]).toMatchObject({ connected: false, kind: "node-host", mode: undefined });
  });

  it("includes a headless node host and labels it rather than hiding it", () => {
    // A headless host and a disconnected companion declare the same client id,
    // so the listing labels what it cannot tell apart. Filtering here would hide
    // the stale rows this action exists to find.
    const { devices, note } = buildSidekickDeviceList({
      paired: { paired: [pairedRow({ deviceId: "headless-1", displayName: "build box" })] },
      nodes: [{ nodeId: "headless-1", displayName: "build box", caps: [], connected: true }],
    });

    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ device: "headless-1", kind: "node-host", connected: true, mode: undefined });
    expect(note).toContain("headless node host");
  });

  it("leaves out browsers, phones and the reserved gateway identity", () => {
    const { devices } = buildSidekickDeviceList({
      paired: {
        paired: [
          pairedRow(),
          pairedRow({ deviceId: "browser-1", clientId: "webchat-ui", role: "operator" }),
          pairedRow({ deviceId: "phone-1", clientId: "player-one-ios" }),
          pairedRow({ deviceId: "gateway-1", reserved: true }),
        ],
      },
      nodes: [liveNode()],
    });

    expect(devices.map((device) => device.device)).toEqual(["sidekick-1"]);
  });

  it("sorts connected computers first", () => {
    const { devices } = buildSidekickDeviceList({
      paired: {
        paired: [pairedRow({ deviceId: "a-offline", displayName: "A offline" }), pairedRow()],
      },
      nodes: [liveNode(), offlineNode({ nodeId: "a-offline", displayName: "A offline" })],
    });

    expect(devices.map((device) => device.device)).toEqual(["sidekick-1", "a-offline"]);
    expect(devices.map((device) => device.connected)).toEqual([true, false]);
  });
});

describe("the access a listing reports", () => {
  // The listing and the standing line say the same thing about the same
  // computer, rendered by the one describer in `infra/sidekick-node-prompt.ts`
  // (operator ruling 2026-09-07). The mode alone was half an answer: it told an
  // agent a computer was in Change things while leaving out whether Run
  // commands or Files were ticked under it, which is what decides whether the
  // computer accepts the work being planned.
  function accessOf(caps: string[]): string | undefined {
    const { devices } = buildSidekickDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [liveNode({ caps })],
    });
    return devices[0]?.mode;
  }

  it("names the ticked tools and the granted folders under Change things", () => {
    expect(
      accessOf([
        "sidekick.mode:control",
        "sidekick.tool:screen",
        "sidekick.tool:act",
        "sidekick.tool:files",
        "sidekick.files:rw:Documents",
        "sidekick.files:r:Projects",
      ]),
    ).toBe("Change things: screen, act, files (Documents rw, Projects r)");
  });

  it("names the read-only grants under Observe only", () => {
    expect(
      accessOf(["sidekick.mode:observe", "sidekick.tool:screen", "sidekick.tool:files", "sidekick.files:r:Documents"]),
    ).toBe("Observe only: screen, files (Documents r)");
  });

  it("leaves the shell name to the standing line", () => {
    // The shell is a clause of its own after the access, not one of the ticks:
    // it says which shell a command would land in, and nothing about what this
    // connection grants.
    expect(
      accessOf([
        "sidekick.mode:control",
        "sidekick.tool:screen",
        "sidekick.tool:act",
        "sidekick.tool:shell",
        "sidekick.shell:PowerShell 7",
      ]),
    ).toBe("Change things: screen, act, shell");
  });

  it("says Full access on its own, with no folders to qualify it", () => {
    // Every file the account can reach is open, so naming the folders somebody
    // once granted would read as a limit that is not there.
    expect(accessOf(["sidekick.mode:full-access", "sidekick.files:rw:Documents", "sidekick.shell:PowerShell 7"])).toBe(
      "Full access",
    );
  });

  it("says Off for a connected computer that admits nothing", () => {
    // Off is still a Sidekick computer and the listing still calls it one:
    // the pairing is live, and the access is nothing.
    const { devices } = buildSidekickDeviceList({
      paired: { paired: [pairedRow()] },
      nodes: [liveNode({ caps: ["sidekick.mode:off"] })],
    });

    expect(devices[0]).toMatchObject({ kind: "sidekick", connected: true, mode: "Off" });
  });

  it("says exactly what the standing line says about the same computer", () => {
    // The pin that matters: one describer, two surfaces. A computer reporting
    // no shell has nothing else in its line, so the two texts are equal rather
    // than merely alike, and a change to either one has to move both.
    const caps = [
      "sidekick.mode:control",
      "sidekick.tool:screen",
      "sidekick.tool:files",
      "sidekick.files:rw:Documents",
    ];

    expect(buildSidekickNodeFragment({ nodeId: "sidekick-1", displayName: "Frank's PC", caps })).toBe(
      `[Sidekick on Frank's PC: ${accessOf(caps)}]`,
    );
  });

  it("keeps the shell in the line and out of the listing, on a Mac as on a PC", () => {
    // The Mac half of what lane 4 reported on 2026-09-10. The missing clause
    // was real and is fixed on the companion (it advertised no `sidekick.shell:`
    // on any platform); the empty `shell` field in the listing was NOT -- the
    // ruling of 2026-09-07 keeps the shell out of `devices`, because which
    // shell a command lands in says nothing about what this connection grants.
    // Both halves are pinned here so the next person reading that report finds
    // the answer rather than re-opening it.
    const mac = ["sidekick.mode:full-access", "sidekick.shell:zsh"];
    const pc = ["sidekick.mode:full-access", "sidekick.shell:PowerShell 7"];

    expect(accessOf(mac)).toBe("Full access");
    expect(accessOf(pc)).toBe("Full access");
    expect(buildSidekickNodeFragment({ nodeId: "sidekick-2", displayName: "Frank's Mac", caps: mac })).toBe(
      "[Sidekick on Frank's Mac: Full access, zsh]",
    );
    expect(buildSidekickNodeFragment({ nodeId: "sidekick-1", displayName: "Frank's PC", caps: pc })).toBe(
      "[Sidekick on Frank's PC: Full access, PowerShell 7]",
    );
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
      "node.list": { nodes: [{ nodeId: "sidekick-1", displayName: "Old laptop", connected: false, paired: true }] },
      "device.pair.forget": { deviceId: "sidekick-1", revoked: false },
    });

    const result = await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { device: "Old laptop" },
    });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.forget", GATEWAY_OPTS, {
      deviceId: "sidekick-1",
    });
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.anything(),
    );
    expect(payloadOf(result)).toMatchObject({
      forgot: "sidekick-1",
      wasConnected: false,
      confirmed: false,
      revoked: false,
    });
  });

  it("asks the user before unpairing a connected computer", async () => {
    respondTo({
      "node.list": { nodes: [liveNode()] },
      "exec.approval.request": { decision: "allow-once" },
      "device.pair.forget": { deviceId: "sidekick-1", revoked: false },
    });

    const result = await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { device: "sidekick-1" },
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
      runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: { device: "sidekick-1" } }),
    ).rejects.toThrow(/kept Frank's PC paired/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith("device.pair.forget", expect.anything(), expect.anything());
  });

  it("treats a timed-out confirmation as a refusal", async () => {
    respondTo({
      "node.list": { nodes: [liveNode()] },
      "exec.approval.request": {},
    });

    await expect(
      runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: { device: "sidekick-1" } }),
    ).rejects.toThrow(/nobody confirmed/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith("device.pair.forget", expect.anything(), expect.anything());
  });

  it("needs no approval for a computer node.list knows but flags offline", async () => {
    // The listing and this action read one predicate, so a row the listing
    // calls offline is one `forget` removes without interrupting the user --
    // even with a mode capability still hanging off the row.
    respondTo({
      "node.list": { nodes: [offlineNode({ caps: ["sidekick.mode:control"] })] },
      "device.pair.forget": { deviceId: "sidekick-1", revoked: false },
    });

    const result = await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { device: "sidekick-1" },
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
      "node.list": { nodes: [{ nodeId: "sidekick-1", displayName: "Old laptop", connected: false, paired: true }] },
      "device.pair.forget": { deviceId: "sidekick-1", revoked: false },
    });

    await runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: { node: "Old laptop" } });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.forget", GATEWAY_OPTS, {
      deviceId: "sidekick-1",
    });
  });

  it("accepts the deviceId the devices listing gives", async () => {
    respondTo({
      "node.list": { nodes: [offlineNode(), offlineNode({ nodeId: "sidekick-2", displayName: "LAPTOP2" })] },
      "device.pair.forget": { deviceId: "sidekick-2", revoked: false },
    });

    const result = await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { deviceId: "sidekick-2" },
    });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.forget", GATEWAY_OPTS, {
      deviceId: "sidekick-2",
    });
    expect(payloadOf(result)).toMatchObject({ forgot: "sidekick-2", name: "LAPTOP2" });
  });

  it("forgets when deviceId and node name the same computer", async () => {
    respondTo({
      "node.list": { nodes: [offlineNode(), offlineNode({ nodeId: "sidekick-2", displayName: "LAPTOP2" })] },
      "device.pair.forget": { deviceId: "sidekick-2", revoked: false },
    });

    await runNodesDeviceAction("forget", {
      gatewayOpts: GATEWAY_OPTS,
      params: { deviceId: "sidekick-2", node: "LAPTOP2" },
    });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.forget", GATEWAY_OPTS, {
      deviceId: "sidekick-2",
    });
  });

  it("refuses when deviceId and node name different computers", async () => {
    respondTo({
      "node.list": { nodes: [offlineNode(), offlineNode({ nodeId: "sidekick-2", displayName: "LAPTOP2" })] },
    });

    await expect(
      runNodesDeviceAction("forget", {
        gatewayOpts: GATEWAY_OPTS,
        params: { deviceId: "sidekick-1", node: "LAPTOP2" },
      }),
    ).rejects.toThrow('deviceId "sidekick-1" and node "LAPTOP2" name different devices; give one of them');
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith("device.pair.forget", expect.anything(), expect.anything());
  });

  it("refuses to guess which computer to forget, naming both fields it takes", async () => {
    respondTo({ "node.list": { nodes: [] } });

    await expect(runNodesDeviceAction("forget", { gatewayOpts: GATEWAY_OPTS, params: {} })).rejects.toThrow(
      /^deviceId or node required: the device to forget/,
    );
  });
});

/**
 * The Devices page's Rename, for an agent (operator rule 2026-11-17: every UI
 * function has an agent equivalent). Same method, same answers: the name the
 * device now has, or the refusal naming the device that already shows it.
 */
describe("nodes rename", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function respondTo(handlers: Record<string, unknown>) {
    mocks.callGatewayTool.mockImplementation(async (method: string) => {
      const handler = handlers[method];
      if (handler === undefined) {
        throw new Error(`unexpected gateway call: ${method}`);
      }
      if (handler instanceof Error) {
        throw handler;
      }
      return handler;
    });
  }

  const browser = {
    nodeId: "browser-2",
    displayName: "Brave on Windows",
    label: "Brave on Windows (2)",
    connected: true,
  };

  it("names the device and answers with the name it now has", async () => {
    respondTo({
      "node.list": { nodes: [browser] },
      "device.pair.rename": { deviceId: "browser-2", label: "Work Brave" },
    });

    const result = await runNodesDeviceAction("rename", {
      gatewayOpts: GATEWAY_OPTS,
      params: { node: "Brave on Windows (2)", name: "Work Brave" },
    });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.rename", GATEWAY_OPTS, {
      deviceId: "browser-2",
      label: "Work Brave",
    });
    expect(payloadOf(result)).toEqual({ renamed: "browser-2", name: "Work Brave" });
  });

  it("passes on the refusal of a name another device already shows, as the page does", async () => {
    respondTo({
      "node.list": { nodes: [browser] },
      "device.pair.rename": new Error('Another device is already called "Brave on Windows". Choose a name of its own.'),
    });

    await expect(
      runNodesDeviceAction("rename", {
        gatewayOpts: GATEWAY_OPTS,
        params: { node: "browser-2", name: "brave on windows" },
      }),
    ).rejects.toThrow('Another device is already called "Brave on Windows". Choose a name of its own.');
  });

  it("clears the label on an empty name, and says the name the device has after it", async () => {
    respondTo({
      "node.list": { nodes: [{ ...browser, label: "Work Brave" }] },
      "device.pair.rename": { deviceId: "browser-2", label: "Brave on Windows (2)" },
    });

    const numbered = await runNodesDeviceAction("rename", {
      gatewayOpts: GATEWAY_OPTS,
      params: { node: "Work Brave", name: "" },
    });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.rename", GATEWAY_OPTS, {
      deviceId: "browser-2",
      label: "",
    });
    // Another device shows the machine's own name, so the store numbered it.
    expect(payloadOf(numbered)).toEqual({ renamed: "browser-2", name: "Brave on Windows (2)" });

    respondTo({
      "node.list": { nodes: [{ ...browser, label: "Work Brave" }] },
      "device.pair.rename": { deviceId: "browser-2" },
    });
    const cleared = await runNodesDeviceAction("rename", {
      gatewayOpts: GATEWAY_OPTS,
      params: { node: "Work Brave", name: "" },
    });
    expect(payloadOf(cleared)).toEqual({ renamed: "browser-2", name: "Brave on Windows", labelCleared: true });
  });

  it("accepts the deviceId the devices listing gives", async () => {
    respondTo({
      "node.list": { nodes: [browser] },
      "device.pair.rename": { deviceId: "browser-2", label: "Work Brave" },
    });

    await runNodesDeviceAction("rename", {
      gatewayOpts: GATEWAY_OPTS,
      params: { deviceId: "browser-2", name: "Work Brave" },
    });

    expect(mocks.callGatewayTool).toHaveBeenCalledWith("device.pair.rename", GATEWAY_OPTS, {
      deviceId: "browser-2",
      label: "Work Brave",
    });
  });

  it("refuses when deviceId and node name different devices", async () => {
    respondTo({ "node.list": { nodes: [browser, { nodeId: "browser-3", displayName: "Edge on Windows" }] } });

    await expect(
      runNodesDeviceAction("rename", {
        gatewayOpts: GATEWAY_OPTS,
        params: { deviceId: "browser-3", node: "browser-2", name: "Work Brave" },
      }),
    ).rejects.toThrow(/name different devices/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith("device.pair.rename", expect.anything(), expect.anything());
  });

  it("asks for a name rather than reading a missing one as a clear", async () => {
    respondTo({ "node.list": { nodes: [browser] } });

    await expect(
      runNodesDeviceAction("rename", { gatewayOpts: GATEWAY_OPTS, params: { node: "browser-2" } }),
    ).rejects.toThrow(/name required/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalledWith("device.pair.rename", expect.anything(), expect.anything());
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

    expect(payloadOf(result).devices).toEqual([
      expect.objectContaining({ device: "sidekick-1", mode: "Change things" }),
    ]);
  });
});

describe("a person's browser in the devices listing", () => {
  // The extension pairs as a node like a companion does, so it appears in this
  // listing (operator ruling 2026-09-17, private-repo/1p/plans/sidekick/sections/30-extension.md). It
  // reports the same kind of access text through the same describer, cut to
  // what a browser has.
  const BROWSER_CAPS = ["sidekick.surface:browser", "sidekick.mode:control", "sidekick.tool:page", "sidekick.tool:act"];

  function browserListing(caps: string[] = BROWSER_CAPS) {
    return buildSidekickDeviceList({
      paired: { paired: [pairedRow({ deviceId: "ext-1", displayName: "Brave on Windows" })] },
      nodes: [liveNode({ nodeId: "ext-1", displayName: "Brave on Windows", caps })],
    });
  }

  it("lists a connected browser with its ticks", () => {
    expect(browserListing().devices[0]).toMatchObject({
      device: "ext-1",
      name: "Brave on Windows",
      kind: "sidekick",
      connected: true,
      mode: "Change things: page, act",
    });
  });

  it("reports Off and Observe only the same way a computer does", () => {
    expect(browserListing(["sidekick.surface:browser", "sidekick.mode:off"]).devices[0]?.mode).toBe("Off");
    expect(
      browserListing(["sidekick.surface:browser", "sidekick.mode:observe", "sidekick.tool:page"]).devices[0]?.mode,
    ).toBe("Observe only: page");
  });

  it("never reports a tick a browser does not have", () => {
    expect(
      browserListing([
        "sidekick.surface:browser",
        "sidekick.mode:control",
        "sidekick.tool:page",
        "sidekick.tool:shell",
        "sidekick.tool:files",
        "sidekick.files:rw:Documents",
      ]).devices[0]?.mode,
    ).toBe("Change things: page");
  });

  it("says exactly what the standing line says about the same browser", () => {
    // The same pin as for a computer, one surface along: one describer, two
    // surfaces, and `in` rather than `on` is the only thing that differs.
    expect(buildSidekickNodeFragment({ nodeId: "ext-1", displayName: "Brave on Windows", caps: BROWSER_CAPS })).toBe(
      `[Sidekick in Brave on Windows: ${browserListing().devices[0]?.mode}]`,
    );
  });
});
