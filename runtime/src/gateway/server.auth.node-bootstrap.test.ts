import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { getPairedDevice, type PairedDevice } from "../infra/device-pairing.js";
import { resolvePairingPaths } from "../infra/pairing-files.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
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
});
