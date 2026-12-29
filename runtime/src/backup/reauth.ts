// The re-check (`ReauthProof`): a secrets-ticked backup, issuing a move code
// and every restore ask the signed-in administrator to prove they are there:
// their password again, or, where the installation signs people in through
// Player One and nobody has a password here, a fresh sign-in
// (`gateway/platform-reauth.ts`, #88).
//
// The check is the instance's own sign-in, on the server: the gateway
// connection names its browser device, the auth service names the user signed
// in on that device (`getUserByDeviceId`), and the password is verified against
// that user's stored hash (`validateCredentials`, salted scrypt, constant time).
// The password proof is single use and short-lived by construction: it travels
// with the one request that needs it, is checked at that moment and is never
// kept, and no token is minted that a later request could replay. The password
// is never logged, stored, audited or echoed in an error. The sign-in proof is
// a one-time code the gateway minted at the fresh sign-in's callback, spent by
// the request it travels with, two minutes at most, and worth nothing without
// the verifier of the page that started that sign-in.
//
// Fails closed. A connection with no signed-in user behind it (a token-only or
// CLI client, or an instance without sign-in) cannot prove a password, so it is
// refused with `reauth_unavailable` rather than let through; so is a signed-in
// user who is not an administrator (`role` "admin", or the seed user the
// instance was created with), since only an administrator may back up with
// secrets, issue a move code or restore. A password proof for a user with no
// password, which is everyone the platform signs in (`canVerifyPassword`), is
// `reauth_required`: that user proves it with a fresh sign-in instead.
//
// Failed attempts are counted per user, whichever proof. Each attempt is
// counted before it is checked, in the same synchronous step as the limit
// check, so requests sent in parallel cannot all pass the check while the first
// ones are still hashing; a proof that passes clears the count.

import { isAppClient, type AppMarkedClient } from "../apps/permissions/index.js";
import { createAuthRateLimiter, type AuthRateLimiter } from "../gateway/auth-rate-limit.js";
import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { spendPlatformReauth, type PlatformReauthProof } from "../gateway/platform-reauth.js";
import { peekProcessPlayerOneAuthService } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ReauthRefusalCode } from "./full-contracts.js";

/** Failed attempts allowed per user before the re-check refuses for a while. */
const MAX_WRONG_PASSWORDS = 5;
const WRONG_PASSWORD_WINDOW_MS = 15 * 60 * 1000;
/** Longest password the check accepts, in characters, well above any real one. */
const MAX_PASSWORD_CHARS = 1024;
/** The gateway's one-time re-check code: base64url, bounded so a hostile value is refused before any lookup. */
const SIGN_IN_CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
/** RFC 7636's verifier alphabet, at the lengths it allows. */
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

