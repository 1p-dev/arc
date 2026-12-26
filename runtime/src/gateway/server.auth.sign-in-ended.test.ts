import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { getPairedDevice } from "../infra/device-pairing.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { getProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import {
  connectReq,
  installGatewayTestHooks,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const NODE_CLIENT = {
  id: GATEWAY_CLIENT_NAMES.NODE_HOST,
  displayName: "Ann's PC",
  version: "1.0.0",
  platform: "win32",
  mode: GATEWAY_CLIENT_MODES.NODE,
};

async function openWs(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

test("a removed user's computer is disconnected and its device token no longer connects", async () => {
  const started = await startServerWithClient("secret");
  const identityPath = path.join(process.env.PLAYER_ONE_STATE_DIR ?? os.tmpdir(), "test-device-identities", "ann.json");
  const { deviceId } = loadOrCreateDeviceIdentity(identityPath);
  const node = {
    skipDefaultAuth: true,
    role: "node",
    scopes: [],
    client: NODE_CLIENT,
    deviceIdentityPath: identityPath,
  };
  const sockets: WebSocket[] = [];
  try {
    const service = await getProcessPlayerOneAuthService();
    const ann = await service.createUser("ann", "ann-password", "user");
    const bootstrapToken = await service.issueBootstrapToken("node", undefined, { userId: ann!.id });
    const ws = await openWs(started.port);
    sockets.push(ws);
    const connected = await connectReq(ws, { ...node, bootstrapToken: bootstrapToken! }); // secret-scan-ok: minted at runtime
    expect(connected.ok, connected.error?.message).toBe(true);
    const paired = await getPairedDevice(deviceId);
    expect(paired?.signedInUserId).toBe(ann!.id);

    const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
    expect(service.deleteUser(ann!.id)).toBe(true);
    expect(await service.whenAccessEnded(ann!.id)).toBe(true);
    expect(await closed).toBe(1008);

    const again = await openWs(started.port);
    sockets.push(again);
    const refused = await connectReq(again, { ...node, deviceToken: paired!.tokens!.node.token }); // secret-scan-ok: minted at runtime
    expect(refused.ok).toBe(false);
  } finally {
    for (const ws of sockets) {
      ws.close();
    }
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
  }
});
