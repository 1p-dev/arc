/**
 * A device signed in to the Player One platform reaches this instance with an instance token: a JWT the platform's
 * auth server mints for one instance by token exchange (D-8092b56fbea8, contract v1 section 3). This module checks
 * one such token and says who it names.
 *
 * The check is `jose`'s, not ours: the signature against the issuer's keys (RS256 only, so `alg: none` and HS256 are
 * refused), `iss` exactly as the auth server states it, `aud` this instance's own client id, `typ` `at+jwt` (RFC 9068),
 * and `exp` and `nbf` with 30 seconds of skew either way. On top of that `aud` must be that one string and nothing
 * else (`jose` takes an array that merely contains it), `client_id` must be the Sidekick system application's (the
 * only client the auth server exchanges for an instance token), and the token must name a person (`sub`) and a device
 * (`device_id`), which is what the connection and Arc's record of the device are bound to.
 *
 * Pure apart from the keys: they come in as a function (`createRemoteJWKSet` over the discovered `jwks_uri` on a
 * gateway, a local set in tests), and the clock comes in as `now`.
 */

import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";

/** How far this gateway's clock may disagree with the auth server's, both ways, in seconds (contract v1). */
export const PLATFORM_TOKEN_CLOCK_SKEW_SECONDS = 30;
/** The close a connection gets when its token passed `exp` without a renewal; the phone exchanges again and reconnects. */
export const PLATFORM_TOKEN_EXPIRED_CLOSE_CODE = 4401;
export const PLATFORM_TOKEN_EXPIRED_CLOSE_REASON = "platform-token-expired";

/**
 * The client an instance token is exchanged by: the platform's Sidekick system application (D-6c16b3a166bc). The auth
 * server puts it in `client_id`; a token minted for any other client is not a device's.
 */
export const SIDEKICK_SYSTEM_CLIENT_ID = "sidekick";

/** The longest `sub` or `device_id` stored on a pairing record; the platform's ids are far shorter. */
const MAX_ID_CHARS = 256;

/** What a good instance token says. */
export type PlatformTokenClaims = {
  /** The person, the same `sub` the instance's web sign-in keys its user on. */
  subject: string;
  /** The device, as the platform's auth server knows it. */
  deviceId: string;
  /** `app_role`, read the way the web sign-in reads it (`platformRole`). */
  appRole: string | null;
  email: string | null;
  name: string | null;
  /** `exp`, epoch milliseconds. */
  expiresAtMs: number;
};

/**
 * Why a token was refused: `expired` past `exp` and the skew, `invalid` for anything about the token itself (signature,
 * algorithm, issuer, audience, type, a missing claim), `unavailable` when the keys could not be read, which is worth a
 * retry and is no fault of the token.
 */
export type PlatformTokenRefusal = "expired" | "invalid" | "unavailable";

export type PlatformTokenVerdict =
  | { ok: true; claims: PlatformTokenClaims }
  | { ok: false; reason: PlatformTokenRefusal; detail: string };

/** One check of an instance token; the gateway holds one for the process (`platform-token-process.ts`). */
export type PlatformTokenVerifier = { verifyPlatformToken(token: string): Promise<PlatformTokenVerdict> };

/** The platform-token log: `[platform-token] lvl=<level> evt=<name> ...`. Ids only, never a token. */
export const PLATFORM_TOKEN_CONNECTED_EVT = "platform-token-connected";
export const PLATFORM_TOKEN_REFUSED_EVT = "platform-token-refused";
export const PLATFORM_TOKEN_EXPIRED_EVT = "platform-token-expired";
export const PLATFORM_TOKEN_RENEW_REFUSED_EVT = "platform-token-renew-refused";

export type PlatformTokenLog = Pick<TaggedLogger, "info" | "warn">;

let sharedLog: PlatformTokenLog | null = null;

export function platformTokenLog(): PlatformTokenLog {
  sharedLog ??= createTaggedLogger(createSubsystemLogger("platform-token"), "platform-token");
  return sharedLog;
}

export async function verifyPlatformToken(params: {
  token: string;
  /** The issuer exactly as the auth server states it, trailing slash included. */
  issuer: string;
  /** This instance's own client id, `app-<guid>`. */
  audience: string;
  /** The client the token must have been exchanged by; the Sidekick system application unless a test says otherwise. */
  clientId?: string;
  keys: JWTVerifyGetKey;
  now?: () => number;
}): Promise<PlatformTokenVerdict> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(params.token, params.keys, {
      issuer: params.issuer,
      audience: params.audience,
      algorithms: ["RS256"],
      typ: "at+jwt",
      clockTolerance: PLATFORM_TOKEN_CLOCK_SKEW_SECONDS,
      requiredClaims: ["exp", "sub", "device_id", "client_id"],
      ...(params.now ? { currentDate: new Date(params.now()) } : {}),
    }));
  } catch (error) {
    return { ok: false, reason: refusalFor(error), detail: describeRefusal(error) };
  }
  // One audience, this instance: a token for several audiences would be good on each of them.
  if (payload.aud !== params.audience) {
    return { ok: false, reason: "invalid", detail: "the token's audience is not this instance alone" };
  }
  if (payload.client_id !== (params.clientId ?? SIDEKICK_SYSTEM_CLIENT_ID)) {
    return { ok: false, reason: "invalid", detail: "the token was not exchanged by the Sidekick system application" };
  }
  const subject = boundedId(payload.sub);
  const deviceId = boundedId(payload.device_id);
  if (!subject || !deviceId || typeof payload.exp !== "number") {
    return { ok: false, reason: "invalid", detail: "the token names no person or no device" };
  }
  return {
    ok: true,
    claims: {
      subject,
      deviceId,
      appRole: optionalString(payload.app_role),
      email: optionalString(payload.email),
      name: optionalString(payload.name),
      expiresAtMs: payload.exp * 1000,
    },
  };
}

/** When a connection on a token that expires at `expiresAtMs` is closed: `exp`, plus the skew the check allows. */
export function platformTokenDeadlineMs(expiresAtMs: number): number {
  return expiresAtMs + PLATFORM_TOKEN_CLOCK_SKEW_SECONDS * 1000;
}

function refusalFor(error: unknown): PlatformTokenRefusal {
  if (error instanceof errors.JWTExpired) {
    return "expired";
  }
  // The keys could not be fetched or read: a timeout, a status other than 200, a body that is not a key set, or the
  // request failing outright (`fetch` rejects with a TypeError). None of it says anything about the token.
  if (
    error instanceof errors.JWKSTimeout ||
    error instanceof errors.JWKSInvalid ||
    (error instanceof errors.JOSEError && error.code === errors.JOSEError.code) ||
    !(error instanceof errors.JOSEError)
  ) {
    return "unavailable";
  }
  return "invalid";
}

/** One bounded line for the log: the library's code and its message, which names a claim or a step, never a value. */
function describeRefusal(error: unknown): string {
  if (error instanceof errors.JOSEError) {
    return `${error.code}: ${error.message}`.slice(0, 200);
  }
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 200);
}

function boundedId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_ID_CHARS ? trimmed : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
