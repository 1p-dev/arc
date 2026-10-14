/**
 * When was this computer last here?
 *
 * A paired record used to answer only "when was it approved", so an offline row
 * on the Devices page could say nothing about whether the computer had been
 * used yesterday or abandoned in May (operator ruling 2026-09-12). The stamps
 * are written by the handshake and by the socket close, which is why this test
 * drives a real connection rather than calling the store: the store test proves
 * the write, this proves the gateway performs it.
 */
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  type DeviceIdentity,
} from "../infra/device-identity.js";
import {
  approveDevicePairing,
  getPairedDevice,
  requestDevicePairing,
  setPairedDeviceLabel,
} from "../infra/device-pairing.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import {
  connectOk,
  installGatewayTestHooks,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

function resolveDeviceIdentityPath(name: string): string {
  const root = process.env.PLAYER_ONE_STATE_DIR ?? process.env.HOME ?? os.tmpdir();
  return path.join(root, "test-device-identities", `${name}.json`);
}

async function pairOperatorDevice(name: string): Promise<{
  identity: DeviceIdentity;
  identityPath: string;
  deviceToken: string;
}> {
  const identityPath = resolveDeviceIdentityPath(name);
  const identity = loadOrCreateDeviceIdentity(identityPath);
  const request = await requestDevicePairing({
    deviceId: identity.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    role: "operator",
    scopes: ["operator.admin"],
    clientId: GATEWAY_CLIENT_NAMES.TEST,
    clientMode: GATEWAY_CLIENT_MODES.TEST,
  });
  await approveDevicePairing(request.request.requestId);
  const paired = await getPairedDevice(identity.deviceId);
  const deviceToken = paired?.tokens?.operator?.token ?? "";
  expect(deviceToken).toBeTruthy();
  return { identity, identityPath, deviceToken };
}

async function openTrackedWs(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for ws open")), 5_000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return ws;
}

async function waitForRecord(
  deviceId: string,
  predicate: (device: Awaited<ReturnType<typeof getPairedDevice>>) => boolean,
): Promise<Awaited<ReturnType<typeof getPairedDevice>>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const device = await getPairedDevice(deviceId);
    if (predicate(device)) {
      return device;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return await getPairedDevice(deviceId);
}

describe("device last-seen stamps over a real connection", () => {
  test("a completed handshake stamps the connect, and the close stamps the disconnect", async () => {
    const { identity, identityPath, deviceToken } = await pairOperatorDevice("last-seen-device");
    // A label the operator set earlier must survive a connect: the stamp is a
    // patch on the record, not a rewrite of it.
    await setPairedDeviceLabel(identity.deviceId, "Studio PC");

    const before = await getPairedDevice(identity.deviceId);
    expect(before?.lastConnectedAtMs).toBeUndefined();

    const { server, ws, port } = await startServerWithClient("secret");
    // The helper's own client is not the device under test; the stamps have to
    // come from a connection that carries this device identity.
    ws.close();
    const deviceWs = await openTrackedWs(port);
    try {
      await connectOk(deviceWs, {
        skipDefaultAuth: true,
        deviceToken,
        deviceIdentityPath: identityPath,
        scopes: ["operator.admin"],
      });

      const connected = await waitForRecord(
        identity.deviceId,
        (device) => typeof device?.lastConnectedAtMs === "number",
      );
      expect(connected?.lastConnectedAtMs).toBeGreaterThan(0);
      expect(connected?.lastDisconnectedAtMs).toBeUndefined();
      expect(connected?.label).toBe("Studio PC");

      deviceWs.close();
      const disconnected = await waitForRecord(
        identity.deviceId,
        (device) => typeof device?.lastDisconnectedAtMs === "number",
      );
      expect(disconnected?.lastDisconnectedAtMs).toBeGreaterThanOrEqual(disconnected?.lastConnectedAtMs ?? 0);
    } finally {
      deviceWs.close();
      await server.close();
    }
  });
});
