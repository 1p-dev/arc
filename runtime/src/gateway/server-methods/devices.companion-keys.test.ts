import { beforeEach, describe, expect, it, vi } from "vitest";
import { deviceAccessEndedSince, deviceAccessMark } from "../device-access-endings.js";
import type { PlayerOneAuthService } from "../player-one-auth-service.js";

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
  peekProcessPlayerOneAuthService: vi.fn<() => PlayerOneAuthService | undefined>(),
  revokeCompanionKeysForDevice: vi.fn<(deviceId: string) => Promise<number>>(),
  revokeDevice: vi.fn<(deviceId: string) => boolean>(),
  whenSessionsPersisted: vi.fn<() => Promise<void>>(),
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

vi.mock("../player-one-auth-process.js", () => ({
  peekProcessPlayerOneAuthService: mocks.peekProcessPlayerOneAuthService,
  getProcessPlayerOneAuthService: vi.fn(),
  setProcessPlayerOneAuthServiceForTest: vi.fn(),
}));

import { deviceHandlers } from "./devices.js";

const RESERVED_DEVICE_ID = "reserved-gateway-device";
const DEVICE_ID = "sidekick-device-1";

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

function lastInfoLine(context: ReturnType<typeof createContext>): string {
  const calls = context.logGateway.info.mock.calls;
  return String(calls[calls.length - 1]?.[0] ?? "");
}

/**
 * A removed device must not keep the standing authority to mint itself a new
 * connection. The renewal key is persisted and outlives both the session and
 * the process, so nothing else in these handlers would take it away.
 */
