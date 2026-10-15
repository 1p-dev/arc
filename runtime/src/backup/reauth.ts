// The password re-check (`ReauthProof`): a secrets-ticked backup, issuing a
// move code and every restore ask for the operator's password again.
//
// The check is the instance's own sign-in, on the server: the gateway
// connection names its browser device, the auth service names the user signed
// in on that device (`getUserByDeviceId`), and the password is verified against
// that user's stored hash (`validateCredentials`, salted scrypt, constant time).
// The proof is single use and short-lived by construction: it travels with the
// one request that needs it, is checked at that moment and is never kept, and
// no token is minted that a later request could replay. The password is never
// logged, stored, audited or echoed in an error.
//
// Fails closed. A connection with no signed-in user behind it (a token-only or
// CLI client, or an instance without sign-in) cannot prove a password, so it is
// refused with `reauth_unavailable` rather than let through; so is a signed-in
// user who is not an administrator (`role` "admin", or the seed user the
// instance was created with), since only an administrator may back up with
// secrets, issue a move code or restore. So is a user with no password at all,
// which is everyone the platform signs in (`canVerifyPassword`): a platform
// re-authentication through `prompt=login` is a later layer.
//
// Wrong passwords are counted per user. Each attempt is counted before the
// password is checked, in the same synchronous step as the limit check, so
// requests sent in parallel cannot all pass the check while the first ones are
// still hashing; a right password clears the count.

import { createAuthRateLimiter, type AuthRateLimiter } from "../gateway/auth-rate-limit.js";
import { peekProcessPlayerOneAuthService } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ReauthProof, ReauthRefusalCode } from "./full-contracts.js";

/** Wrong passwords allowed per user before the re-check refuses for a while. */
const MAX_WRONG_PASSWORDS = 5;
const WRONG_PASSWORD_WINDOW_MS = 15 * 60 * 1000;
/** Longest password the check accepts, in characters, well above any real one. */
const MAX_PASSWORD_CHARS = 1024;

/** Plain wording of each refusal, for the RPC error message. */
export const REAUTH_REFUSAL_MESSAGES: Record<ReauthRefusalCode, string> = {
  reauth_required: "Enter your password to continue.",
  reauth_failed: "That password is not right.",
  reauth_locked: "Too many wrong passwords. Wait 15 minutes and try again.",
  reauth_unavailable:
    "This needs a signed-in administrator; sign in to Player One in the browser as an administrator and try again.",
};

/** The part of a gateway connection the check reads: the browser device it signed in with. */
export interface ReauthClient {
  connect?: { device?: { id?: string } | null } | null;
}

const LIMITER = Symbol.for("player-one.backup.reauthLimiter");

function limiter(): AuthRateLimiter {
  return resolveGlobalSingleton(LIMITER, () =>
    createAuthRateLimiter({
      maxAttempts: MAX_WRONG_PASSWORDS,
      windowMs: WRONG_PASSWORD_WINDOW_MS,
      lockoutMs: WRONG_PASSWORD_WINDOW_MS,
      exemptLoopback: false,
      pruneIntervalMs: 0,
    }),
  );
}

function readProof(proof: unknown): string | null {
  if (!proof || typeof proof !== "object") {
    return null;
  }
  const password = (proof as Partial<ReauthProof>).password;
  return typeof password === "string" && password.length > 0 && password.length <= MAX_PASSWORD_CHARS ? password : null;
}

/**
 * Checks the password in `proof` against the user signed in on the requesting
 * connection's device. Resolves to that user's id, or a refusal; never throws
 * for a wrong or missing password.
 */
export async function verifyReauthProof(params: {
  proof: unknown;
  client: ReauthClient | null | undefined;
  /** The auth service; the process's own by default. */
  service?: PlayerOneAuthService;
}): Promise<{ ok: true; userId: string } | { ok: false; refusal: ReauthRefusalCode }> {
  const password = readProof(params.proof); // secret-scan-ok: reads the request field, holds no credential
  if (!password) {
    return { ok: false, refusal: "reauth_required" };
  }
  const deviceId = params.client?.connect?.device?.id?.trim();
  const service = params.service ?? peekProcessPlayerOneAuthService();
  const user = deviceId && service ? service.getUserByDeviceId(deviceId) : null;
  if (!service || !user || !isAdministrator(user) || !service.canVerifyPassword(user.id)) {
    return { ok: false, refusal: "reauth_unavailable" };
  }
  const subject = { identity: `user:${user.id}` };
  if (!limiter().check(subject).allowed) {
    return { ok: false, refusal: "reauth_locked" };
  }
  // Counted now, before the hash is awaited, and cleared only by a right password.
  limiter().recordFailure(subject);
  const verified = await service.validateCredentials(user.username, password);
  if (!verified || verified.id !== user.id) {
    return { ok: false, refusal: "reauth_failed" };
  }
  limiter().reset(subject);
  return { ok: true, userId: user.id };
}

/** An administrator: the `admin` role, or the seed user the instance was created with. */
function isAdministrator(user: Pick<PlayerOneAuthUser, "role" | "isSeedUser">): boolean {
  return user.role === "admin" || user.isSeedUser;
}

/**
 * The id of the user signed in on the requesting connection's browser device,
 * or null (a token-only or CLI client, or no auth service in this process).
 * For audit actors; it proves nothing about the password.
 */
export function signedInUserId(client: ReauthClient | null | undefined, service?: PlayerOneAuthService): string | null {
  const deviceId = client?.connect?.device?.id?.trim();
  const auth = service ?? peekProcessPlayerOneAuthService();
  return (deviceId && auth?.getUserByDeviceId(deviceId)?.id) || null;
}

/** Test seam: forget every user's wrong-password count. */
export function resetReauthLimiterForTests(): void {
  const store = globalThis as Record<PropertyKey, unknown>;
  (store[LIMITER] as AuthRateLimiter | undefined)?.dispose();
  delete store[LIMITER];
}
