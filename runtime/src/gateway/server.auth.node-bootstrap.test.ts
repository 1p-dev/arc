import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { getPairedDevice, isDeviceRevoked, type PairedDevice } from "../infra/device-pairing.js";
import { resolvePairingPaths } from "../infra/pairing-files.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { setProcessPlayerOneAuthServiceForTest } from "./player-one-auth-process.js";
import { createPlayerOneAuthService, type PlayerOneAuthService } from "./player-one-auth-service.js";
import {
  connectReq,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

// Sidekick signs in with the user's ordinary Player One credentials and asks for a
// node-role bootstrap, so the desktop companion pairs as a node without a
// second credential issuer and without ever holding an operator token.
// private-repo/1p/plans/sidekick/PLAN.md sections 4 and 5.

const SEED_USERNAME = "admin";
const SEED_PASSWORD = "sidekick-bootstrap-password";

const OPERATOR_SCOPES = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];

async function createAuthService(): Promise<PlayerOneAuthService> {
  // No `bootstrapIssuer` override: this must go through the real device
  // bootstrap store, which is what the gateway reads back when redeeming.
  return await createPlayerOneAuthService({
    seedUsername: SEED_USERNAME,
    seedPassword: SEED_PASSWORD,
    gatewayUrl: "wss://gateway.example.test",
  });
}

function identityPathFor(name: string): string {
  const root = process.env.PLAYER_ONE_STATE_DIR ?? process.env.HOME ?? os.tmpdir();
  return path.join(root, "test-device-identities", `${name}.json`);
}

async function clearPairedApprovalBaseline(deviceId: string) {
  const { pairedPath } = resolvePairingPaths(undefined, "devices");
  const pairedByDeviceId = JSON.parse(await readFile(pairedPath, "utf8")) as Record<string, PairedDevice>;
  const device = pairedByDeviceId[deviceId];
  expect(device).toBeDefined();
  if (!device) {
    throw new Error(`expected a paired record for ${deviceId}`);
  }
  delete device.scopes;
  delete device.approvedScopes;
  await writeFile(pairedPath, JSON.stringify(pairedByDeviceId, null, 2));
}

