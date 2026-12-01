import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import { approveDevicePairing, getPairedDevice, requestDevicePairing } from "../infra/device-pairing.js";
import { GATEWAY_CLIENT_MODES } from "../utils/message-channel.js";
import { setProcessPlatformTokenVerifier } from "./platform-token-process.js";
import type { PlatformTokenClaims, PlatformTokenVerdict } from "./platform-token.js";
import { connectReq, trackConnectChallengeNonce } from "./test-helpers.js";

/**
 * A phone signed in to the platform, for the gateway's tests of instance tokens through the real handshake
 * (`server.platform-token*.test.ts`): a stand-in check answers per token from `verdicts`.
 */

export const PHONE_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.pairing",
];
export const PHONE_CLIENT = {
  id: "player-one-ios",
  version: "1.0.0",
  platform: "ios",
  deviceFamily: "iPhone",
  mode: GATEWAY_CLIENT_MODES.UI,
};

export function claims(change: Partial<PlatformTokenClaims> = {}): PlatformTokenClaims {
  return {
    subject: "person-1",
    deviceId: "platform-device-1",
    appRole: "admin",
    email: "sam@example.com",
    name: "Sam",
    expiresAtMs: Date.now() + 300_000,
    ...change,
  };
}

export const verdicts = new Map<string, PlatformTokenVerdict>();
export function hosted(): void {
  setProcessPlatformTokenVerifier({
    verifyPlatformToken: async (token) =>
      verdicts.get(token) ?? { ok: false, reason: "invalid", detail: "not a token this test minted" },
  });
}

export function identityPath(name: string): string {
  const root = process.env.PLAYER_ONE_STATE_DIR ?? process.env.HOME ?? os.tmpdir();
  return path.join(root, "test-device-identities", `${name}.json`);
}

export async function openWs(port: number, headers?: Record<string, string>): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, headers ? { headers } : undefined);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

export function connectPhone(
  ws: WebSocket,
  name: string,
  auth: { platformToken?: string; deviceToken?: string; token?: string },
  role = "operator",
) {
  return connectReq(ws, {
    skipDefaultAuth: true,
    ...auth,
    deviceIdentityPath: identityPath(name),
    role,
    scopes: role === "operator" ? PHONE_SCOPES : [],
    client: role === "operator" ? PHONE_CLIENT : { ...PHONE_CLIENT, mode: GATEWAY_CLIENT_MODES.NODE },
  });
}

/** A phone paired the old way (a device-code sign-in): its record, and the device token that opens a connection. */
export async function pairOldWay(name: string) {
  const identity = loadOrCreateDeviceIdentity(identityPath(name));
  const request = await requestDevicePairing({
    deviceId: identity.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    role: "operator",
    scopes: PHONE_SCOPES,
    clientId: PHONE_CLIENT.id,
    clientMode: PHONE_CLIENT.mode,
    platform: PHONE_CLIENT.platform,
    deviceFamily: PHONE_CLIENT.deviceFamily,
  });
  await approveDevicePairing(request.request.requestId);
  const deviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.token ?? "";
  return { identity, deviceToken };
}

export function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
}
