import { getPublicKeyAsync, signAsync, utils } from "@noble/ed25519";
import { LEGACY_UI_DEVICE_AUTH_STORAGE_KEY } from "../../../runtime/src/canon/legacy-names.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type StoredIdentity = {
  version: 1;
  deviceId: string;
  publicKey: string;
  privateKey: string;
  createdAtMs: number;
};

export type DeviceIdentity = {
  deviceId: string;
  publicKey: string;
  privateKey: string;
};

// ---------------------------------------------------------------------------
// Base64url helpers
// ---------------------------------------------------------------------------

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Uint8Array {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ---------------------------------------------------------------------------
// Key management
// ---------------------------------------------------------------------------

const IDENTITY_STORAGE_KEY = "agency-device-identity-v1";

async function fingerprintPublicKey(publicKey: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", publicKey.slice().buffer);
  return bytesToHex(new Uint8Array(hash));
}

async function generateIdentity(): Promise<DeviceIdentity> {
  const privateKey = utils.randomSecretKey();
  const publicKey = await getPublicKeyAsync(privateKey);
  const deviceId = await fingerprintPublicKey(publicKey);
  return {
    deviceId,
    publicKey: base64UrlEncode(publicKey),
    privateKey: base64UrlEncode(privateKey),
  };
}

export async function loadOrCreateDeviceIdentity(): Promise<DeviceIdentity> {
  try {
    const raw = localStorage.getItem(IDENTITY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredIdentity;
      if (
        parsed?.version === 1 &&
        typeof parsed.deviceId === "string" &&
        typeof parsed.publicKey === "string" &&
        typeof parsed.privateKey === "string"
      ) {
        // Re-derive deviceId from public key to ensure consistency
        const derivedId = await fingerprintPublicKey(base64UrlDecode(parsed.publicKey));
        if (derivedId !== parsed.deviceId) {
          const updated: StoredIdentity = { ...parsed, deviceId: derivedId };
          localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(updated));
          return { deviceId: derivedId, publicKey: parsed.publicKey, privateKey: parsed.privateKey };
        }
        return { deviceId: parsed.deviceId, publicKey: parsed.publicKey, privateKey: parsed.privateKey };
      }
    }
  } catch {
    // fall through to regenerate
  }

  const identity = await generateIdentity();
  const stored: StoredIdentity = {
    version: 1,
    deviceId: identity.deviceId,
    publicKey: identity.publicKey,
    privateKey: identity.privateKey,
    createdAtMs: Date.now(),
  };
  localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(stored));
  return identity;
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

export async function signDevicePayload(
  privateKeyBase64Url: string,
  payload: string,
): Promise<string> {
  const key = base64UrlDecode(privateKeyBase64Url);
  const data = new TextEncoder().encode(payload);
  const sig = await signAsync(data, key);
  return base64UrlEncode(sig);
}

/**
 * Build the pipe-delimited payload string that the runtime expects
 * to be signed by the device's private key.
 *
 * Must match `buildDeviceAuthPayload` in player-one/src/gateway/device-auth.ts.
 */
export function buildDeviceAuthPayload(params: {
  deviceId: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: string[];
  signedAtMs: number;
  token: string | null;
  nonce: string;
}): string {
  const scopes = params.scopes.join(",");
  const token = params.token ?? "";
  return [
    "v2",
    params.deviceId,
    params.clientId,
    params.clientMode,
    params.role,
    scopes,
    String(params.signedAtMs),
    token,
    params.nonce,
  ].join("|");
}

// ---------------------------------------------------------------------------
// Device token storage (tokens issued by the runtime after pairing)
// ---------------------------------------------------------------------------

// Renamed from the legacy "agency-device-auth-v1" so device tokens stored before
// per-device auth shipped are ignored (a stale token would otherwise be tried
// first and fail). Existing browsers fall straight through to the bootstrap
// token and re-pair on next load, no cache clear needed.
export const TOKEN_STORAGE_KEY = "player-one-device-auth";