async function openWs(port: number): Promise<WebSocket> {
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

const NODE_CLIENT = {
  id: GATEWAY_CLIENT_NAMES.NODE_HOST,
  displayName: "Frank's PC",
  version: "1.0.0",
  platform: "win32",
  mode: GATEWAY_CLIENT_MODES.NODE,
};

describe("node-role bootstrap from a Player One login", () => {
  test("pairs a node host as node-only and refuses the operator surface", async () => {
    const service = await createAuthService();
    const started = await startServerWithClient("secret");
    const identityPath = identityPathFor("sidekick-node");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    let ws: WebSocket | undefined;
    let reconnected: WebSocket | undefined;

    try {
      const bootstrapToken = await service.issueBootstrapToken("node");
      expect(typeof bootstrapToken).toBe("string");

      ws = await openWs(started.port);
      const connected = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: bootstrapToken ?? "",
        role: "node",
        scopes: [],
        commands: ["system.run"],
        client: NODE_CLIENT,
        deviceIdentityPath: identityPath,
      });
      expect(
        connected.ok,
        `node connect refused: ${connected.error?.code ?? "?"}: ${connected.error?.message ?? "(no message)"}`,
      ).toBe(true);

      // Auto-approved on the strength of the bootstrap token, as a node, with a
      // node token and nothing operator-shaped anywhere on the record.
      const paired = await getPairedDevice(identity.deviceId);
      expect(paired?.roles ?? (paired?.role ? [paired.role] : [])).toEqual(["node"]);
      expect(paired?.tokens?.node?.scopes ?? []).toEqual([]);
      expect(paired?.tokens?.operator).toBeUndefined();
      expect(paired?.approvedScopes ?? []).toEqual([]);
      const nodeDeviceToken = paired?.tokens?.node?.token ?? "";
      expect(nodeDeviceToken.length).toBeGreaterThan(0);

      // A node pairs with no scopes at all, so `mergeScopes` stores `undefined`
      // rather than `[]` on the pairing record. `scopesWithinApprovedDeviceBaseline`
      // reads that absent baseline as an empty one for a non-operator role, so
      // the handshake hands the companion the node token it just minted.
      const auth = (connected.payload as { auth?: { deviceToken?: string; role?: string; scopes?: string[] } }).auth;
      expect(auth?.deviceToken).toBe(nodeDeviceToken);
      expect(auth?.role).toBe("node");
      expect(auth?.scopes ?? []).toEqual([]);

      // The live node connection cannot reach the operator surface.
      const listedSessions = await rpcReq(ws, "sessions.list", {});
      expect(listedSessions.ok).toBe(false);
      expect(listedSessions.error?.message).toBe("unauthorized role: node");

      // And the same token is a persistable credential: the companion
      // reconnects on it alone, with no second single-use bootstrap.
      reconnected = await openWs(started.port);
      const reconnectedOk = await connectReq(reconnected, {
        skipDefaultAuth: true,
        deviceToken: nodeDeviceToken,
        role: "node",
        scopes: [],
        commands: ["system.run"],
        client: NODE_CLIENT,
        deviceIdentityPath: identityPath,
      });
      expect(
        reconnectedOk.ok,
        `node reconnect refused: ${reconnectedOk.error?.code ?? "?"}: ${(reconnectedOk.error?.details as { authReason?: string } | undefined)?.authReason ?? "(no reason)"}`,
      ).toBe(true);

      // Reconnecting on a node device token buys no operator surface either.
      const listedAfterReconnect = await rpcReq(reconnected, "sessions.list", {});
      expect(listedAfterReconnect.ok).toBe(false);
      expect(listedAfterReconnect.error?.message).toBe("unauthorized role: node");
    } finally {
      ws?.close();
      reconnected?.close();
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });

  test("refuses a node bootstrap presented on an operator connect, and still pairs an operator one", async () => {
    const service = await createAuthService();
    const started = await startServerWithClient("secret");
    let ws: WebSocket | undefined;
    let operatorWs: WebSocket | undefined;

    try {
      const nodeToken = await service.issueBootstrapToken("node");
      ws = await openWs(started.port);
      const refused = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: nodeToken ?? "",
        role: "operator",
        scopes: OPERATOR_SCOPES,
        client: {
          id: GATEWAY_CLIENT_NAMES.TEST,
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.TEST,
        },
        deviceIdentityPath: identityPathFor("sidekick-node-as-operator"),
      });
      expect(refused.ok).toBe(false);
      expect((refused.error?.details as { authReason?: string } | undefined)?.authReason).toBe(
        "bootstrap_token_invalid",
      );

      // The operator profile is unchanged: the same login still mints a
      // bootstrap an operator connect redeems.
      const operatorToken = await service.issueBootstrapToken("operator");
      const operatorIdentityPath = identityPathFor("sidekick-operator");
      const operatorIdentity = loadOrCreateDeviceIdentity(operatorIdentityPath);
      operatorWs = await openWs(started.port);
      const operatorConnected = await connectReq(operatorWs, {
        skipDefaultAuth: true,
        bootstrapToken: operatorToken ?? "",
        role: "operator",
        scopes: OPERATOR_SCOPES,
        client: {
          id: GATEWAY_CLIENT_NAMES.TEST,
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.TEST,
        },
        deviceIdentityPath: operatorIdentityPath,
      });
      expect(
        operatorConnected.ok,
        `operator connect refused: ${operatorConnected.error?.code ?? "?"}: ${operatorConnected.error?.message ?? "(no message)"}`,
      ).toBe(true);
      const operatorPaired = await getPairedDevice(operatorIdentity.deviceId);
      expect(operatorPaired?.roles ?? (operatorPaired?.role ? [operatorPaired.role] : [])).toEqual(["operator"]);
    } finally {
      ws?.close();
      operatorWs?.close();
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });

  test("still refuses an operator device whose approved scope baseline is missing", async () => {
    // The node fix reads an absent baseline as an empty one only for a role
    // that pairs without scopes. An operator always pairs with at least one
    // `operator.*` scope, so a record with no baseline is truncated or tampered
    // and stays fail-closed: the device token it holds is refused.
    const service = await createAuthService();
    const started = await startServerWithClient("secret");
    const identityPath = identityPathFor("sidekick-operator-no-baseline");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    let ws: WebSocket | undefined;
    let reconnected: WebSocket | undefined;

    try {
      const bootstrapToken = await service.issueBootstrapToken("operator");
      ws = await openWs(started.port);
      const connected = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: bootstrapToken ?? "",
        role: "operator",
        scopes: OPERATOR_SCOPES,
        client: {
          id: GATEWAY_CLIENT_NAMES.TEST,
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.TEST,
        },
        deviceIdentityPath: identityPath,
      });
      expect(
        connected.ok,
        `operator connect refused: ${connected.error?.code ?? "?"}: ${connected.error?.message ?? "(no message)"}`,
      ).toBe(true);
      const paired = await getPairedDevice(identity.deviceId);
      const operatorDeviceToken = paired?.tokens?.operator?.token ?? "";
      expect(operatorDeviceToken.length).toBeGreaterThan(0);

      await clearPairedApprovalBaseline(identity.deviceId);

      reconnected = await openWs(started.port);
      const refused = await connectReq(reconnected, {
        skipDefaultAuth: true,
        deviceToken: operatorDeviceToken,
        role: "operator",
        scopes: OPERATOR_SCOPES,
        client: {
          id: GATEWAY_CLIENT_NAMES.TEST,
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.TEST,
        },
        deviceIdentityPath: identityPath,
      });
      expect(refused.ok).toBe(false);
      expect((refused.error?.details as { authReason?: string } | undefined)?.authReason).toBe("device_token_mismatch");
    } finally {
      ws?.close();
      reconnected?.close();
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });

  // Servers cloned from one image share /etc/machine-id, so two live
  // computers can name one machine. A device connected right now is a clone,
  // not a reinstall, and the automatic approval keeps its row; one whose
  // device has gone is retired, but forgotten rather than denylisted, so a
  // clone that was only rebooting signs in again and pairs afresh (Sidekick
  // plan, decided 2026-11-12).
  test("keeps a connected clone's pairing when another server with its machine id signs in", async () => {
    const service = await createAuthService();
    setProcessPlayerOneAuthServiceForTest(service);
    const started = await startServerWithClient("secret");
    const machineId = "c".repeat(64);
    const sockets: WebSocket[] = [];

    const signInServer = async (name: string) => {
      const identityPath = identityPathFor(name);
      const identity = loadOrCreateDeviceIdentity(identityPath);
      const ws = await openWs(started.port);
      sockets.push(ws);
      const connected = await connectReq(ws, {
        skipDefaultAuth: true,
        bootstrapToken: (await service.issueBootstrapToken("node")) ?? "",
        role: "node",
        scopes: [],
        commands: ["shell.run"],
        client: { ...NODE_CLIENT, displayName: "web-01", platform: "linux", machineId },
        deviceIdentityPath: identityPath,
      });
      expect(connected.ok, `${name} refused: ${connected.error?.message ?? "(no message)"}`).toBe(true);
      return { ws, deviceId: identity.deviceId };
    };

    try {
      const first = await signInServer("clone-first");
      const second = await signInServer("clone-second");
      expect(first.deviceId).not.toBe(second.deviceId);
      await expect(getPairedDevice(first.deviceId)).resolves.not.toBeNull();
      await expect(isDeviceRevoked(first.deviceId)).resolves.toBe(false);
      expect(first.ws.readyState).toBe(WebSocket.OPEN);
      // The renewal key a browser sign-in left with the first server.
      const firstKey = await service.issueCompanionKey({ userId: "seed-user", deviceId: first.deviceId });
      expect(firstKey).toBeTruthy();
      await expect(service.redeemCompanionKey(firstKey ?? "")).resolves.not.toBeNull();

      // The first goes away, and a new key signs in from the same machine:
      // that is a reinstall as far as the gateway can tell, and the row that
      // went away is retired.
      first.ws.close();
      const deadline = Date.now() + 5_000;
      // The gateway stamps the disconnect after it drops the socket from its
      // connection table, so the stamp says the first is no longer connected.
      while ((await getPairedDevice(first.deviceId))?.lastDisconnectedAtMs === undefined) {
        expect(Date.now(), "the first clone's disconnect was never recorded").toBeLessThan(deadline);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const reinstall = await signInServer("clone-reinstall");
      await expect(getPairedDevice(first.deviceId)).resolves.toBeNull();
      // Forgotten, not denylisted: the device id can pair again.
      await expect(isDeviceRevoked(first.deviceId)).resolves.toBe(false);
      // Its renewal key went with the row, as it does when an operator approves.
      await expect(service.redeemCompanionKey(firstKey ?? "")).resolves.toBeNull();
      // The second is still connected, so it is still a computer of its own.
      await expect(getPairedDevice(second.deviceId)).resolves.not.toBeNull();
      await expect(isDeviceRevoked(second.deviceId)).resolves.toBe(false);
      await expect(getPairedDevice(reinstall.deviceId)).resolves.not.toBeNull();

      // The clone that was only rebooting signs in again and is paired afresh,
      // and the two live computers keep their rows beside it.
      const rebooted = await signInServer("clone-first");
      expect(rebooted.deviceId).toBe(first.deviceId);
      await expect(getPairedDevice(first.deviceId)).resolves.not.toBeNull();
      await expect(getPairedDevice(second.deviceId)).resolves.not.toBeNull();
      await expect(getPairedDevice(reinstall.deviceId)).resolves.not.toBeNull();
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
      for (const socket of sockets) {
        socket.close();
      }
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });

  test("records signInMethod, bounded clientVersion and derived surface across initial pair, device-token reconnect, disconnect and re-sign-in", async () => {
    const service = await createAuthService();
    setProcessPlayerOneAuthServiceForTest(service);
    const started = await startServerWithClient("secret");
    const extPath = identityPathFor("browser-ext-prov");
    const extId = loadOrCreateDeviceIdentity(extPath);
    const deskPath = identityPathFor("desktop-prov");
    const deskId = loadOrCreateDeviceIdentity(deskPath);
    const sockets: WebSocket[] = [];

    try {
      // 1. Browser extension initial connect with extension-address bootstrap token and dirty version string.
      const initialToken = await service.issueBootstrapToken("node", extId.deviceId, {
        userId: "seed-user",
        signInMethod: "extension-address",
      });
      const ws1 = await openWs(started.port);
      sockets.push(ws1);
      const res1 = await connectReq(ws1, {
        skipDefaultAuth: true,
        bootstrapToken: initialToken ?? "", // secret-scan-ok: test bootstrap token
        role: "node",
        scopes: [],
        caps: ["sidekick.surface:browser", "sidekick.mode:off"],
        commands: ["browser.proxy"],
        client: {
          ...NODE_CLIENT,
          displayName: "Brave on Windows",
          deviceFamily: "browser",
          version: `1.0.9\u202E\u0000\n ${"x".repeat(80)}`,
        },
        deviceIdentityPath: extPath,
      });
      expect(res1.ok).toBe(true);
      const paired1 = await getPairedDevice(extId.deviceId);
      expect(paired1?.signInMethod).toBe("extension-address");
      expect(paired1?.surface).toBe("browser");
      expect(paired1?.clientVersion).toHaveLength(64);
      expect(paired1?.clientVersion?.startsWith("1.0.9 xxx")).toBe(true);
      const deviceToken = paired1?.tokens?.node?.token ?? ""; // secret-scan-ok: test device token
      expect(deviceToken).toBeTruthy();

      ws1.close();
      // 2. Upgraded extension reconnects with its existing deviceToken: version updates, signInMethod stays.
      const ws2 = await openWs(started.port);
      sockets.push(ws2);
      const res2 = await connectReq(ws2, {
        skipDefaultAuth: true,
        deviceToken,
        role: "node",
        scopes: [],
        caps: ["sidekick.surface:browser", "sidekick.mode:off"],
        commands: ["browser.proxy"],
        client: {
          ...NODE_CLIENT,
          displayName: "Brave on Windows",
          deviceFamily: "browser",
          version: "1.1.0",
        },
        deviceIdentityPath: extPath,
      });
      expect(res2.ok).toBe(true);
      const paired2 = await getPairedDevice(extId.deviceId);
      expect(paired2?.signInMethod).toBe("extension-address");
      expect(paired2?.surface).toBe("browser");
      expect(paired2?.clientVersion).toBe("1.1.0");

      ws2.close();
      // 3. Re-signing in with a fresh extension-page bootstrap token updates signInMethod on the same paired device.
      const refreshToken = await service.issueBootstrapToken("node", extId.deviceId, {
        userId: "seed-user",
        signInMethod: "extension-page",
      });
      const ws3 = await openWs(started.port);
      sockets.push(ws3);
      const res3 = await connectReq(ws3, {
        skipDefaultAuth: true,
        bootstrapToken: refreshToken ?? "", // secret-scan-ok: test bootstrap token
        role: "node",
        scopes: [],
        caps: ["sidekick.surface:browser", "sidekick.mode:off"],
        commands: ["browser.proxy"],
        client: {
          ...NODE_CLIENT,
          displayName: "Brave on Windows",
          deviceFamily: "browser",
          version: "1.1.0",
        },
        deviceIdentityPath: extPath,
      });
      expect(res3.ok).toBe(true);
      const paired3 = await getPairedDevice(extId.deviceId);
      expect(paired3?.signInMethod).toBe("extension-page");
      expect(paired3?.surface).toBe("browser");
      expect(paired3?.clientVersion).toBe("1.1.0");

      // 4. Desktop node records surface "computer" and keeps version & surface after disconnect.
      const deskToken = await service.issueBootstrapToken("node", deskId.deviceId, {
        userId: "seed-user",
        signInMethod: "loopback",
      });
      const wsDesk = await openWs(started.port);
      sockets.push(wsDesk);
      const resDesk = await connectReq(wsDesk, {
        skipDefaultAuth: true,
        bootstrapToken: deskToken ?? "",
        role: "node",
        scopes: [],
        commands: ["shell.run"],
        client: {
          ...NODE_CLIENT,
          displayName: "Studio PC",
          deviceFamily: "desktop",
          version: "1.4.3",
        },
        deviceIdentityPath: deskPath,
      });
      expect(resDesk.ok).toBe(true);
      wsDesk.close();
      const deadline = Date.now() + 5_000;
      while ((await getPairedDevice(deskId.deviceId))?.lastDisconnectedAtMs === undefined) {
        expect(Date.now()).toBeLessThan(deadline);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const deskAfter = await getPairedDevice(deskId.deviceId);
      expect(deskAfter?.signInMethod).toBe("loopback");
      expect(deskAfter?.surface).toBe("computer");
      expect(deskAfter?.clientVersion).toBe("1.4.3");
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
      for (const socket of sockets) {
        socket.close();
      }
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });
});