/** Plain wording of each refusal, for the RPC error message. */
export const REAUTH_REFUSAL_MESSAGES: Record<ReauthRefusalCode, string> = {
  reauth_required:
    "Confirm it is you first: enter your password, or sign in again where this installation signs in through Player One.",
  reauth_failed: "That did not confirm it is you: the password is wrong, or the sign-in did not match. Try again.",
  reauth_locked: "Too many failed attempts. Wait 15 minutes and try again.",
  reauth_unavailable:
    "This needs a signed-in administrator; sign in to Arc in the browser as an administrator and try again.",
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

type ReadProof = { kind: "password"; password: string } | { kind: "sign-in"; signIn: PlatformReauthProof };

/** The proof's shape, checked once here at the boundary; null for anything else. */
function readProof(proof: unknown): ReadProof | null {
  if (!proof || typeof proof !== "object") {
    return null;
  }
  const { password, signIn } = proof as { password?: unknown; signIn?: unknown };
  // One proof per request: both at once is not a stronger proof, only an ambiguous one.
  if (password !== undefined && signIn !== undefined) {
    return null;
  }
  if (typeof password === "string" && password.length > 0 && password.length <= MAX_PASSWORD_CHARS) {
    return { kind: "password", password };
  }
  if (signIn && typeof signIn === "object") {
    const { code, codeVerifier } = signIn as { code?: unknown; codeVerifier?: unknown };
    if (
      typeof code === "string" &&
      SIGN_IN_CODE_PATTERN.test(code) &&
      typeof codeVerifier === "string" &&
      CODE_VERIFIER_PATTERN.test(codeVerifier)
    ) {
      return { kind: "sign-in", signIn: { code, codeVerifier } };
    }
  }
  return null;
}

/**
 * Checks `proof` for the user signed in on the requesting connection's device:
 * their password, or a fresh sign-in as them. Resolves to that user's id, or a
 * refusal; never throws for a wrong or missing proof.
 */
export async function verifyReauthProof(params: {
  proof: unknown;
  client: BrowserRevealClient | null | undefined;
  /** The auth service; the process's own by default. */
  service?: PlayerOneAuthService;
}): Promise<{ ok: true; userId: string } | { ok: false; refusal: ReauthRefusalCode }> {
  const proof = readProof(params.proof); // secret-scan-ok: reads the request field, holds no credential
  if (!proof) {
    return { ok: false, refusal: "reauth_required" };
  }
  if (hasNonBrowserInternalMark(params.client)) {
    return { ok: false, refusal: "reauth_unavailable" };
  }
  const deviceId = params.client?.connect?.device?.id?.trim();
  const service = params.service ?? peekProcessPlayerOneAuthService();
  const user = deviceId && service ? service.getUserByDeviceId(deviceId) : null;
  if (!service || !user || !isAdministrator(user)) {
    return { ok: false, refusal: "reauth_unavailable" };
  }
  // Each user has one proof. Nobody the platform signs in has a password here,
  // so a fresh sign-in is theirs; a password account proves itself with its
  // password, never with a platform sign-in, as the ordinary sign-in refuses
  // a subject that names a password account (`upsertPlatformUser`).
  if ((proof.kind === "password") !== service.canVerifyPassword(user.id)) {
    return { ok: false, refusal: "reauth_required" };
  }
  const subject = { identity: `user:${user.id}` };
  if (!limiter().check(subject).allowed) {
    return { ok: false, refusal: "reauth_locked" };
  }
  // Counted now, before the hash is awaited, and cleared only by a proof that passes.
  limiter().recordFailure(subject);
  if (proof.kind === "sign-in") {
    if (!spendPlatformReauth({ service, proof: proof.signIn, userId: user.id })) {
      return { ok: false, refusal: "reauth_failed" };
    }
  } else {
    const verified = await service.validateCredentials(user.username, proof.password);
    if (!verified || verified.id !== user.id) {
      return { ok: false, refusal: "reauth_failed" };
    }
  }
  limiter().reset(subject);
  return { ok: true, userId: user.id };
}

/** An administrator: the `admin` role, or the seed user the instance was created with. */
export function isAdministrator(user: Pick<PlayerOneAuthUser, "role" | "isSeedUser">): boolean {
  return user.role === "admin" || user.isSeedUser;
}

/** True when a gateway client carries an internal non-browser, local, or M2M mark. */
function hasNonBrowserInternalMark(client: BrowserRevealClient | null | undefined): boolean {
  const internal = client?.internal;
  return Boolean(
    internal?.localHostOperator === true ||
    internal?.localRuntimeCapability ||
    isAppClient(client as AppMarkedClient) ||
    internal?.apiKeyCaller ||
    internal?.platformToken ||
    internal?.platformCaller,
  );
}

/** Plain refusal when an Arc has no sign-in configured at all. */
export const NO_SIGN_IN_REVEAL_MESSAGE =
  "This Arc has no sign-in, so backup codes can't be shown here; paste them from where you saved them, or set up sign-in.";

/** Plain refusal when an Arc has sign-in, but the calling connection has no signed-in user session. */
export const SIGN_IN_REQUIRED_REVEAL_MESSAGE = "Sign in as an administrator in the browser to view this backup code.";

/** Plain refusal when a non-browser, non-admin, or marked internal connection asks to reveal a backup code. */
export const BROWSER_OPERATOR_REQUIRED_MESSAGE =
  "Open this backup code in a signed-in administrator browser session to view it.";

export interface BrowserRevealClient extends ReauthClient {
  connId?: string;
  connect?: { scopes?: unknown; device?: { id?: string } | null } | null;
  internal?: {
    localHostOperator?: boolean;
    localRuntimeCapability?: unknown;
    app?: unknown;
    apiKeyCaller?: unknown;
    platformToken?: unknown;
    platformCaller?: unknown;
  } | null;
}

export type RevealAuditActor = {
  principalType: "operator" | "integration";
  principalId: string;
};

/**
 * Classifies who called `backup.export.revealCode` when recording a refusal
 * audit row before the Vault. Non-browser internal marks take precedence as
 * their connection kind so a CLI, Arc app, API-key, or platform caller is never
 * misattributed to a signed-in browser user; otherwise the signed-in user id on
 * the connection's verified device is used when present, falling back to the
 * connection kind. Never reads headers, tokens, proofs, or self-declared client
 * ids.
 */
export function describeRevealActor(
  client: BrowserRevealClient | null | undefined,
  service?: PlayerOneAuthService | null,
): RevealAuditActor {
  const internal = client?.internal;
  if (internal?.localHostOperator === true) {
    return { principalType: "integration", principalId: "local-host-operator" };
  }
  if (internal?.localRuntimeCapability) {
    return { principalType: "integration", principalId: "local-runtime-capability" };
  }
  if (isAppClient(client as AppMarkedClient)) {
    return { principalType: "integration", principalId: "arc-app" };
  }
  if (internal?.apiKeyCaller) {
    return { principalType: "integration", principalId: "api-key" };
  }
  if (internal?.platformToken) {
    return { principalType: "integration", principalId: "platform-token" };
  }
  if (internal?.platformCaller) {
    return { principalType: "integration", principalId: "platform-caller" };
  }
  const auth = service === undefined ? peekProcessPlayerOneAuthService() : service;
  if (!auth) {
    return { principalType: "integration", principalId: "no-sign-in" };
  }
  const deviceId = client?.connect?.device?.id?.trim();
  if (!deviceId) {
    return {
      principalType: "integration",
      principalId: client?.connect ? "token-connection" : "unknown-connection",
    };
  }
  const userId = signedInUserId(client, auth);
  if (userId) {
    return { principalType: "operator", principalId: userId };
  }
  return { principalType: "integration", principalId: "unsigned-device" };
}

/** Plain refusal when an Arc has no sign-in configured at all for restore operations. */
export const NO_SIGN_IN_RESTORE_MESSAGE =
  "This Arc has no sign-in; restore operations require sign-in as an administrator in the browser.";

/** Plain refusal when an Arc has sign-in, but the calling connection has no signed-in user session. */
export const SIGN_IN_REQUIRED_RESTORE_MESSAGE =
  "Sign in as an administrator in the browser to view or manage a restore.";

/** Plain refusal when a non-browser, non-admin, or marked internal connection calls a restore or audit method. */
export const BROWSER_ADMIN_RESTORE_REQUIRED_MESSAGE =
  "Use a signed-in administrator browser session to view or manage a restore.";

/**
 * Verifies that `client` is a signed-in administrator's browser session bound
 * to its cryptographically verified device identity (`getUserByDeviceId`),
 * carrying none of the non-browser / local / M2M internal marks. Never uses
 * self-declared client mode, Origin, loopback, or scopes as identity proof.
 */
export function verifySignedInAdminBrowser(params: {
  client: BrowserRevealClient | null | undefined;
  /** Test seam for the auth service; uses the process auth service when omitted. */
  service?: PlayerOneAuthService | null;
}):
  | { ok: true; userId: string }
  | { ok: false; code: "sign_in_required" | "browser_operator_required"; message: string } {
  if (hasNonBrowserInternalMark(params.client)) {
    return { ok: false, code: "browser_operator_required", message: BROWSER_OPERATOR_REQUIRED_MESSAGE };
  }
  const service = params.service === undefined ? peekProcessPlayerOneAuthService() : params.service;
  if (!service) {
    return { ok: false, code: "sign_in_required", message: NO_SIGN_IN_REVEAL_MESSAGE };
  }
  const deviceId = params.client?.connect?.device?.id?.trim();
  if (!deviceId) {
    return { ok: false, code: "sign_in_required", message: SIGN_IN_REQUIRED_REVEAL_MESSAGE };
  }
  const user = service.getUserByDeviceId(deviceId);
  if (!user) {
    return { ok: false, code: "sign_in_required", message: SIGN_IN_REQUIRED_REVEAL_MESSAGE };
  }
  if (!isAdministrator(user)) {
    return { ok: false, code: "browser_operator_required", message: BROWSER_OPERATOR_REQUIRED_MESSAGE };
  }
  return { ok: true, userId: user.id };
}

/**
 * Verifies that `client` holds `operator.admin` and is a signed-in
 * administrator's browser session bound to its verified device identity,
 * carrying none of the non-browser / local / M2M internal marks.
 */
export function verifySignedInAdminRestoreCaller(params: {
  client: BrowserRevealClient | null | undefined;
  /** Test seam for the auth service; uses the process auth service when omitted. */
  service?: PlayerOneAuthService | null;
}):
  | { ok: true; userId: string }
  | { ok: false; code: "INVALID_REQUEST" | "sign_in_required" | "browser_operator_required"; message: string } {
  const scopes = params.client?.connect?.scopes;
  if (!Array.isArray(scopes) || !scopes.includes(ADMIN_SCOPE)) {
    return { ok: false, code: "INVALID_REQUEST", message: `missing scope: ${ADMIN_SCOPE}` };
  }
  const browser = verifySignedInAdminBrowser(params);
  if (browser.ok) {
    return browser;
  }
  if (browser.code === "sign_in_required") {
    const message =
      browser.message === NO_SIGN_IN_REVEAL_MESSAGE ? NO_SIGN_IN_RESTORE_MESSAGE : SIGN_IN_REQUIRED_RESTORE_MESSAGE;
    return { ok: false, code: "sign_in_required", message };
  }
  return { ok: false, code: "browser_operator_required", message: BROWSER_ADMIN_RESTORE_REQUIRED_MESSAGE };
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
