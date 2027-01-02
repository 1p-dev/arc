import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  approveDevicePairing: vi.fn(),
  getPairedDevice: vi.fn(),
  listDevicePairing: vi.fn(),
  loadOrCreateDeviceIdentity: vi.fn(),
  rejectDevicePairing: vi.fn(),
  removePairedDevice: vi.fn(),
  setPairedDeviceLabel: vi.fn(),
  forgetStaleDevices: vi.fn(),
  revokeDeviceToken: vi.fn(),
  rotateDeviceToken: vi.fn(),
  summarizeDeviceTokens: vi.fn(() => ({})),
}));

vi.mock("../../infra/canonical-gateway-device.js", () => ({
  PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME: "Player One Internal Network",
  resolveCanonicalGatewayDeviceIdentity: mocks.loadOrCreateDeviceIdentity,
}));

vi.mock("../../infra/device-pairing.js", async () => {
  // The pure helpers (staleness, label validation) are the real ones: they are
  // rules the handler enforces, not collaborators worth doubling.
  const actual = await vi.importActual<typeof import("../../infra/device-pairing.js")>("../../infra/device-pairing.js");
  return {
    approveDevicePairing: mocks.approveDevicePairing,
    getPairedDevice: mocks.getPairedDevice,
    listDevicePairing: mocks.listDevicePairing,
    rejectDevicePairing: mocks.rejectDevicePairing,
    removePairedDevice: mocks.removePairedDevice,
    setPairedDeviceLabel: mocks.setPairedDeviceLabel,
    forgetStaleDevices: mocks.forgetStaleDevices,
    isPairedDeviceStale: actual.isPairedDeviceStale,
    normalizeDeviceLabel: actual.normalizeDeviceLabel,
    STALE_AFTER_DAYS: actual.STALE_AFTER_DAYS,
    revokeDeviceToken: mocks.revokeDeviceToken, // secret-scan-ok -- function mock, not a credential
    rotateDeviceToken: mocks.rotateDeviceToken, // secret-scan-ok -- function mock, not a credential
    summarizeDeviceTokens: mocks.summarizeDeviceTokens, // secret-scan-ok -- function mock
  };
});

import { deviceHandlers } from "./devices.js";

const RESERVED_DEVICE_ID = "reserved-gateway-device";

function createContext(connectedDeviceIds: string[] = []) {
  return {
    broadcast: vi.fn(),
    closeDeviceConnections: vi.fn(),
    listConnectedDeviceIds: () => new Set(connectedDeviceIds),
    nodeRegistry: { setNodeLabel: vi.fn() },
    logGateway: { info: vi.fn(), warn: vi.fn() },
  };
}

async function callDeviceHandler(method: keyof typeof deviceHandlers, params: Record<string, unknown>) {
  const respond = vi.fn();
  const context = createContext();
  await deviceHandlers[method]({
    params,
    respond: respond as never,
    context: context as never,
    client: null,
    req: { id: "req-1", type: "req", method },
    isWebchatConnect: () => false,
  });
  return { context, respond };
}

describe("reserved gateway device", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadOrCreateDeviceIdentity.mockReturnValue({ deviceId: RESERVED_DEVICE_ID });
  });

  it("marks the canonical gateway identity as reserved in pair listings", async () => {
    mocks.listDevicePairing.mockResolvedValue({
      pending: [],
      paired: [
        {
          deviceId: RESERVED_DEVICE_ID,
          displayName: "node",
          platform: "linux",
          deviceFamily: "server",
          hardware: "should never be reported",
          machineId: "1".repeat(64),
          clientVersion: "9.9.9",
          surface: "computer",
          signInMethod: "extension-address",
          tokens: {},
          createdAtMs: 1,
          approvedAtMs: 1,
        },
        {
          deviceId: "browser-device",
          hardware: "MacBook Air (Mac15,12), Apple M3, 16 GB",
          machineId: "2".repeat(64),
          tokens: {},
          createdAtMs: 1,
          approvedAtMs: 1,
        },
      ],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {});

    expect(respond).toHaveBeenCalledWith(
      true,
      {
        pending: [],
        paired: [
          expect.objectContaining({
            deviceId: RESERVED_DEVICE_ID,
            displayName: "Player One Internal Network",
            reserved: true,
          }),
          expect.objectContaining({ deviceId: "browser-device", reserved: false }),
        ],
      },
      undefined,
    );
    const payload = respond.mock.calls[0]?.[1] as {
      paired: Array<Record<string, unknown>>;
    };
    expect(payload.paired[0]).not.toHaveProperty("platform");
    expect(payload.paired[0]).not.toHaveProperty("deviceFamily");
    // The reserved identity is several internal callers sharing one record, so
    // it reports no host metadata at all -- the machine phrase included.
    expect(payload.paired[0]).not.toHaveProperty("hardware");
    // Several internal callers on several machines share this one record, so a
    // machine id on it would be a claim about whichever connected last.
    expect(payload.paired[0]).not.toHaveProperty("machineId");
    expect(payload.paired[0]).not.toHaveProperty("clientVersion");
    expect(payload.paired[0]).not.toHaveProperty("surface");
    expect(payload.paired[0]).not.toHaveProperty("signInMethod");
    // An ordinary device does report it: this listing is how the agent learns
    // what a paired computer actually is (operator ruling 2026-09-11).
    expect(payload.paired[1]?.hardware).toBe("MacBook Air (Mac15,12), Apple M3, 16 GB");
    // And the hashed machine, which is how a second row for one computer is
    // recognised at all (operator ruling 2026-09-11).
    expect(payload.paired[1]?.machineId).toBe("2".repeat(64));
    expect(payload.paired[1]?.signInMethod).toBe("unknown");
  });

  it("refuses to remove the reserved gateway identity", async () => {
    const { context, respond } = await callDeviceHandler("device.pair.remove", {
      deviceId: RESERVED_DEVICE_ID,
    });

    expect(mocks.removePairedDevice).not.toHaveBeenCalled();
    expect(context.closeDeviceConnections).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "reserved system device cannot be revoked" }),
    );
  });

  it("refuses to revoke a token for the reserved gateway identity", async () => {
    const { context, respond } = await callDeviceHandler("device.token.revoke", {
      deviceId: RESERVED_DEVICE_ID,
      role: "operator",
    });

    expect(mocks.revokeDeviceToken).not.toHaveBeenCalled();
    expect(context.closeDeviceConnections).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "reserved system device cannot be revoked" }),
    );
  });
});