/**
 * The token an older build stored under its own name for this key
 * (LEGACY_UI_DEVICE_AUTH_STORAGE_KEY, operator ruling 45), moved under the
 * current one the first time it is read and deleted there. Here rather than in
 * lib/legacy-browser-storage.ts because the gateway can ask for its token
 * before the app has rendered anything. A token already under the new name
 * wins: it is the newer of the two. Best effort, as every access here is.
 */
function adoptLegacyTokenStore(): void {
  try {
    const legacy = localStorage.getItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY);
    if (legacy === null) return;
    if (localStorage.getItem(TOKEN_STORAGE_KEY) === null) localStorage.setItem(TOKEN_STORAGE_KEY, legacy);
    localStorage.removeItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY);
  } catch {
    // Storage full or blocked: the old key stays for the next read.
  }
}

interface DeviceTokenStore {
  version: 1;
  deviceId: string;
  token: string;
  role: string;
  scopes: string[];
  updatedAtMs: number;
}

export function loadDeviceToken(deviceId: string): string | null {
  adoptLegacyTokenStore();
  try {
    const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return null;
    const store = JSON.parse(raw) as DeviceTokenStore;
    if (store?.version === 1 && store.deviceId === deviceId && typeof store.token === "string") {
      return store.token;
    }
  } catch {
    // ignore
  }
  return null;
}

/** The device this browser is now, or null when it has no identity: one was never made, or its device was removed. */
export function storedDeviceId(): string | null {
  try {
    const { deviceId } = JSON.parse(localStorage.getItem(IDENTITY_STORAGE_KEY) ?? "{}") as Partial<StoredIdentity>;
    return typeof deviceId === "string" && deviceId ? deviceId : null;
  } catch {
    return null;
  }
}

/**
 * Synchronous check for whether this browser already holds a v1 device identity
 * and a matching per-device gateway token in localStorage. Used at module load
 * to decide if the WebSocket can open immediately in parallel with the auth
 * session refresh instead of waiting for a fresh bootstrap token.
 */
export function hasStoredDeviceToken(): boolean {
  try {
    const raw = localStorage.getItem(IDENTITY_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Partial<StoredIdentity>;
    if (
      parsed?.version !== 1 ||
      typeof parsed.deviceId !== "string" ||
      parsed.deviceId.trim().length === 0 ||
      typeof parsed.publicKey !== "string" ||
      parsed.publicKey.trim().length === 0 ||
      typeof parsed.privateKey !== "string" ||
      parsed.privateKey.trim().length === 0
    ) {
      return false;
    }
    const storedToken = loadDeviceToken(parsed.deviceId); // secret-scan-ok: reads localStorage token
    return typeof storedToken === "string" && storedToken.trim().length > 0;
  } catch {
    return false;
  }
}

export function saveDeviceTokenStore(params: {
  deviceId: string;
  token: string;
  role: string;
  scopes: string[];
}): void {
  const store: DeviceTokenStore = {
    version: 1,
    deviceId: params.deviceId,
    token: params.token,
    role: params.role,
    scopes: params.scopes,
    updatedAtMs: Date.now(),
  };
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // best-effort
  }
}

/**
 * Remove the stored device token unconditionally. Called on logout so signing
 * out genuinely de-authorises this browser (it must re-pair via a fresh
 * bootstrap token on next login) -- important on shared machines.
 */
export function clearAllDeviceTokens(): void {
  // Under the old name too: a token never read since the upgrade is still a
  // token, and signing out must leave none behind.
  for (const key of [TOKEN_STORAGE_KEY, LEGACY_UI_DEVICE_AUTH_STORAGE_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch {
      // best-effort
    }
  }
}

/**
 * Remove the stored device identity (keypair). Called when the runtime reports
 * this browser was revoked: regenerating the identity yields a NEW deviceId that
 * is not on the runtime's revoked denylist, so the next login pairs cleanly
 * instead of looping on "device revoked".
 */
export function clearDeviceIdentity(): void {
  try {
    localStorage.removeItem(IDENTITY_STORAGE_KEY);
  } catch {
    // best-effort
  }
}

export function clearDeviceTokenStore(deviceId: string): void {
  adoptLegacyTokenStore();
  try {
    const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return;
    const store = JSON.parse(raw) as DeviceTokenStore;
    if (store?.deviceId === deviceId) {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}
