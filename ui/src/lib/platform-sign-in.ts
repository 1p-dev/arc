import type { SignInStatus } from "@/gateway/types";

/**
 * The browser's half of "Sign in with Player One" (private-repo/1p/plans/platform-sign-in/PLAN.md).
 *
 * The gateway is the OpenID Connect client; this page never sees a platform
 * token. What it does hold is a PKCE verifier of its own, kept in
 * `sessionStorage` for the round trip, whose S256 challenge goes out on the
 * start request. The completion call presents the verifier, so the one-time
 * code that comes back on `/login?code=` is worth nothing to any other browser,
 * which is the same binding `/connect-device` gives a companion's code.
 *
 * Nothing here runs at import time, and nothing here throws for a storage the
 * browser refuses: a flow that cannot be stored is a flow that cannot be
 * finished, and the caller is told so by a null rather than an exception.
 */

/** The `sessionStorage` key holding the flow this tab started. */
export const PLATFORM_SIGN_IN_FLOW_KEY = "player-one:oidc-flow";

/** Where the sign-in is handled: the one page every host serves to the SPA. */
export const PLATFORM_SIGN_IN_ROUTE = "/login";

/** The gateway's start route, relative to the auth API origin. */
export const PLATFORM_SIGN_IN_START_PATH = "/api/auth/oidc/start";

/** What this tab keeps while the person is away at the auth server. */
export interface PlatformSignInFlow {
  verifier: string;
  /** The in-app path (with query and hash) to put back once signed in. */
  returnTo: string;
}

/**
 * The error codes the gateway sends back on `/login?error=`, and nothing else:
 * the query is another origin's word, so only a code on this list is ever read.
 */
export const PLATFORM_SIGN_IN_ERROR_CODES = [
  "access_denied",
  "login_required",
  "state_invalid",
  "exchange_failed",
  "sign_in_failed",
] as const;

export type PlatformSignInErrorCode = (typeof PLATFORM_SIGN_IN_ERROR_CODES)[number];

/** What the login page found in its own query on arrival. */
export type PlatformSignInCallback =
  | { kind: "code"; code: string }
  | { kind: "error"; code: PlatformSignInErrorCode }
  | null;

/** RFC 7636's verifier alphabet, at the lengths it allows. */
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

/** The gateway's one-time code: base64url of 32 random bytes. Bounded, so a hostile query is refused before it is sent anywhere. */
const CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A fresh PKCE verifier: 32 random bytes, base64url, 43 characters. */
export function generateVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

/** The S256 challenge over a verifier, as the start request carries it. */
export async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/**
 * Only an in-app path is a place to return to. Anything with an origin, a
 * scheme or a protocol-relative start is refused, and the login page itself is
 * never a destination, or a finished sign-in would land back on the form.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string") return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) return "/";
  }
  const path = value.split(/[?#]/, 1)[0];
  if (path === PLATFORM_SIGN_IN_ROUTE || path.startsWith(`${PLATFORM_SIGN_IN_ROUTE}/`)) return "/";
  return value;
}

/** The in-app location to come back to: path, query and hash, as the window shows them. */
export function currentReturnTo(
  location: { pathname: string; search: string; hash: string } = window.location,
): string {
  return safeReturnTo(`${location.pathname}${location.search}${location.hash}`);
}

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Keep the flow for the round trip. False when the browser refuses storage. */
export function storeFlow(flow: PlatformSignInFlow): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(PLATFORM_SIGN_IN_FLOW_KEY, JSON.stringify(flow));
    return true;
  } catch {
    return false;
  }
}

/** The flow this tab started, or null when there is none or it is not well formed. */
export function readFlow(): PlatformSignInFlow | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(PLATFORM_SIGN_IN_FLOW_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const { verifier, returnTo } = parsed as { verifier?: unknown; returnTo?: unknown };
    if (typeof verifier !== "string" || !VERIFIER_PATTERN.test(verifier)) return null;
    return { verifier, returnTo: safeReturnTo(returnTo) };
  } catch {
    return null;
  }
}

/** Forget the flow: a verifier is spent the moment a completion is attempted. */
export function clearFlow(): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(PLATFORM_SIGN_IN_FLOW_KEY);
  } catch {
    /* nothing to clear, or storage refused */
  }
}

export interface PlatformSignInStartOptions {
  /** Ask the auth server for the password again: "sign in with another account". */
  prompt?: "login";
  /** A fresh sign-in for the backup re-check, which signs nobody in (lib/platform-reauth.ts). */
  purpose?: "reauth";
  /**
   * This page's own origin. The gateway holds one or more registered redirect
   * URIs and picks the one on this origin, so a sign-in started from the Vite
   * dev server (which proxies a remote instance) comes back to the dev server
   * and not to the instance's own host. Defaults to `window.location.origin`;
   * empty sends nothing, and an opaque origin ("null") is never sent.
   */
  origin?: string;
}

/** The page's origin as the gateway should match it, or null when there is no usable one. */
function pageOrigin(): string | null {
  try {
    const origin = window.location.origin;
    return origin && origin !== "null" ? origin : null;
  } catch {
    return null;
  }
}

