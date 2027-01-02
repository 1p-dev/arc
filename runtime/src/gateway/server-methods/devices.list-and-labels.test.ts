/**
 * The Devices page's own RPCs (operator ruling 2026-09-12).
 *
 * What a row says beyond what it stores -- connected, stale -- is decided here,
 * at request time, and so is what an
 * approval does to the keys the same computer lost to a reinstall. The store's
 * rules are tested against the real files in `infra/device-pairing.test.ts`;
 * these are the handler's own: the shapes the UI reads, and the side effects a
 * retired device must not survive.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PushService } from "../../push/service.js";
import type { PlayerOneAuthService } from "../player-one-auth-service.js";

const mocks = vi.hoisted(() => ({
  approveDevicePairing: vi.fn(),
  forgetStaleDevices: vi.fn(),
  getPairedDevice: vi.fn(),
  listDevicePairing: vi.fn(),
  loadOrCreateDeviceIdentity: vi.fn(),
  rejectDevicePairing: vi.fn(),
  removePairedDevice: vi.fn(),
  setPairedDeviceLabel: vi.fn(),
  revokeDeviceToken: vi.fn(),
  rotateDeviceToken: vi.fn(),
  summarizeDeviceTokens: vi.fn(() => undefined),
  peekProcessPlayerOneAuthService: vi.fn<() => PlayerOneAuthService | undefined>(),
  peekProcessPushService: vi.fn<() => PushService | null>(() => null),
  revokeCompanionKeysForDevice: vi.fn<(deviceId: string) => Promise<number>>(),
  revokeDevice: vi.fn<(deviceId: string) => boolean>(),
  whenSessionsPersisted: vi.fn<() => Promise<void>>(),
}));

vi.mock("../../infra/canonical-gateway-device.js", () => ({
  PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME: "Player One Internal Network",
  resolveCanonicalGatewayDeviceIdentity: mocks.loadOrCreateDeviceIdentity,
}));

vi.mock("../../infra/device-pairing.js", async () => {
  // The pure rules (staleness, label validation) are the real ones: the handler
  // enforces them, so doubling them would test the double.
  const actual = await vi.importActual<typeof import("../../infra/device-pairing.js")>("../../infra/device-pairing.js");
  return {
    approveDevicePairing: mocks.approveDevicePairing,
    forgetStaleDevices: mocks.forgetStaleDevices,
    getPairedDevice: mocks.getPairedDevice,
    listDevicePairing: mocks.listDevicePairing,
    rejectDevicePairing: mocks.rejectDevicePairing,
    removePairedDevice: mocks.removePairedDevice,
    setPairedDeviceLabel: mocks.setPairedDeviceLabel,
    isPairedDeviceStale: actual.isPairedDeviceStale,
    normalizeDeviceLabel: actual.normalizeDeviceLabel,
    STALE_AFTER_DAYS: actual.STALE_AFTER_DAYS,
    revokeDeviceToken: mocks.revokeDeviceToken, // secret-scan-ok -- function mock, not a credential
    rotateDeviceToken: mocks.rotateDeviceToken, // secret-scan-ok -- function mock, not a credential
    summarizeDeviceTokens: mocks.summarizeDeviceTokens, // secret-scan-ok -- function mock
  };
});

vi.mock("../player-one-auth-process.js", () => ({
  peekProcessPlayerOneAuthService: mocks.peekProcessPlayerOneAuthService,
  getProcessPlayerOneAuthService: vi.fn(),
  setProcessPlayerOneAuthServiceForTest: vi.fn(),
}));

vi.mock("../../push/process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../push/process.js")>()),
  peekProcessPushService: mocks.peekProcessPushService,
}));

import { STALE_AFTER_DAYS } from "../../infra/device-pairing.js";
import { deviceHandlers } from "./devices.js";

const RESERVED_DEVICE_ID = "reserved-gateway-device";
const DAY_MS = 24 * 60 * 60 * 1000;

function createContext(connectedDeviceIds: string[] = []) {
  return {
    broadcast: vi.fn(),
    closeDeviceConnections: vi.fn(),
    listConnectedDeviceIds: () => new Set(connectedDeviceIds),
    nodeRegistry: { setNodeLabel: vi.fn() },
    logGateway: { info: vi.fn(), warn: vi.fn() },
  };
}

async function callDeviceHandler(
  method: keyof typeof deviceHandlers,
  params: Record<string, unknown>,
  connectedDeviceIds: string[] = [],
  client: unknown = null,
) {
  const respond = vi.fn();
  const context = createContext(connectedDeviceIds);
  await deviceHandlers[method]({
    params,
    respond: respond as never,
    context: context as never,
    client: client as never,
    req: { id: "req-1", type: "req", method },
    isWebchatConnect: () => false,
  });
  return { context, respond };
}

function respondedPayload(respond: ReturnType<typeof vi.fn>) {
  return respond.mock.calls[0]?.[1] as Record<string, unknown>;
}

function infoLines(context: ReturnType<typeof createContext>): string[] {
  return context.logGateway.info.mock.calls.map((call) => String(call[0]));
}

function pairedRow(overrides: Record<string, unknown>) {
  return {
    publicKey: "public-key",
    role: "node",
    roles: ["node"],
    createdAtMs: Date.now(),
    approvedAtMs: Date.now(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadOrCreateDeviceIdentity.mockReturnValue({ deviceId: RESERVED_DEVICE_ID });
  mocks.peekProcessPlayerOneAuthService.mockReturnValue({
    revokeCompanionKeysForDevice: mocks.revokeCompanionKeysForDevice,
    revokeDevice: mocks.revokeDevice,
    whenSessionsPersisted: mocks.whenSessionsPersisted,
  } as unknown as PlayerOneAuthService);
  mocks.peekProcessPushService.mockReturnValue(null);
  mocks.revokeCompanionKeysForDevice.mockResolvedValue(0);
  mocks.revokeDevice.mockReturnValue(false);
  mocks.whenSessionsPersisted.mockResolvedValue(undefined);
});

describe("device.pair.list rows", () => {
  it("says which computers are here now and which are stale", async () => {
    const now = Date.now();
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [
        pairedRow({ deviceId: "live-device", displayName: "WORKSTATION1", lastConnectedAtMs: now - 60_000 }),
        pairedRow({ deviceId: "twin-device", displayName: "WORKSTATION2", lastConnectedAtMs: now - DAY_MS }),
        pairedRow({
          deviceId: "old-device",
          displayName: "Frank's MacBook",
          lastConnectedAtMs: now - (STALE_AFTER_DAYS + 1) * DAY_MS,
        }),
      ],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {}, ["live-device"]);
    const rows = respondedPayload(respond).paired as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((row) => [row.deviceId, row]));

    expect(byId.get("live-device")).toMatchObject({ connected: true, stale: false });
    expect(byId.get("twin-device")).toMatchObject({ connected: false, stale: false });
    expect(byId.get("old-device")).toMatchObject({ connected: false, stale: true, signInMethod: "unknown" });
  });

  it("exposes recorded signInMethod, clientVersion and surface on ordinary devices and defaults absent provenance to unknown", async () => {
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [
        pairedRow({
          deviceId: "ext-1",
          displayName: "Brave on Windows",
          signInMethod: "extension-page",
          clientVersion: "1.1.0",
          surface: "browser",
        }),
        pairedRow({
          deviceId: "legacy-1",
          displayName: "Older Computer",
        }),
      ],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {});
    const rows = respondedPayload(respond).paired as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((row) => [row.deviceId, row]));

    expect(byId.get("ext-1")).toMatchObject({
      signInMethod: "extension-page",
      clientVersion: "1.1.0",
      surface: "browser",
    });
    expect(byId.get("legacy-1")?.signInMethod).toBe("unknown");
  });

  it("carries the stamps and the label the record stores", async () => {
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [
        pairedRow({
          deviceId: "sidekick-device",
          displayName: "WORKSTATION1",
          label: "Studio PC",
          machineId: "a".repeat(64),
          lastConnectedAtMs: 1_000,
          lastDisconnectedAtMs: 2_000,
        }),
      ],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {});
    expect((respondedPayload(respond).paired as Array<Record<string, unknown>>)[0]).toMatchObject({
      deviceId: "sidekick-device",
      displayName: "WORKSTATION1",
      label: "Studio PC",
      machineId: "a".repeat(64),
      lastConnectedAtMs: 1_000,
      lastDisconnectedAtMs: 2_000,
    });
  });

  it("never calls the reserved identity stale", async () => {
    // It is the runtime's own record; a sweep must never come for it, and a row
    // saying "stale" is the invitation.
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [pairedRow({ deviceId: RESERVED_DEVICE_ID, createdAtMs: 0 })],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {});
    expect((respondedPayload(respond).paired as Array<Record<string, unknown>>)[0]).toMatchObject({
      reserved: true,
      stale: false,
    });
  });

  it("names the computers a pending request shares its machine with", async () => {
    // Nobody approving a request knows a device id by sight.
    mocks.listDevicePairing.mockResolvedValue({
      pending: [
        { requestId: "req-1", deviceId: "new-device", publicKey: "k", sameMachineAs: ["old-device", "gone"], ts: 1 },
        { requestId: "req-2", deviceId: "other-device", publicKey: "k2", ts: 2 },
      ],
      paired: [pairedRow({ deviceId: "old-device", displayName: "WORKSTATION1", label: "Studio PC" })],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {});
    const pending = respondedPayload(respond).pending as Array<Record<string, unknown>>;
    expect(pending[0]?.sameMachineAsNames).toEqual(["Studio PC", "gone"]);
    // A request with no advisory keeps the shape it always had.
    expect(pending[1]).not.toHaveProperty("sameMachineAsNames");
  });

  it("reports pushStatus for devices with push registrations and omits it for others and the reserved device", async () => {
    mocks.peekProcessPushService.mockReturnValue({
      devicePushStatus: async () =>
        new Map([
          ["iphone-off", "not-configured"],
          ["android-ready", "ready"],
          [RESERVED_DEVICE_ID, "not-configured"],
        ]),
    } as unknown as PushService);
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [
        pairedRow({ deviceId: "iphone-off", displayName: "iPhone" }),
        pairedRow({ deviceId: "android-ready", displayName: "Pixel" }),
        pairedRow({ deviceId: "browser-1", displayName: "Chrome" }),
        pairedRow({ deviceId: RESERVED_DEVICE_ID }),
      ],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {});
    const rows = respondedPayload(respond).paired as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((row) => [row.deviceId, row]));

    expect(byId.get("iphone-off")?.pushStatus).toBe("not-configured");
    expect(byId.get("android-ready")?.pushStatus).toBe("ready");
    expect(byId.get("browser-1")).not.toHaveProperty("pushStatus");
    expect(byId.get(RESERVED_DEVICE_ID)).not.toHaveProperty("pushStatus");
  });
});

describe("device.pair.approve replace", () => {
  function approvedWith(replaced: string[]) {
    return {
      status: "approved" as const,
      requestId: "req-1",
      device: { deviceId: "new-device", role: "node", tokens: {} },
      replaced,
    };
  }

  it("defaults to replacing, and cuts the retired device off completely", async () => {
    mocks.approveDevicePairing.mockResolvedValue(approvedWith(["old-device"]));
    mocks.revokeCompanionKeysForDevice.mockResolvedValue(2);

    const { context, respond } = await callDeviceHandler("device.pair.approve", { requestId: "req-1" });

    // The devices connected right now go with it, so a live clone is spared.
    expect(mocks.approveDevicePairing).toHaveBeenCalledWith("req-1", {
      callerScopes: [],
      replace: undefined,
      connectedDeviceIds: new Set(),
      signInMethod: "manual",
    });
    expect(mocks.revokeCompanionKeysForDevice).toHaveBeenCalledWith("old-device");
    expect(mocks.revokeDevice).toHaveBeenCalledWith("old-device");
    expect(context.closeDeviceConnections).toHaveBeenCalledWith("old-device", 1008, "device replaced");
    expect(infoLines(context).filter((line) => line.includes("device pairing replaced"))).toEqual([
      "device pairing replaced device=old-device by=new-device revoked=yes companionKeys=2",
    ]);
    expect(respondedPayload(respond).replaced).toEqual(["old-device"]);
  });

  it("logs one line per replaced device", async () => {
    mocks.approveDevicePairing.mockResolvedValue(approvedWith(["old-a", "old-b"]));

    const { context } = await callDeviceHandler("device.pair.approve", { requestId: "req-1" });
    expect(infoLines(context).filter((line) => line.includes("device pairing replaced"))).toHaveLength(2);
  });

  it("passes replace: false straight through and retires nothing", async () => {
    mocks.approveDevicePairing.mockResolvedValue(approvedWith([]));

    const { context, respond } = await callDeviceHandler("device.pair.approve", {
      requestId: "req-1",
      replace: false,
    });

    expect(mocks.approveDevicePairing).toHaveBeenCalledWith("req-1", {
      callerScopes: [],
      replace: false,
      connectedDeviceIds: new Set(),
      signInMethod: "manual",
    });
    expect(mocks.revokeCompanionKeysForDevice).not.toHaveBeenCalled();
    expect(context.closeDeviceConnections).not.toHaveBeenCalled();
    expect(respondedPayload(respond).replaced).toEqual([]);
  });

  it("refuses a replace that is not a boolean", async () => {
    const { respond } = await callDeviceHandler("device.pair.approve", { requestId: "req-1", replace: "yes" });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(mocks.approveDevicePairing).not.toHaveBeenCalled();
  });

  it("propagates signInMethod from the approving operator device onto newly approved devices", async () => {
    mocks.approveDevicePairing.mockResolvedValue(approvedWith([]));

    mocks.getPairedDevice.mockResolvedValueOnce({
      deviceId: "op-ext",
      signInMethod: "extension-address",
      signedInUserId: "user-ann",
    });
    await callDeviceHandler("device.pair.approve", { requestId: "req-1" }, [], {
      connect: { device: { id: "op-ext" }, scopes: ["operator.pairing"] },
    });
    expect(mocks.approveDevicePairing).toHaveBeenLastCalledWith(
      "req-1",
      expect.objectContaining({ signInMethod: "extension-address", signedInUserId: "user-ann" }),
    );

    mocks.getPairedDevice.mockResolvedValueOnce({ deviceId: "op-legacy" });
    await callDeviceHandler("device.pair.approve", { requestId: "req-1" }, [], {
      connect: { device: { id: "op-legacy" }, scopes: ["operator.pairing"] },
    });
    expect(mocks.approveDevicePairing).toHaveBeenLastCalledWith(
      "req-1",
      expect.objectContaining({ signInMethod: "unknown" }),
    );

    mocks.getPairedDevice.mockResolvedValueOnce({ deviceId: "op-unknown", signInMethod: "unknown" });
    await callDeviceHandler("device.pair.approve", { requestId: "req-1" }, [], {
      connect: { device: { id: "op-unknown" }, scopes: ["operator.pairing"] },
    });
    expect(mocks.approveDevicePairing).toHaveBeenLastCalledWith(
      "req-1",
      expect.objectContaining({ signInMethod: "unknown" }),
    );

    mocks.getPairedDevice.mockResolvedValueOnce({
      deviceId: "op-oidc",
      signInMethod: "oidc",
      signedInUserId: "user-ann",
    });
    await callDeviceHandler("device.pair.approve", { requestId: "req-1" }, [], {
      connect: { device: { id: "op-oidc" }, scopes: ["operator.pairing"] },
    });
    expect(mocks.approveDevicePairing).toHaveBeenLastCalledWith(
      "req-1",
      expect.objectContaining({ signInMethod: "manual", signedInUserId: "user-ann" }),
    );

    await callDeviceHandler("device.pair.approve", { requestId: "req-1" }, [], {
      connect: { device: { id: RESERVED_DEVICE_ID }, scopes: ["operator.pairing"] },
    });
    expect(mocks.approveDevicePairing).toHaveBeenLastCalledWith(
      "req-1",
      expect.objectContaining({ signInMethod: "manual" }),
    );
    expect(mocks.approveDevicePairing.mock.calls.at(-1)?.[1]).not.toHaveProperty("signedInUserId");
  });
});

describe("device.pair.rename", () => {
  it("sets the operator's name and tells a connected computer at once", async () => {
    mocks.setPairedDeviceLabel.mockResolvedValue({
      status: "renamed",
      deviceId: "sidekick-device",
      label: "Studio PC",
    });

    const { context, respond } = await callDeviceHandler("device.pair.rename", {
      deviceId: "sidekick-device",
      label: "  Studio   PC ",
    });

    expect(mocks.setPairedDeviceLabel).toHaveBeenCalledWith("sidekick-device", "Studio PC");
    expect(context.nodeRegistry.setNodeLabel).toHaveBeenCalledWith("sidekick-device", "Studio PC");
    expect(respond).toHaveBeenCalledWith(true, { deviceId: "sidekick-device", label: "Studio PC" }, undefined);
  });

  it("clears the name when the label is blank", async () => {
    mocks.setPairedDeviceLabel.mockResolvedValue({ status: "renamed", deviceId: "sidekick-device", label: undefined });

    const { context, respond } = await callDeviceHandler("device.pair.rename", {
      deviceId: "sidekick-device",
      label: "  ",
    });

    expect(mocks.setPairedDeviceLabel).toHaveBeenCalledWith("sidekick-device", undefined);
    expect(context.nodeRegistry.setNodeLabel).toHaveBeenCalledWith("sidekick-device", undefined);
    expect(respond).toHaveBeenCalledWith(true, { deviceId: "sidekick-device", label: undefined }, undefined);
  });

  // A cleared label can come back numbered, when another device shows the
  // machine's own name: the answer and the live registry carry what the device
  // is now called, not what was typed.
  it("answers with the name the device now has after a clear", async () => {
    mocks.setPairedDeviceLabel.mockResolvedValue({
      status: "renamed",
      deviceId: "sidekick-device",
      label: "Brave on Windows (2)",
    });

    const { context, respond } = await callDeviceHandler("device.pair.rename", {
      deviceId: "sidekick-device",
      label: "",
    });

    expect(context.nodeRegistry.setNodeLabel).toHaveBeenCalledWith("sidekick-device", "Brave on Windows (2)");
    expect(respond).toHaveBeenCalledWith(
      true,
      { deviceId: "sidekick-device", label: "Brave on Windows (2)" },
      undefined,
    );
  });

  // Two devices showing one name would leave one of them unreachable by `node`
  // (operator ruling 2026-11-17).
  it("refuses a name another device already shows, and names that device", async () => {
    mocks.setPairedDeviceLabel.mockResolvedValue({ status: "name-taken", takenBy: "Studio PC" });

    const { context, respond } = await callDeviceHandler("device.pair.rename", {
      deviceId: "sidekick-device",
      label: "studio pc",
    });

    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(String(respond.mock.calls[0]?.[2]?.message)).toBe(
      'Another device is already called "Studio PC". Choose a name of its own.',
    );
    expect(context.nodeRegistry.setNodeLabel).not.toHaveBeenCalled();
  });

  it("refuses a label longer than the limit, without touching the store", async () => {
    const { respond } = await callDeviceHandler("device.pair.rename", {
      deviceId: "sidekick-device",
      label: "x".repeat(65),
    });

    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(String(respond.mock.calls[0]?.[2]?.message)).toContain("1 to 64 characters");
    expect(mocks.setPairedDeviceLabel).not.toHaveBeenCalled();
  });

  it("reports an unknown device the way every other device method does", async () => {
    mocks.setPairedDeviceLabel.mockResolvedValue(null);
    const { respond } = await callDeviceHandler("device.pair.rename", { deviceId: "ghost", label: "Studio PC" });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(String(respond.mock.calls[0]?.[2]?.message)).toBe("unknown deviceId");
  });

  it("refuses to rename the reserved identity", async () => {
    const { respond } = await callDeviceHandler("device.pair.rename", {
      deviceId: RESERVED_DEVICE_ID,
      label: "Mine now",
    });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(mocks.setPairedDeviceLabel).not.toHaveBeenCalled();
  });
});

describe("device.pair.forget", () => {
  it("forgets without revoking, and closes the socket as a clean-up", async () => {
    mocks.removePairedDevice.mockResolvedValue({ deviceId: "sidekick-device" });
    mocks.revokeCompanionKeysForDevice.mockResolvedValue(1);

    const { context, respond } = await callDeviceHandler("device.pair.forget", { deviceId: "sidekick-device" });

    expect(mocks.removePairedDevice).toHaveBeenCalledWith("sidekick-device", undefined, { revoke: false });
    expect(mocks.revokeDevice).toHaveBeenCalledWith("sidekick-device");
    expect(context.closeDeviceConnections).toHaveBeenCalledWith("sidekick-device", 1000, "device unpaired");
    expect(infoLines(context)[0]).toBe("device pairing forgotten device=sidekick-device revoked=no companionKeys=1");
    expect(respond).toHaveBeenCalledWith(true, { deviceId: "sidekick-device", revoked: false }, undefined);
  });

  it("has no way to mean revoke", async () => {
    // The whole point of the verb: a caller cannot pass a flag that turns it
    // into the permanent denylist.
    const { respond } = await callDeviceHandler("device.pair.forget", { deviceId: "sidekick-device", revoke: true });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(mocks.removePairedDevice).not.toHaveBeenCalled();
  });

  it("refuses the reserved identity and an unknown device", async () => {
    const reserved = await callDeviceHandler("device.pair.forget", { deviceId: RESERVED_DEVICE_ID });
    expect(reserved.respond.mock.calls[0]?.[0]).toBe(false);

    mocks.removePairedDevice.mockResolvedValue(null);
    const unknown = await callDeviceHandler("device.pair.forget", { deviceId: "ghost" });
    expect(unknown.respond.mock.calls[0]?.[0]).toBe(false);
    expect(String(unknown.respond.mock.calls[0]?.[2]?.message)).toBe("unknown deviceId");
  });
});

describe("device.pair.forgetStale", () => {
  it("sweeps with the live connection table and the reserved identity held back", async () => {
    mocks.forgetStaleDevices.mockResolvedValue({ forgotten: ["old-device"] });

    const { context, respond } = await callDeviceHandler("device.pair.forgetStale", {}, ["live-device"]);

    const call = mocks.forgetStaleDevices.mock.calls[0]?.[0] as {
      connectedDeviceIds: Set<string>;
      protectedDeviceIds: string[];
    };
    expect([...call.connectedDeviceIds]).toEqual(["live-device"]);
    expect(call.protectedDeviceIds).toEqual([RESERVED_DEVICE_ID]);
    expect(infoLines(context)[0]).toContain("reason=stale revoked=no");
    expect(respond).toHaveBeenCalledWith(true, { forgotten: ["old-device"] }, undefined);
  });

  it("takes the renewal keys of everything it forgot", async () => {
    mocks.forgetStaleDevices.mockResolvedValue({ forgotten: ["a", "b"] });
    const { respond } = await callDeviceHandler("device.pair.forgetStale", {});
    expect(mocks.revokeCompanionKeysForDevice.mock.calls.map((call) => call[0])).toEqual(["a", "b"]);
    expect(mocks.revokeDevice.mock.calls.map((call) => call[0])).toEqual(["a", "b"]);
    expect(respondedPayload(respond).forgotten).toEqual(["a", "b"]);
  });

  it("takes no parameters", async () => {
    const { respond } = await callDeviceHandler("device.pair.forgetStale", { deviceId: "sidekick-device" });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(mocks.forgetStaleDevices).not.toHaveBeenCalled();
  });
});