describe("device removal and companion renewal keys", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadOrCreateDeviceIdentity.mockReturnValue({ deviceId: RESERVED_DEVICE_ID });
    mocks.revokeCompanionKeysForDevice.mockResolvedValue(1);
    mocks.revokeDevice.mockReturnValue(true);
    mocks.whenSessionsPersisted.mockResolvedValue(undefined);
    mocks.peekProcessPlayerOneAuthService.mockReturnValue({
      revokeCompanionKeysForDevice: mocks.revokeCompanionKeysForDevice,
      revokeDevice: mocks.revokeDevice,
      whenSessionsPersisted: mocks.whenSessionsPersisted,
    } as unknown as PlayerOneAuthService);
    mocks.removePairedDevice.mockResolvedValue({ deviceId: DEVICE_ID });
    mocks.revokeDeviceToken.mockResolvedValue({ role: "node", revokedAtMs: 1_700_000_000_000 });
  });

  it("revokes the renewal key and server-side session when a pairing is removed", async () => {
    const before = deviceAccessMark();
    const { context } = await callDeviceHandler("device.pair.remove", { deviceId: DEVICE_ID });

    expect(mocks.revokeCompanionKeysForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(mocks.revokeDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(mocks.whenSessionsPersisted).toHaveBeenCalledTimes(1);
    expect(deviceAccessEndedSince(before, { deviceId: DEVICE_ID })).toBe(true);
    expect(lastInfoLine(context)).toContain("companionKeys=1");
  });

  it("revokes the renewal key and server-side session even when the removal is not a revocation", async () => {
    // Unpairing is a clean-up rather than an eviction, and the key still goes:
    // a computer that has been forgotten cannot renew its way back in.
    const before = deviceAccessMark();
    const { context } = await callDeviceHandler("device.pair.remove", { deviceId: DEVICE_ID, revoke: false });

    expect(mocks.revokeCompanionKeysForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(mocks.revokeDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(mocks.whenSessionsPersisted).toHaveBeenCalledTimes(1);
    expect(deviceAccessEndedSince(before, { deviceId: DEVICE_ID })).toBe(true);
    expect(lastInfoLine(context)).toContain("revoked=no");
    expect(lastInfoLine(context)).toContain("companionKeys=1");
  });

  it("revokes the renewal key and server-side session when a device token is revoked", async () => {
    const before = deviceAccessMark();
    const { context } = await callDeviceHandler("device.token.revoke", { deviceId: DEVICE_ID, role: "node" });

    expect(mocks.revokeCompanionKeysForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(mocks.revokeDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(mocks.whenSessionsPersisted).toHaveBeenCalledTimes(1);
    expect(deviceAccessEndedSince(before, { deviceId: DEVICE_ID })).toBe(true);
    expect(lastInfoLine(context)).toContain("companionKeys=1");
  });

  it("marks device access ended on forget and forgetStale and closes stale sockets", async () => {
    const beforeForget = deviceAccessMark();
    await callDeviceHandler("device.pair.forget", { deviceId: DEVICE_ID });
    expect(deviceAccessEndedSince(beforeForget, { deviceId: DEVICE_ID })).toBe(true);

    mocks.forgetStaleDevices.mockResolvedValue({ forgotten: ["stale-device-1"] });
    const beforeStale = deviceAccessMark();
    const { context } = await callDeviceHandler("device.pair.forgetStale", {});
    expect(deviceAccessEndedSince(beforeStale, { deviceId: "stale-device-1" })).toBe(true);
    expect(context.closeDeviceConnections).toHaveBeenCalledWith("stale-device-1", 1000, "device unpaired");
  });

  it("leaves the store alone for an unknown device", async () => {
    mocks.removePairedDevice.mockResolvedValue(null);
    mocks.revokeDeviceToken.mockResolvedValue(null);

    await callDeviceHandler("device.pair.remove", { deviceId: "never-paired" });
    await callDeviceHandler("device.token.revoke", { deviceId: "never-paired", role: "node" });

    expect(mocks.revokeCompanionKeysForDevice).not.toHaveBeenCalled();
    expect(mocks.revokeDevice).not.toHaveBeenCalled();
  });

  it("forgets, never revokes, a phone signed in to the platform that removes itself (contract v1.1)", async () => {
    // Revoking would denylist its platform device here for good; signing out of an instance must not.
    const phone = {
      connect: { role: "operator", device: { id: DEVICE_ID } },
      internal: { platformToken: { subject: "person-1", deviceId: "platform-device-1" } },
    };
    const { respond } = await callDeviceHandler("device.pair.remove", { deviceId: DEVICE_ID }, [], phone);

    expect(mocks.removePairedDevice).toHaveBeenCalledWith(DEVICE_ID, undefined, { revoke: false });
    expect(respond).toHaveBeenCalledWith(true, { deviceId: DEVICE_ID, revoked: false }, undefined);

    // The same phone removing another device removes it as anyone would.
    mocks.removePairedDevice.mockResolvedValue({ deviceId: "another-device" });
    await callDeviceHandler("device.pair.remove", { deviceId: "another-device" }, [], phone);
    expect(mocks.removePairedDevice).toHaveBeenLastCalledWith("another-device", undefined, { revoke: true });
  });

  it("still removes the pairing when this process has no auth service", async () => {
    // The peek never constructs one, so a gateway that never started an auth
    // service has no companion key store to clear either.
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(undefined);

    const { context, respond } = await callDeviceHandler("device.pair.remove", { deviceId: DEVICE_ID });

    expect(respond).toHaveBeenCalledWith(true, { deviceId: DEVICE_ID, revoked: true }, undefined);
    expect(lastInfoLine(context)).toContain("companionKeys=0");
  });
});

/**
 * An operator's approval retires a reinstall's old row, and must not take a
 * second computer for one: servers cloned from one image share a machine id
 * (Sidekick plan, decided 2026-11-12).
 */
describe("the operator's approval and the devices connected right now", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadOrCreateDeviceIdentity.mockReturnValue({ deviceId: RESERVED_DEVICE_ID });
    mocks.revokeCompanionKeysForDevice.mockResolvedValue(1);
    mocks.revokeDevice.mockReturnValue(true);
    mocks.whenSessionsPersisted.mockResolvedValue(undefined);
    mocks.peekProcessPlayerOneAuthService.mockReturnValue({
      revokeCompanionKeysForDevice: mocks.revokeCompanionKeysForDevice,
      revokeDevice: mocks.revokeDevice,
      whenSessionsPersisted: mocks.whenSessionsPersisted,
    } as unknown as PlayerOneAuthService);
    mocks.approveDevicePairing.mockResolvedValue({
      status: "approved",
      requestId: "req-1",
      device: { deviceId: "new-device", publicKey: "k", approvedAtMs: 1, createdAtMs: 1 },
      replaced: ["old-device"],
    });
  });

  it("tells the store which devices are connected, so a live clone's row is kept", async () => {
    const before = deviceAccessMark();
    const { context } = await callDeviceHandler("device.pair.approve", { requestId: "req-1" }, ["live-clone"]);

    expect(mocks.approveDevicePairing).toHaveBeenCalledWith(
      "req-1",
      expect.objectContaining({ connectedDeviceIds: new Set(["live-clone"]) }),
    );
    // What it does retire loses its renewal key, server-side session, and sockets.
    expect(mocks.revokeCompanionKeysForDevice).toHaveBeenCalledWith("old-device");
    expect(mocks.revokeDevice).toHaveBeenCalledWith("old-device");
    expect(deviceAccessEndedSince(before, { deviceId: "old-device" })).toBe(true);
    expect(context.closeDeviceConnections).toHaveBeenCalledWith("old-device", 1008, "device replaced");
  });
});
