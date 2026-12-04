/**
 * The connect handshake's half of a device signed in to the Player One platform (`gateway/platform-token.ts`): what a
 * connect frame with `auth.platformToken` is, decided once the frame's role, scopes and device are read.
 *
 * - Only a hosted gateway takes one, meaning sign-in with Player One is configured; a self-hosted gateway refuses it
 *   outright rather than trying the frame as anything else.
 * - It connects alone: beside a token, password, bootstrap token, device token or app credential it is refused.
 * - It needs the device's own signature, because the connection and Arc's record of the device are bound to it.
 * - The role is `operator` (a chat client) or `node`, with scopes inside that role's bootstrap profile: exactly what a
 *   phone pairs with today, so a platform sign-in buys a device nothing a password sign-in would not.
 * - A platform device this instance revoked stays out, whatever key it comes back under.
 * - A platform device whose record is held by another key stays out under this one: the token is a bearer token, and
 *   one copied off a phone must not take the phone's place (`infra/platform-device-binding.ts`).
 * - Refused tokens count against the address in the gateway's auth rate limiter, as wrong device tokens do, and a
 *   limited address is refused before its token is checked.
 *
 * The person is signed in (`signInPlatformTokenUser`) by the handshake only once the device's signature and nonce have
 * been checked, so a frame that fails those writes nothing to the roster.
 *
 * There is no pairing approval: the handshake auto-approves the pairing for a connection this answers `authenticated`.
 * Effects come in as parameters; the caller applies the answer.
 */

import type { PlatformTokenClaims, PlatformTokenRefusal, PlatformTokenVerifier } from "../../platform-token.js";
import { PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES } from "../../player-one-auth-service.js";
import { ConnectErrorDetailCodes, type ConnectErrorDetailCode } from "../../protocol/connect-error-details.js";
import { ErrorCodes, type ConnectParams } from "../../protocol/index.js";
import type { GatewayRole } from "../../role-policy.js";
import type { ConnectAuthState } from "./auth-context.js";

export type PlatformTokenConnectRefusal =
  | "not-hosted"
  | "not-alone"
  | "no-device"
  | "scope-not-allowed"
  | "device-revoked"
  | "device-bound-elsewhere"
  | "rate-limited"
  | "account-refused"
  | PlatformTokenRefusal;

export type PlatformTokenConnect =
  | { kind: "none" }
  | { kind: "refused"; reason: PlatformTokenConnectRefusal; detail?: string; retryAfterMs?: number }
  | { kind: "authenticated"; claims: PlatformTokenClaims };

/** The gateway's auth rate limiter, for this connection's address and the platform-token scope. */
export type PlatformTokenRateLimit = {
  check(): { allowed: boolean; retryAfterMs: number };
  recordFailure(): void;
  reset(): void;
};

/** Refusals that say something about the token or the device it names; a missing key set is no one's fault. */
const COUNTED_REFUSALS: ReadonlySet<PlatformTokenConnectRefusal> = new Set([
  "invalid",
  "expired",
  "device-revoked",
  "device-bound-elsewhere",
]);

export async function resolvePlatformTokenConnect(params: {
  auth: ConnectParams["auth"];
  /** The device id the frame's signed `device` block names; undefined without one. */
  deviceId: string | undefined;
  role: GatewayRole;
  scopes: readonly string[];
  /** The process's check; undefined on a self-hosted gateway or with device sign-in through the platform off. */
  verifier: PlatformTokenVerifier | undefined;
  isPlatformDeviceRevoked: (platformDeviceId: string) => Promise<boolean>;
  /** The Arc device id of the record bound to this platform device, or null. */
  platformDeviceRecord: (platformDeviceId: string) => Promise<string | null>;
  rateLimit?: PlatformTokenRateLimit;
}): Promise<PlatformTokenConnect> {
  const answer = await decide(params);
  // A taken token does not clear the count here: the handshake clears it once the device's signature and nonce are
  // checked too, so a good token replayed under a bad signature does not wipe an address's failures.
  if (answer.kind === "refused" && COUNTED_REFUSALS.has(answer.reason)) {
    params.rateLimit?.recordFailure();
  }
  return answer;
}

async function decide(params: Parameters<typeof resolvePlatformTokenConnect>[0]): Promise<PlatformTokenConnect> {
  const auth = params.auth;
  if (auth?.platformToken === undefined) {
    return { kind: "none" };
  }
  if (!params.verifier) {
    return { kind: "refused", reason: "not-hosted" };
  }
  if (
    auth.token !== undefined ||
    auth.password !== undefined ||
    auth.bootstrapToken !== undefined ||
    auth.deviceToken !== undefined ||
    auth.appCredential !== undefined
  ) {
    return { kind: "refused", reason: "not-alone" };
  }
  const deviceId = params.deviceId;
  if (!deviceId) {
    return { kind: "refused", reason: "no-device" };
  }
  if (!platformTokenProfileAllows(params.role, params.scopes)) {
    return { kind: "refused", reason: "scope-not-allowed" };
  }
  const limit = params.rateLimit?.check();
  if (limit && !limit.allowed) {
    return { kind: "refused", reason: "rate-limited", retryAfterMs: limit.retryAfterMs };
  }
  const verdict = await params.verifier.verifyPlatformToken(auth.platformToken);
  if (!verdict.ok) {
    return { kind: "refused", reason: verdict.reason, detail: verdict.detail };
  }
  if (await params.isPlatformDeviceRevoked(verdict.claims.deviceId)) {
    return { kind: "refused", reason: "device-revoked" };
  }
  const holder = await params.platformDeviceRecord(verdict.claims.deviceId);
  if (holder !== null && holder !== deviceId) {
    return { kind: "refused", reason: "device-bound-elsewhere" };
  }
  return { kind: "authenticated", claims: verdict.claims };
}

/** Whether the scopes a frame asks for sit inside its role's bootstrap profile: five operator scopes, or none for a node. */
export function platformTokenProfileAllows(role: GatewayRole, scopes: readonly string[]): boolean {
  const allowed = new Set(PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES[role].scopes);
  return scopes.every((scope) => allowed.has(scope));
}

/** The auth state of a connection whose instance token was good: decided here, never by the shared-secret resolver. */
export function platformTokenAuthState(): ConnectAuthState {
  return {
    authResult: { ok: true, method: "platform-token" },
    authOk: true,
    authMethod: "platform-token",
    sharedAuthOk: false,
    sharedAuthProvided: false,
  };
}

/** What the handshake answers a refused instance token: the error, the detail code and whether to try again later. */
export function platformTokenRefusalResponse(reason: PlatformTokenConnectRefusal): {
  errorCode: (typeof ErrorCodes)[keyof typeof ErrorCodes];
  message: string;
  detailCode: ConnectErrorDetailCode;
  retryable: boolean;
} {
  if (reason === "rate-limited") {
    return {
      errorCode: ErrorCodes.INVALID_REQUEST,
      message: "too many failed authentication attempts",
      detailCode: ConnectErrorDetailCodes.AUTH_RATE_LIMITED,
      retryable: true,
    };
  }
  if (reason === "device-revoked") {
    return {
      errorCode: ErrorCodes.NOT_PAIRED,
      message: "device revoked",
      detailCode: ConnectErrorDetailCodes.DEVICE_REVOKED,
      retryable: false,
    };
  }
  return {
    errorCode: ErrorCodes.INVALID_REQUEST,
    message: "platform token refused",
    detailCode: ConnectErrorDetailCodes.PLATFORM_TOKEN_INVALID,
    retryable: reason === "unavailable",
  };
}
