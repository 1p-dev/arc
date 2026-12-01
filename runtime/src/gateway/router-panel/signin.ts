/**
 * One-time-code sign-in and per-session CSRF token store for the isolated
 * router management panel (A-1128-06 Step 4).
 *
 * Mirrors `runtime/src/sharing/readonly/signin.ts` (2-minute single-use code ->
 * 12-hour HttpOnly SameSite=Strict session cookie, SHA-256 digests only in
 * process memory), upgraded with:
 * - `__Host-p1_router_ui` on HTTPS origins (prevents cross-subdomain cookie
 *   tossing on sibling hosts sharing an eTLD+1), and
 * - a per-session random CSRF bearer token (`arc_rp_<base64url>`) injected into
 *   Management Center's localStorage in place of the real Vault management key.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ROUTER_PANEL_PATH_PREFIX } from "../router-origin.js";

/** Cookie name on HTTPS isolated router origins (`__Host-` forbids `Domain` and mandates `Secure; Path=/`). */
export const ROUTER_SESSION_COOKIE_SECURE = "__Host-p1_router_ui";

/** Fallback cookie name on local non-HTTPS test origins. */
export const ROUTER_SESSION_COOKIE_HTTP = "p1_router_ui";

export const ROUTER_SIGNIN_CODE_TTL_MS = 2 * 60_000;
export const ROUTER_SESSION_TTL_MS = 12 * 60 * 60_000;
const MAX_CODES = 500;
const MAX_SESSIONS = 1_000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const CSRF_PREFIX = "arc_rp_";
const CSRF_SHAPE = /^arc_rp_[A-Za-z0-9_-]{43}$/;

export interface RouterPanelBinding {
  instanceId: string;
  managementKeyVaultItemId: string;
  /** Canonical normalized router upstream root URL; codes and sessions fail closed if the endpoint moves. */
  upstreamRoot: string;
}

type CodeGrant = RouterPanelBinding & {
  expiresAt: number;
};

type SessionGrant = RouterPanelBinding & {
  csrfToken: string;
  expiresAt: number;
};

