import path from "node:path";
import { PLAYER_ONE_STATE_DIR_ENV } from "../canon/env-names.js";
import { resolveStateDir } from "../config/paths.js";
import { loadDeviceAuthToken } from "./device-auth-store.js";
import { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem, type DeviceIdentity } from "./device-identity.js";
import { reconcileReservedDevicePairing, type ReconcileReservedDevicePairingResult } from "./device-pairing.js";

export const PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME = "Player One Internal Network";
export const CANONICAL_GATEWAY_DEVICE_ROLE = "operator";
export const CANONICAL_GATEWAY_DEVICE_SCOPES = ["operator.admin", "operator.approvals", "operator.pairing"] as const;

function readCachedCredential(params: Parameters<typeof loadDeviceAuthToken>[0]) {
  return loadDeviceAuthToken(params); // secret-scan-ok -- local credential lookup
}

export function resolveCanonicalGatewayDeviceIdentity(stateDir = resolveStateDir()): DeviceIdentity {
  return loadOrCreateDeviceIdentity(path.join(stateDir, "identity", "device.json"));
}

export function isCanonicalGatewayDeviceId(deviceId: string, stateDir?: string): boolean {
  return deviceId.trim() === resolveCanonicalGatewayDeviceIdentity(stateDir).deviceId;
}

/**
 * Ensure the runtime's own persistent identity is paired before plugins or
 * WebSocket clients can use it. This is deliberately an idempotent boot
 * reconciliation, so both fresh tenants and upgraded tenants are repaired.
 */
export async function ensureCanonicalGatewayDevicePairing(
  options: {
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ReconcileReservedDevicePairingResult> {
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? resolveStateDir(env);
  const identity = resolveCanonicalGatewayDeviceIdentity(stateDir);
  // Internal construction pins the resolved state dir under the PLAYER_ONE spelling:
  // the legacy spelling here made the canon's own read fire the [deprecated-env]
  // notice on every boot of a clean host, and consumed the once-per-name dedup
  // slot a genuine host-set legacy pin needed (R1/D1, 2026-09-02).
  const stateEnv: NodeJS.ProcessEnv = { ...env, [PLAYER_ONE_STATE_DIR_ENV.easy]: stateDir };
  const lookupParams = {
    deviceId: identity.deviceId,
    role: CANONICAL_GATEWAY_DEVICE_ROLE,
    env: stateEnv,
  };
  const cachedCredential = readCachedCredential(lookupParams); // secret-scan-ok
  return await reconcileReservedDevicePairing({
    deviceId: identity.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
    clientId: "gateway-client",
    clientMode: "backend",
    role: CANONICAL_GATEWAY_DEVICE_ROLE,
    scopes: [...CANONICAL_GATEWAY_DEVICE_SCOPES],
    cachedToken: cachedCredential?.token, // secret-scan-ok -- existing local credential
    baseDir: stateDir,
  });
}
