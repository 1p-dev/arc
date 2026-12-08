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

import type { PlatformCallerChecker } from "../../../plugins/host-apps-bridge.js";
import { READ_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import {
  ACCESS_UNAVAILABLE_CODE,
  isDeviceShapedPlatformJwt,
  MANAGE_IS_A_PERSONS_CODE,
  platformCallerManageWsError,
  platformCallerOutcomeToWsError,
  runPlatformCallerCheck,
} from "../../platform-caller.js";
import type { PlatformTokenClaims, PlatformTokenRefusal, PlatformTokenVerifier } from "../../platform-token.js";
import { PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES } from "../../player-one-auth-service.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../../protocol/client-info.js";
import { ConnectErrorDetailCodes, type ConnectErrorDetailCode } from "../../protocol/connect-error-details.js";
import { ErrorCodes, type ConnectParams, type ErrorShape } from "../../protocol/index.js";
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
  | { kind: "authenticated"; claims: PlatformTokenClaims }
  | { kind: "software-authenticated"; actor: string; expiresAtMs: number; token: string }
  | { kind: "software-refused"; error: ErrorShape; reason: string; counted: boolean };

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
  /** The operator-registered software caller checker, or undefined when none is registered (self-hosted). */
  platformCallerChecker?: PlatformCallerChecker;
  isPlatformDeviceRevoked: (platformDeviceId: string) => Promise<boolean>;
  /** The Arc device id of the record bound to this platform device, or null. */
  platformDeviceRecord: (platformDeviceId: string) => Promise<string | null>;
  rateLimit?: PlatformTokenRateLimit;
}): Promise<PlatformTokenConnect> {
  const answer = await decide(params);
  // A taken device token does not clear the count here: the handshake clears it once the device's signature and nonce
  // are checked too, so a good token replayed under a bad signature does not wipe an address's failures.
  if (
    (answer.kind === "refused" && COUNTED_REFUSALS.has(answer.reason)) ||
    (answer.kind === "software-refused" && answer.counted)
  ) {
    params.rateLimit?.recordFailure();
  }
  return answer;
}

async function checkSoftwareConnect(
  checker: PlatformCallerChecker,
  token: string,
  role: GatewayRole,
  rateLimit?: PlatformTokenRateLimit,
): Promise<PlatformTokenConnect> {
  // Software connects as operator (read/write tiers at most), never as a paired node.
  if (role !== "operator") {
    return {
      kind: "software-refused",
      error: platformCallerManageWsError(),
      reason: MANAGE_IS_A_PERSONS_CODE,
      counted: false,
    };
  }
  const outcome = await runPlatformCallerCheck(checker, {
    token,
    transport: "ws",
    method: "connect",
    tier: "read",
  });
  if (outcome.outcome === "allow") {
    rateLimit?.reset();
    return {
      kind: "software-authenticated",
      actor: outcome.actor,
      expiresAtMs: outcome.expiresAtMs,
      token,
    };
  }
  return {
    kind: "software-refused",
    error: platformCallerOutcomeToWsError(outcome, "connect"),
    reason: outcome.outcome === "unavailable" ? ACCESS_UNAVAILABLE_CODE : outcome.code,
    counted: outcome.outcome === "refuse" && outcome.code === "invalid_token",
  };
}

async function decide(params: Parameters<typeof resolvePlatformTokenConnect>[0]): Promise<PlatformTokenConnect> {
  const auth = params.auth;
  if (auth?.platformToken === undefined) {
    return { kind: "none" };
  }
  const softwareChecker = params.platformCallerChecker;
  if (!params.verifier && !softwareChecker) {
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
  if (!softwareChecker) {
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
    const verdict = await params.verifier!.verifyPlatformToken(auth.platformToken);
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

  // With a software checker registered: rate-limit first, try the device verifier when a signed device block and
  // verifier are both present, and hand tokens the device verifier does not take (or device-less software connects)
  // to the registered software checker.
  const limit = params.rateLimit?.check();
  if (limit && !limit.allowed) {
    return { kind: "refused", reason: "rate-limited", retryAfterMs: limit.retryAfterMs };
  }
  if (deviceId && params.verifier) {
    const verdict = await params.verifier.verifyPlatformToken(auth.platformToken);
    if (verdict.ok) {
      if (!platformTokenProfileAllows(params.role, params.scopes)) {
        return { kind: "refused", reason: "scope-not-allowed" };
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
    if (verdict.reason !== "invalid" || isDeviceShapedPlatformJwt(auth.platformToken)) {
      return { kind: "refused", reason: verdict.reason, detail: verdict.detail };
    }
  } else if (isDeviceShapedPlatformJwt(auth.platformToken)) {
    return { kind: "refused", reason: deviceId ? "not-hosted" : "no-device" };
  }
  return await checkSoftwareConnect(softwareChecker, auth.platformToken, params.role, params.rateLimit);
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

/** The auth state of a software connection approved by the registered platform caller checker. */
export function platformCallerAuthState(actor: string): ConnectAuthState {
  return {
    authResult: { ok: true, method: "platform-caller", user: actor },
    authOk: true,
    authMethod: "platform-caller",
    sharedAuthOk: false,
    sharedAuthProvided: false,
  };
}

/**
 * Build a fresh `ConnectParams` for an authenticated software caller from an explicit allow-list.
 *
 * Kept from the frame: `minProtocol`, `maxProtocol`, and `client.version` (diagnostic text only).
 * Written by the runtime: software-only `client.id` (`player-one-software`) and `client.mode` (`software`),
 * `client.platform: "software"`, `client.displayName` from the verified checker actor, `role: "operator"`,
 * and `scopes: [READ_SCOPE, WRITE_SCOPE]`.
 * Dropped: `device`, `auth`, `caps`, `commands`, `permissions`, `pathEnv`, `locale`, `userAgent`, and every
 * other `client` field (`deviceFamily`, `modelIdentifier`, `hardware`, `machineId`, `instanceId`, plus any
 * extra unknown properties admitted by the open `client` schema).
 */
export function buildSoftwareConnectParams(params: { frame: ConnectParams; actor: string }): ConnectParams {
  return {
    minProtocol: params.frame.minProtocol,
    maxProtocol: params.frame.maxProtocol,
    client: {
      id: GATEWAY_CLIENT_IDS.SOFTWARE,
      mode: GATEWAY_CLIENT_MODES.SOFTWARE,
      displayName: params.actor,
      version: params.frame.client.version,
      platform: "software",
    },
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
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