const codes = new Map<string, CodeGrant>();
const sessions = new Map<string, SessionGrant>();

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function remember<T>(map: Map<string, T>, max: number, value: string, grant: T): void {
  map.set(digest(value), grant);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

function prune<T extends { expiresAt: number }>(map: Map<string, T>, now: number): void {
  for (const [key, grant] of map) {
    if (grant.expiresAt <= now) {
      map.delete(key);
    }
  }
}

function cookieNameFor(secure: boolean): string {
  return secure ? ROUTER_SESSION_COOKIE_SECURE : ROUTER_SESSION_COOKIE_HTTP;
}

function cookieValues(header: string | string[] | undefined, cookieName: string): string[] {
  const text = Array.isArray(header) ? header.join("; ") : (header ?? "");
  return text
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`))
    .map((part) => part.slice(cookieName.length + 1));
}

/** Mints a single-use, 2-minute sign-in code bound to one router instance, Vault item, and canonical upstream root. */
export function mintRouterSigninCode(
  binding: RouterPanelBinding,
  now: number = Date.now(),
): { code: string; expiresAt: number } {
  prune(codes, now);
  const code = randomBytes(32).toString("base64url");
  const expiresAt = now + ROUTER_SIGNIN_CODE_TTL_MS;
  remember(codes, MAX_CODES, code, {
    instanceId: binding.instanceId,
    managementKeyVaultItemId: binding.managementKeyVaultItemId,
    upstreamRoot: binding.upstreamRoot,
    expiresAt,
  });
  return { code, expiresAt };
}

/**
 * Spends a sign-in code (always deleted on attempt) and returns a fresh
 * session token + per-session CSRF bearer token when valid for `expected`.
 */
export function redeemRouterSigninCode(
  code: string,
  expected: RouterPanelBinding,
  now: number = Date.now(),
): { sessionToken: string; csrfToken: string; expiresAt: number } | null {
  if (!TOKEN_SHAPE.test(code)) {
    return null;
  }
  const key = digest(code);
  const grant = codes.get(key);
  codes.delete(key);
  if (
    !grant ||
    grant.instanceId !== expected.instanceId ||
    grant.managementKeyVaultItemId !== expected.managementKeyVaultItemId ||
    grant.upstreamRoot !== expected.upstreamRoot ||
    grant.expiresAt <= now
  ) {
    return null;
  }
  prune(sessions, now);
  const sessionToken = randomBytes(32).toString("base64url"); // secret-scan-ok -- runtime CSPRNG session token
  const csrfToken = `${CSRF_PREFIX}${randomBytes(32).toString("base64url")}`; // secret-scan-ok -- runtime CSPRNG CSRF token
  const expiresAt = now + ROUTER_SESSION_TTL_MS;
  remember(sessions, MAX_SESSIONS, sessionToken, {
    instanceId: expected.instanceId,
    managementKeyVaultItemId: expected.managementKeyVaultItemId,
    upstreamRoot: expected.upstreamRoot,
    csrfToken,
    expiresAt,
  });
  return { sessionToken, csrfToken, expiresAt };
}

/** Resolves a live router session from the Cookie header, bound to `expected`. */
export function resolveRouterSession(
  cookieHeader: string | string[] | undefined,
  expected: RouterPanelBinding,
  secure: boolean,
  now: number = Date.now(),
): { csrfToken: string; expiresAt: number } | null {
  const name = cookieNameFor(secure);
  for (const value of cookieValues(cookieHeader, name)) {
    if (!TOKEN_SHAPE.test(value)) {
      continue;
    }
    const grant = sessions.get(digest(value));
    if (
      grant &&
      grant.instanceId === expected.instanceId &&
      grant.managementKeyVaultItemId === expected.managementKeyVaultItemId &&
      grant.upstreamRoot === expected.upstreamRoot &&
      grant.expiresAt > now
    ) {
      return { csrfToken: grant.csrfToken, expiresAt: grant.expiresAt }; // secret-scan-ok -- in-memory session CSRF token
    }
  }
  return null;
}

/** Constant-time check that `Authorization: Bearer <token>` matches this session's CSRF token. */
export function matchesSessionCsrfToken(sessionCsrfToken: string, authorizationHeader: string | undefined): boolean {
  if (typeof authorizationHeader !== "string") {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  const presented = match?.[1];
  if (!presented || !CSRF_SHAPE.test(presented) || !CSRF_SHAPE.test(sessionCsrfToken)) {
    return false;
  }
  const a = Buffer.from(sessionCsrfToken, "utf8");
  const b = Buffer.from(presented, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Revokes the session referenced by the request's Cookie header, if any. */
export function revokeRouterSessionByCookie(cookieHeader: string | string[] | undefined, secure: boolean): boolean {
  const name = cookieNameFor(secure);
  let revoked = false;
  for (const value of cookieValues(cookieHeader, name)) {
    if (!TOKEN_SHAPE.test(value)) {
      continue;
    }
    if (sessions.delete(digest(value))) {
      revoked = true;
    }
  }
  return revoked;
}

/** Invalidates every code and session for one router instance (on key rotation, unlink, disable, or delete). */
export function forgetRouterPanelSessions(instanceId: string): void {
  for (const map of [codes, sessions]) {
    for (const [key, grant] of map) {
      if (grant.instanceId === instanceId) {
        map.delete(key);
      }
    }
  }
}

/** Formats the `Set-Cookie` header for a live router panel session. */
export function routerSessionCookieHeader(instanceId: string, sessionToken: string, secure: boolean): string {
  if (secure) {
    return [
      `${ROUTER_SESSION_COOKIE_SECURE}=${sessionToken}`,
      "Path=/",
      `Max-Age=${Math.floor(ROUTER_SESSION_TTL_MS / 1000)}`,
      "HttpOnly",
      "Secure",
      "SameSite=Strict",
    ].join("; ");
  }
  return [
    `${ROUTER_SESSION_COOKIE_HTTP}=${sessionToken}`,
    `Path=${ROUTER_PANEL_PATH_PREFIX}${instanceId}/`,
    `Max-Age=${Math.floor(ROUTER_SESSION_TTL_MS / 1000)}`,
    "HttpOnly",
    "SameSite=Strict",
  ].join("; ");
}

/** Formats the `Set-Cookie` header that clears a router panel session cookie. */
export function routerSessionClearCookieHeader(instanceId: string, secure: boolean): string {
  if (secure) {
    return `${ROUTER_SESSION_COOKIE_SECURE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
  }
  return `${ROUTER_SESSION_COOKIE_HTTP}=; Path=${ROUTER_PANEL_PATH_PREFIX}${instanceId}/; Max-Age=0; HttpOnly; SameSite=Strict`;
}

export function resetRouterSigninForTests(): void {
  codes.clear();
  sessions.clear();
}
