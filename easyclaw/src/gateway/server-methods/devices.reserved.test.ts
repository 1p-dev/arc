import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  approveDevicePairing: vi.fn(),
  getPairedDevice: vi.fn(),
  listDevicePairing: vi.fn(),
  loadOrCreateDeviceIdentity: vi.fn(),
  rejectDevicePairing: vi.fn(),
  removePairedDevice: vi.fn(),
  revokeDeviceToken: vi.fn(),
  rotateDeviceToken: vi.fn(),
  summarizeDeviceTokens: vi.fn(() => ({})),
}));

vi.mock("../../infra/device-identity.js", () => ({
  loadOrCreateDeviceIdentity: mocks.loadOrCreateDeviceIdentity,
}));

vi.mock("../../infra/device-pairing.js", () => ({
  approveDevicePairing: mocks.approveDevicePairing,
  getPairedDevice: mocks.getPairedDevice,
  listDevicePairing: mocks.listDevicePairing,
  rejectDevicePairing: mocks.rejectDevicePairing,
  removePairedDevice: mocks.removePairedDevice,
  revokeDeviceToken: mocks.revokeDeviceToken, // secret-scan-ok -- function mock, not a credential
  rotateDeviceToken: mocks.rotateDeviceToken, // secret-scan-ok -- function mock, not a credential
  summarizeDeviceTokens: mocks.summarizeDeviceTokens, // secret-scan-ok -- function mock
}));

import { deviceHandlers } from "./devices.js";

const RESERVED_DEVICE_ID = "reserved-gateway-device";

function createContext() {
  return {
    broadcast: vi.fn(),
    closeDeviceConnections: vi.fn(),
    logGateway: { info: vi.fn(), warn: vi.fn() },
  };
}

async function callDeviceHandler(
  method: keyof typeof deviceHandlers,
  params: Record<string, unknown>,
) {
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
        { deviceId: RESERVED_DEVICE_ID, tokens: {}, createdAtMs: 1, approvedAtMs: 1 },
        { deviceId: "browser-device", tokens: {}, createdAtMs: 1, approvedAtMs: 1 },
      ],
    });

    const { respond } = await callDeviceHandler("device.pair.list", {});

    expect(respond).toHaveBeenCalledWith(
      true,
      {
        pending: [],
        paired: [
          expect.objectContaining({ deviceId: RESERVED_DEVICE_ID, reserved: true }),
          expect.objectContaining({ deviceId: "browser-device", reserved: false }),
        ],
      },
      undefined,
    );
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
