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
 * - The person is signed in the way the web sign-in does it (`signInPlatformTokenUser`).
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
  | "account-refused"
  | PlatformTokenRefusal;

export type PlatformTokenConnect =
  | { kind: "none" }
  | { kind: "refused"; reason: PlatformTokenConnectRefusal; detail?: string }
  | { kind: "authenticated"; claims: PlatformTokenClaims };

export async function resolvePlatformTokenConnect(params: {
  auth: ConnectParams["auth"];
  hasDevice: boolean;
  role: GatewayRole;
  scopes: readonly string[];
  /** The process's check; undefined on a self-hosted gateway. */
  verifier: PlatformTokenVerifier | undefined;
  isPlatformDeviceRevoked: (platformDeviceId: string) => Promise<boolean>;
  /** Puts the person in the roster; false when the instance refuses them. */
  signIn: (claims: PlatformTokenClaims) => boolean;
}): Promise<PlatformTokenConnect> {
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
  if (!params.hasDevice) {
    return { kind: "refused", reason: "no-device" };
  }
  if (!platformTokenProfileAllows(params.role, params.scopes)) {
    return { kind: "refused", reason: "scope-not-allowed" };
  }
  const verdict = await params.verifier.verifyPlatformToken(auth.platformToken);
  if (!verdict.ok) {
    return { kind: "refused", reason: verdict.reason, detail: verdict.detail };
  }
  if (await params.isPlatformDeviceRevoked(verdict.claims.deviceId)) {
    return { kind: "refused", reason: "device-revoked" };
  }
  if (!params.signIn(verdict.claims)) {
    return { kind: "refused", reason: "account-refused" };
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
