import { beforeEach, describe, expect, it, vi } from "vitest";
import { deviceAccessEndedSince, deviceAccessMark } from "../device-access-endings.js";
import { isNodeRoleMethod } from "../method-scopes.js";
import type { PlayerOneAuthService } from "../player-one-auth-service.js";
import { isRoleAuthorizedForMethod } from "../role-policy.js";

const mocks = vi.hoisted(() => ({
  removePairedDevice: vi.fn(),
  removePushRegistrationsForDevices: vi.fn(),
  teardownNodeConnection: vi.fn(),
  peekProcessPlayerOneAuthService: vi.fn<() => PlayerOneAuthService | undefined>(),
  revokeCompanionKeysForDevice: vi.fn<(deviceId: string) => Promise<number>>(),
}));

vi.mock("../../infra/device-pairing.js", () => ({
  removePairedDevice: mocks.removePairedDevice,
}));

vi.mock("../../infra/push-registrations.js", () => ({
  removePushRegistrationsForDevices: mocks.removePushRegistrationsForDevices,
}));

vi.mock("../node-connection-teardown.js", () => ({
  teardownNodeConnection: mocks.teardownNodeConnection,
}));

vi.mock("../player-one-auth-process.js", () => ({
  peekProcessPlayerOneAuthService: mocks.peekProcessPlayerOneAuthService,
  getProcessPlayerOneAuthService: vi.fn(),
  setProcessPlayerOneAuthServiceForTest: vi.fn(),
}));

import { nodeUnpairHandlers } from "./nodes-unpair.js";

const DEVICE_ID = "sidekick-device-1";

function createContext() {
  return {
    closeDeviceConnections: vi.fn(),
    logGateway: { info: vi.fn(), warn: vi.fn() },
    nodeRegistry: { unregister: vi.fn() },
    nodeUnsubscribeAll: vi.fn(),
  };
}

async function callUnpairSelf(params: Record<string, unknown>, client: unknown) {
  const respond = vi.fn();
  const context = createContext();
  await nodeUnpairHandlers["node.unpair.self"]({
    params,
    respond: respond as never,
    context: context as never,
    client: client as never,
    req: { id: "req-1", type: "req", method: "node.unpair.self" },
    isWebchatConnect: () => false,
  });
  return { context, respond };
}

function sidekickClient() {
  return { connId: "conn-1", connect: { device: { id: DEVICE_ID }, role: "node" } };
}

describe("node.unpair.self", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.removePairedDevice.mockResolvedValue({ deviceId: DEVICE_ID });
    mocks.removePushRegistrationsForDevices.mockResolvedValue(0);
    mocks.teardownNodeConnection.mockReturnValue("node-1");
    mocks.revokeCompanionKeysForDevice.mockResolvedValue(1);
    mocks.peekProcessPlayerOneAuthService.mockReturnValue({
      revokeCompanionKeysForDevice: mocks.revokeCompanionKeysForDevice,
    } as unknown as PlayerOneAuthService);
  });

  it("is callable by a node and refused for an operator", () => {
    // The role gate is central rather than in the handler: a node-role method
    // answers a node connection and no other.
    expect(isNodeRoleMethod("node.unpair.self")).toBe(true);
    expect(isRoleAuthorizedForMethod("node", "node.unpair.self")).toBe(true);
    expect(isRoleAuthorizedForMethod("operator", "node.unpair.self")).toBe(false);
  });

  it("removes the calling connection's own device without revoking it and revokes its companion renewal keys", async () => {
    const before = deviceAccessMark();
    const { context, respond } = await callUnpairSelf({}, sidekickClient());

    expect(mocks.removePairedDevice).toHaveBeenCalledWith(DEVICE_ID, undefined, { revoke: false });
    expect(mocks.removePushRegistrationsForDevices).not.toHaveBeenCalled();
    expect(mocks.revokeCompanionKeysForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(deviceAccessEndedSince(before, { deviceId: DEVICE_ID })).toBe(true);
    expect(context.logGateway.info).toHaveBeenCalledWith(expect.stringContaining("companionKeys=1"));
    expect(respond).toHaveBeenCalledWith(true, { deviceId: DEVICE_ID, removed: true, revoked: false }, undefined);
  });

  it("still unpairs cleanly when this process has no auth service", async () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(undefined);

    const { context, respond } = await callUnpairSelf({}, sidekickClient());

    expect(context.logGateway.info).toHaveBeenCalledWith(expect.stringContaining("companionKeys=0"));
    expect(respond).toHaveBeenCalledWith(true, { deviceId: DEVICE_ID, removed: true, revoked: false }, undefined);
  });

  it("drops the node registry entry and closes the socket normally after replying", async () => {
    const { context, respond } = await callUnpairSelf({}, sidekickClient());

    expect(mocks.teardownNodeConnection).toHaveBeenCalledWith(
      expect.objectContaining({ connId: "conn-1", nodeRegistry: context.nodeRegistry }),
    );
    expect(context.closeDeviceConnections).toHaveBeenCalledWith(DEVICE_ID, 1000, "device unpaired");
    // The reply has to reach the wire before the close, or the companion never
    // learns the instance forgot it.
    expect(respond.mock.invocationCallOrder[0]).toBeLessThan(
      context.closeDeviceConnections.mock.invocationCallOrder[0],
    );
  });

  it("still answers, clears push registrations and renewal keys, and closes when the pairing was already gone", async () => {
    mocks.removePairedDevice.mockResolvedValue(null);

    const { context, respond } = await callUnpairSelf({}, sidekickClient());

    expect(mocks.removePushRegistrationsForDevices).toHaveBeenCalledWith([DEVICE_ID]);
    expect(mocks.revokeCompanionKeysForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(respond).toHaveBeenCalledWith(true, { deviceId: DEVICE_ID, removed: false, revoked: false }, undefined);
    expect(context.closeDeviceConnections).toHaveBeenCalledWith(DEVICE_ID, 1000, "device unpaired");
  });

  it("takes no parameters, so it can never name another computer", async () => {
    const { context, respond } = await callUnpairSelf({ deviceId: "someone-elses-device" }, sidekickClient());

    expect(mocks.removePairedDevice).not.toHaveBeenCalled();
    expect(mocks.revokeCompanionKeysForDevice).not.toHaveBeenCalled();
    expect(context.closeDeviceConnections).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "node.unpair.self takes no parameters" }),
    );
  });

  it("refuses a connection with no device identity", async () => {
    const { respond } = await callUnpairSelf({}, { connId: "conn-2", connect: { role: "node" } });

    expect(mocks.removePairedDevice).not.toHaveBeenCalled();
    expect(mocks.revokeCompanionKeysForDevice).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "connection has no device identity" }),
    );
  });
});