/** The gateway's start URL for a challenge, on the auth API origin, naming the page's origin so the gateway can bring the browser back here. */
export function buildPlatformSignInStartUrl(
  authBaseUrl: string,
  challenge: string,
  options: PlatformSignInStartOptions = {},
): string {
  const params = new URLSearchParams({ code_challenge: challenge });
  if (options.prompt === "login") params.set("prompt", "login");
  if (options.purpose === "reauth") params.set("purpose", "reauth");
  const origin = options.origin ?? pageOrigin();
  if (origin && origin !== "null") params.set("origin", origin);
  return `${authBaseUrl.replace(/\/+$/, "")}${PLATFORM_SIGN_IN_START_PATH}?${params.toString()}`;
}

/**
 * Whether this page has started leaving for the auth server's end-session
 * page. A later top-level navigation would cancel that one, and the auth
 * server's session would outlive the logout (issue #68: the login page the
 * local clear brings up left for authorize about 200 ms later, and the person
 * was signed straight back in). So once it is set, nothing else leaves.
 */
let leavingForEndSession = false;

/**
 * Leave the page for a URL: the start of a platform sign-in. Nothing happens
 * once a logout has left for the end-session page, which must stay the last
 * navigation. A caller imports and calls this itself, rather than having the
 * preparation below do it, so a test can stand in for it through the caller's
 * import; jsdom cannot navigate.
 */
export function navigateTopLevel(url: string): void {
  if (leavingForEndSession) return;
  window.location.assign(url);
}

/**
 * Leave for the auth server's end-session page after a logout: the last
 * top-level navigation this page makes. A logout calls this before its local
 * clear, so the re-render that clear causes already finds the page leaving
 * and starts no sign-in of its own; the clear itself still runs, because the
 * page stays until the auth server answers.
 */
export function leaveForEndSession(url: string): void {
  if (leavingForEndSession) return;
  leavingForEndSession = true;
  window.location.assign(url);
}

/** Whether a logout has left for the end-session page, so the login page waits rather than signing in. */
export function isLeavingForEndSession(): boolean {
  return leavingForEndSession;
}

/**
 * Forget a leave for the end-session page. Only a page the back/forward
 * cache restores calls this: the leave it was making has finished, the person
 * came back, and the page is theirs again. Answers whether one was under way.
 */
export function forgetEndSessionLeave(): boolean {
  const was = leavingForEndSession;
  leavingForEndSession = false;
  return was;
}

export interface PlatformSignInRequest extends PlatformSignInStartOptions {
  authBaseUrl: string;
  returnTo: string;
}

/**
 * Prepare the flow: mint a verifier, keep it with where to come back to, and
 * answer the gateway's start URL for the top-level window to go to. Null when
 * the flow could not be kept or the challenge could not be made, in which
 * case nothing is stored: a completion that cannot be verified is not worth
 * starting, and the caller says so instead of leaving.
 */
export async function preparePlatformSignIn(request: PlatformSignInRequest): Promise<string | null> {
  try {
    const verifier = generateVerifier();
    if (!storeFlow({ verifier, returnTo: safeReturnTo(request.returnTo) })) return null;
    const challenge = await challengeFor(verifier);
    return buildPlatformSignInStartUrl(request.authBaseUrl, challenge, { prompt: request.prompt, origin: request.origin });
  } catch {
    // No `crypto.subtle` (an insecure origin) or no random source: the
    // challenge cannot be made, so the flow cannot be bound to this browser.
    clearFlow();
    return null;
  }
}

/** Map a raw `error` value to a known code; anything unrecognised is the generic failure. */
export function parsePlatformSignInError(raw: string | null | undefined): PlatformSignInErrorCode | null {
  if (raw == null || raw === "") return null;
  return (PLATFORM_SIGN_IN_ERROR_CODES as readonly string[]).includes(raw)
    ? (raw as PlatformSignInErrorCode)
    : "sign_in_failed";
}

/**
 * Read the login page's own query. A code wins over an error when both are
 * present, since the gateway sends exactly one; a malformed code is reported
 * as a failure rather than posted anywhere.
 */
export function parsePlatformSignInCallback(search: string): PlatformSignInCallback {
  const params = new URLSearchParams(search);
  const code = params.get("code");
  if (code != null) {
    return CODE_PATTERN.test(code) ? { kind: "code", code } : { kind: "error", code: "sign_in_failed" };
  }
  const error = parsePlatformSignInError(params.get("error"));
  return error ? { kind: "error", code: error } : null;
}

/** True when the instance signs people in through the platform rather than a password. */
export function usesPlatformSignIn(signIn: SignInStatus | undefined | null): boolean {
  return Boolean(signIn?.methods.includes("platform"));
}

/**
 * The auth server's end-session URL from a logout answer, when the runtime
 * sent one and it is a web address. The answer is the runtime's own, but the
 * check costs nothing and keeps anything that is not http(s) out of
 * `location.assign`.
 */
export function endSessionUrlFrom(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const url = (response as { endSessionUrl?: unknown }).endSessionUrl;
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}
