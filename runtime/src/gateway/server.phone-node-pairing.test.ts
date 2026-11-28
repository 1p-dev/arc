import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import {
  approveDevicePairing,
  getPairedDevice,
  requestDevicePairing,
  rotateDeviceToken,
} from "../infra/device-pairing.js";
import { GATEWAY_CLIENT_MODES } from "../utils/message-channel.js";
import {
  connectOk,
  connectReq,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const PHONE_SCOPES = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];

/** A device paired as a chat client only, holding a node token minted for it (what `device.token.rotate` gives). */
async function pairedChatClient(name: string, clientId: string) {
  const root = process.env.PLAYER_ONE_STATE_DIR ?? process.env.HOME ?? os.tmpdir();
  const identityPath = path.join(root, "test-device-identities", `${name}.json`);
  const identity = loadOrCreateDeviceIdentity(identityPath);
  const request = await requestDevicePairing({
    deviceId: identity.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    role: "operator",
    scopes: PHONE_SCOPES,
    clientId,
    clientMode: GATEWAY_CLIENT_MODES.UI,
    platform: "ios",
    deviceFamily: "iPhone",
  });
  await approveDevicePairing(request.request.requestId);
  const rotated = await rotateDeviceToken({ deviceId: identity.deviceId, role: "node", scopes: [] });
  if (!rotated.ok) {
    throw new Error("no node token");
  }
  return { identityPath, deviceId: identity.deviceId, nodeToken: rotated.entry.token }; // secret-scan-ok: minted by the test
}

async function openWs(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

function connectAsNode(ws: WebSocket, device: { identityPath: string; nodeToken: string }, clientId: string) {
  return connectReq(ws, {
    skipDefaultAuth: true,
    deviceToken: device.nodeToken, // secret-scan-ok: the test's own token
    deviceIdentityPath: device.identityPath,
    role: "node",
    scopes: [],
    client: {
      id: clientId,
      version: "1.0.0",
      platform: "ios",
      deviceFamily: "iPhone",
      mode: GATEWAY_CLIENT_MODES.NODE,
    },
    commands: ["photos.latest", "location.get", "contacts.search", "system.notify"],
  });
}

describe("a Sidekick phone as a node (Sidekick Mobile phase 8)", () => {
  test("a phone paired as a chat client adds the node role by itself and is offered only the phone kinds", async () => {
    const started = await startServerWithClient("secret");
    const phone = await pairedChatClient("phase8-phone", "player-one-ios");
    const other = await pairedChatClient("phase8-other", "node-host");
    let phoneWs: WebSocket | undefined;
    let otherWs: WebSocket | undefined;
    try {
      await connectOk(started.ws);
      phoneWs = await openWs(started.port);
      const res = await connectAsNode(phoneWs, phone, "player-one-ios");
      expect(res.ok).toBe(true);
      const paired = await getPairedDevice(phone.deviceId);
      expect(paired?.roles?.toSorted()).toEqual(["node", "operator"]);

      const list = await rpcReq<{ nodes?: Array<{ nodeId: string; connected?: boolean; commands?: string[] }> }>(
        started.ws,
        "node.list",
        {},
      );
      const node = list.payload?.nodes?.find((entry) => entry.nodeId === phone.deviceId);
      expect(node?.connected).toBe(true);
      expect(node?.commands?.toSorted()).toEqual(["location.get", "photos.latest"]);

      // Any other client asking for a role it was not paired for still waits for a person.
      otherWs = await openWs(started.port);
      const refused = await connectAsNode(otherWs, other, "node-host");
      expect(refused.ok).toBe(false);
      expect(refused.error?.message).toContain("pairing required");
      expect((await getPairedDevice(other.deviceId))?.roles).toEqual(["operator"]);
    } finally {
      phoneWs?.close();
      otherWs?.close();
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });
});
