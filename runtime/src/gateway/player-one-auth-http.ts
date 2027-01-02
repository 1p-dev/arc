import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runClaimPlayerOnePlanCheck } from "../agents/providers/player-one-plans.js";
import { isAcceptableAuthRole, isAcceptableAuthUsername } from "../infra/auth-users.js";
import {
  DEVICE_CODE_DEVICE_NAME_MAX_LENGTH,
  DEVICE_CODE_EXTENSION_REDIRECT_HOST,
  DEVICE_CODE_APP_REDIRECTS,
  DEVICE_CODE_PLATFORMS,
  isAppRedirect,
  isDesktopPlatform,
  isPhonePlatform,
  DEVICE_CODE_REDIRECT_HOSTS,
  deriveCodeChallenge,
  isSelfReturnRedirect,
  type DeviceCodePlatform,
} from "../infra/device-code.js";
import { readJsonBodyWithLimit } from "../infra/http-body.js";
import { isSidekickExtensionOrigin } from "../infra/sidekick-extension-ids.js";
import { logInfo, logWarn } from "../logger.js";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { getGatewayWarmupState, repairGatewayReadinessFiles } from "../platform/gateway-warmup.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import { normalizeRateLimitClientIp } from "./auth-rate-limit.js";
import { recordDeviceAccessEnded } from "./device-access-endings.js";
import { PLATFORM_REAUTH_PURPOSE, platformReauthPageUrl, recordPlatformReauth } from "./platform-reauth.js";
import {
  createDeviceExchangeThrottle,
  createLoginThrottle,
  resolveLoginClient,
  type DeviceExchangeThrottle,
  type LoginClient,
  type LoginThrottle,
} from "./player-one-auth-login-throttle.js";
import {
  DEFAULT_PLAYER_ONE_AUTH_BOOTSTRAP_ROLE,
  playerOneOidcLoginUrl,
  selectPlayerOneOidcRedirectUri,
  type PlayerOneAuthDeviceCodeRequest,
  type PlayerOneAuthService,
  type PlayerOneAuthUser,
} from "./player-one-auth-service.js";
import { PlayerOneOidcError, stripControlCharacters, type PlayerOneOidcClient } from "./player-one-oidc.js";
import { parseGatewayRole, type GatewayRole } from "./role-policy.js";

export const DEFAULT_PLAYER_ONE_AUTH_MAX_JSON_BYTES = 64 * 1024;
export const DEFAULT_PLAYER_ONE_AUTH_READINESS_PATH = "/tmp/gateway-ready.json";
export const DEFAULT_PLAYER_ONE_AUTH_INTERNAL_SECRET_HEADER = "X-Internal-Secret";
export const DEFAULT_PLAYER_ONE_AUTH_WARMUP_READ_TIMEOUT_MS = 750;
/**
 * A user change the gateway made but could not write to disk. The change is in
 * effect, so repeating the request is wrong (a second create is a taken name,
 * a second delete finds nobody). It is not saved yet: a later write may still
 * save it, and a restart before one lands loses it, which would bring back a
 * removed account or a replaced password. The admin is told that rather than
 * told it succeeded, and not told it is certainly lost.
 */
export const USERS_NOT_SAVED_ERROR =
  "User change made but not saved yet; it is lost if the gateway restarts before the user list can be written";

/** A password change or a removal that is saved, while some of what the person was signed in with could not be ended. */
export const DEVICES_NOT_SIGNED_OUT_ERROR =
  "User change saved, but not every device of this user could be signed out; remove them on the Devices page";

/** Signing out other devices did not complete across every store or device. */
export const OTHER_DEVICES_NOT_SIGNED_OUT_ERROR =
  "Could not sign out every other device; remove remaining devices on the Devices page";

/**
 * The gateway build a client is talking to. `/health` is what clients poll
 * before and during warm-up, so it reports this alongside readiness: a stored
 * profile learns the gateway's build without waiting for a handshake.
 */
export type PlayerOneAuthBuildIdentity = { version: string; commit: string };

export type PlayerOneAuthReadinessReader = (path: string) => unknown;
export type PlayerOneAuthGatewayProbe = () => boolean | Promise<boolean>;
/**
 * The gateway's own warm-up state, read in-process rather than from the file
 * it mirrors to. `/health` consults it whenever the file does not say ready:
 * a process that finished warm-up and is serving traffic must not be reported
 * "starting" because the file it wrote is missing or stale (#716).
 */
export type PlayerOneAuthWarmupProbe = () => { status: string; elapsedMs?: number | null } | null | undefined;
/** Rewrites the readiness files from in-process state; true when it did. */
export type PlayerOneAuthReadinessRepair = (reason: string) => boolean;
export type PlayerOneAuthHttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

export type PlayerOneAuthHttpHandlerOptions = {
  service: PlayerOneAuthService;
  allowInternal?: boolean;
  internalSecret?: string;
  internalSecretHeaderName?: string;
  maxJsonBodyBytes?: number;
  gatewayProbe?: PlayerOneAuthGatewayProbe;
  readinessFilePath?: string;
  readinessReader?: PlayerOneAuthReadinessReader;
  warmupReadTimeoutMs?: number;
  warmupProbe?: PlayerOneAuthWarmupProbe;
  readinessRepair?: PlayerOneAuthReadinessRepair;
  now?: () => Date;
  buildIdentity?: () => PlayerOneAuthBuildIdentity;
  /**
   * The address a sign-in came from and how it was learned, for the sign-in
   * throttle. The gateway passes one that honours its trusted proxies; without
   * it, no proxy is trusted.
   */
  resolveLoginClient?: (req: IncomingMessage) => LoginClient;
  /** Counts wrong passwords on `/api/auth/login`; one per handler, in the default mode, by default. */
  loginThrottle?: LoginThrottle;
  /** Per-IP rate limit for `/api/auth/device-exchange`; follows `loginThrottle.mode` by default. */
  deviceExchangeThrottle?: DeviceExchangeThrottle;
  /** Checks whether a device id is on the gateway's revocation denylist (defense-in-depth on bearer-session routes). */
  isDeviceRevoked?: (deviceId: string) => boolean | Promise<boolean>;
  /**
   * Sign in with Player One. Null or absent means the installation keeps its
   * password form; set, the `/api/auth/oidc/*` routes exist, `/api/auth/login`
   * is refused, and sign-out ends the auth server session too.
   */
  oidc?: PlayerOneOidcClient | null;
  /**
   * Whether this gateway takes devices signed in to the platform (`gateway.auth.platformDeviceSignIn`,
   * `platform-device-sign-in.ts`); gateway-status says `signIn.platformToken: false` when it does not. Absent: it
   * follows `oidc`.
   */
  platformDeviceSignIn?: boolean;
};

type JsonObject = Record<string, unknown>;

type PlayerOneAuthRoute =
  | { kind: "health" }
  | { kind: "login" }
  | { kind: "refresh" }
  | { kind: "logout" }
  | { kind: "logout-other-devices" }
  | { kind: "me" }
  | { kind: "device-code" }
  | { kind: "device-code-status" }
  | { kind: "device-code-decide" }
  | { kind: "device-code-withdraw" }
  | { kind: "device-exchange" }
  | { kind: "companion-bootstrap" }
  | { kind: "companion-logout" }
  | { kind: "oidc-start" }
  | { kind: "oidc-callback" }
  | { kind: "oidc-complete" }
  | { kind: "gateway-status" }
  | { kind: "device-revoke"; id: string }
  | { kind: "users" }
  | { kind: "user"; id: string }
  | { kind: "internal-validate-token"; internal: true }
  | { kind: "internal-user"; internal: true; id: string }
  | { kind: "internal-health"; internal: true };

type GatewayWarmupState = {
  status: string;
  elapsedMs: number | null;
  error: string | null;
};

const PUBLIC_METHODS: Record<Exclude<PlayerOneAuthRoute["kind"], `internal-${string}`>, string> = {
  health: "GET",
  login: "POST",
  refresh: "POST",
  logout: "POST",
  "logout-other-devices": "POST",
  me: "GET",
  "device-code": "POST",
  "device-code-status": "POST",
  "device-code-decide": "POST",
  "device-code-withdraw": "POST",
  "device-exchange": "POST",
  "companion-bootstrap": "POST",
  "companion-logout": "POST",
  "oidc-start": "GET",
  "oidc-callback": "GET",
  "oidc-complete": "POST",
  "gateway-status": "GET",
  "device-revoke": "POST",
  users: "GET, POST",
  user: "GET, PUT, DELETE",
};

const INTERNAL_METHODS: Record<Extract<PlayerOneAuthRoute["kind"], `internal-${string}`>, string> = {
  "internal-validate-token": "POST",
  "internal-user": "GET",
  "internal-health": "GET",
};

const READ_JSON_FAILED = Symbol("read-json-failed");

/**
 * The origin this request was made to, as the browser named it. The page that
 * calls the device-code route is served by this instance and carries the
 * person's own session, so its `Origin` header, or failing that the `Host` it
 * asked for, is what "this instance" means here. A proxy that rewrites neither
 * leaves it null, and only the loopback and extension shapes are then accepted.
 */
function requestOrigin(req: IncomingMessage): string | null {
  if (getSingleHeader(req, "origin")) {
    return originHeader(req);
  }
  const host = getSingleHeader(req, "host");
  if (!host) {
    return null;
  }
  const proto = getSingleHeader(req, "x-forwarded-proto")?.split(",")[0]?.trim() || "https";
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return null;
  }
}

/**
 * The page's origin as the browser's `Origin` header names it, or null when
 * the header is missing or is not an origin (`null` for an opaque one). The
 * `Host` is deliberately not a fallback here: this picks which configured
 * redirect URI a sign-out returns to, and only the page's own word is a
 * reason to pick one over the default.
 */
function originHeader(req: IncomingMessage): string | null {
  const origin = getSingleHeader(req, "origin");
  if (!origin) {
    return null;
  }
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}

function getSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function sendEmpty(res: ServerResponse, statusCode: number): void {
  res.statusCode = statusCode;
  res.end();
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader("Allow", allow);
  sendEmpty(res, 405);
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  if (!getSingleHeader(req, "origin")) {
    return;
  }
  res.setHeader("Access-Control-Allow-Origin", "*");
}

function sendCorsPreflight(req: IncomingMessage, res: ServerResponse, allow: string): void {
  const requestedMethod = getSingleHeader(req, "access-control-request-method");
  const requestedHeaders = getSingleHeader(req, "access-control-request-headers");
  res.setHeader("Access-Control-Allow-Methods", requestedMethod || allow);
  if (requestedHeaders) {
    res.setHeader("Access-Control-Allow-Headers", requestedHeaders);
  }
  sendEmpty(res, 204);
}

function parsePath(req: IncomingMessage): string | null {
  try {
    return new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    return null;
  }
}

/** The request's query string, with its leading `?`, or empty. `matchRoute` sees only the path. */
function parseQuery(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", "http://localhost").search;
  } catch {
    return "";
  }
}

/**
 * A top-level navigation's answer. `no-store`, because the Location carries a
 * one-time code or a state nonce that a cache must never hand to a later
 * visitor of the same URL.
 */
function sendRedirect(res: ServerResponse, location: string): void {
  res.statusCode = 302;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Location", location);
  res.end();
}

/**
 * The `/login` page under a configured redirect URI's origin (the flow's, or
 * the default where no flow exists), never one taken from the request, with
 * one query item.
 */
function loginPageUrl(redirectUri: string, name: "code" | "error", value: string): string {
  const target = new URL(playerOneOidcLoginUrl(redirectUri));
  target.searchParams.set(name, value);
  return target.toString();
}

/**
 * The error codes the login page knows. `access_denied` and `login_required`
 * are the auth server's own answers and pass through, because the page words
 * each ("no access to this instance", "sign in again"); everything else is
 * one failure the person can only retry.
 */
function mapSignInError(error: string): "access_denied" | "login_required" | "sign_in_failed" {
  return error === "access_denied" || error === "login_required" ? error : "sign_in_failed";
}

const OIDC_CODE_CHALLENGE_LENGTH = 43;
const OIDC_STATE_MAX_LENGTH = 256;
const OIDC_COMPLETION_CODE_MAX_LENGTH = 256;
/** How much of the auth server's free-text `error_description` one log line keeps. */
const OIDC_ERROR_DESCRIPTION_LOG_CHARS = 200;

function describeForLog(value: string | null): string {
  if (!value) {
    return "";
  }
  const clean = stripControlCharacters(value);
  return clean.length > OIDC_ERROR_DESCRIPTION_LOG_CHARS
    ? `${clean.slice(0, OIDC_ERROR_DESCRIPTION_LOG_CHARS)}...`
    : clean;
}

function decodeRouteId(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function matchRoute(pathname: string): PlayerOneAuthRoute | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  switch (path.toLowerCase()) {
    case "/health":
      return { kind: "health" };
    case "/api/auth/login":
      return { kind: "login" };
    case "/api/auth/refresh":
      return { kind: "refresh" };
    case "/api/auth/logout":
      return { kind: "logout" };
    case "/api/auth/logout-other-devices":
      return { kind: "logout-other-devices" };
    case "/api/auth/me":
      return { kind: "me" };
    case "/api/auth/device-code":
      return { kind: "device-code" };
    case "/api/auth/device-code/status":
      return { kind: "device-code-status" };
    case "/api/auth/device-code/decide":
      return { kind: "device-code-decide" };
    case "/api/auth/device-code/withdraw":
      return { kind: "device-code-withdraw" };
    case "/api/auth/device-exchange":
      return { kind: "device-exchange" };
    case "/api/auth/companion/bootstrap":
      return { kind: "companion-bootstrap" };
    case "/api/auth/companion/logout":
      return { kind: "companion-logout" };
    case "/api/auth/oidc/start":
      return { kind: "oidc-start" };
    case "/api/auth/oidc/callback":
      return { kind: "oidc-callback" };
    case "/api/auth/oidc/complete":
      return { kind: "oidc-complete" };
    case "/api/auth/gateway-status":
      return { kind: "gateway-status" };
    case "/api/users":
      return { kind: "users" };
    case "/internal/validate-token":
      return { kind: "internal-validate-token", internal: true };
    case "/internal/health":
      return { kind: "internal-health", internal: true };
  }

  const deviceMatch = /^\/api\/devices\/([^/]+)\/revoke$/i.exec(path);
  if (deviceMatch) {
    const id = decodeRouteId(deviceMatch[1]);
    return id === null ? null : { kind: "device-revoke", id };
  }
  const userMatch = /^\/api\/users\/([^/]+)$/i.exec(path);
  if (userMatch) {
    const id = decodeRouteId(userMatch[1]);
    return id === null ? null : { kind: "user", id };
  }
  const internalUserMatch = /^\/internal\/user\/([^/]+)$/i.exec(path);
  if (internalUserMatch) {
    const id = decodeRouteId(internalUserMatch[1]);
    return id === null ? null : { kind: "internal-user", internal: true, id };
  }
  return null;
}

function routeAllows(route: PlayerOneAuthRoute): string {
  return route.kind.startsWith("internal-")
    ? INTERNAL_METHODS[route.kind as keyof typeof INTERNAL_METHODS]
    : PUBLIC_METHODS[route.kind as keyof typeof PUBLIC_METHODS];
}

function methodAllowed(method: string, allow: string): boolean {
  return allow.split(", ").includes(method);
}

function isInternalRoute(route: PlayerOneAuthRoute): boolean {
  return "internal" in route && route.internal;
}

function constantTimeStringEqual(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function internalRequestAuthorized(req: IncomingMessage, secret: string, headerName: string): boolean {
  if (secret.length === 0) {
    return false;
  }
  const provided = getSingleHeader(req, headerName);
  return typeof provided === "string" && constantTimeStringEqual(provided, secret);
}

function getBearerToken(req: IncomingMessage): string | null {
  const authorization = getSingleHeader(req, "authorization");
  return authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : null;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getJsonValue(body: JsonObject, name: string): unknown {
  if (Object.hasOwn(body, name)) {
    return body[name];
  }
  const matchingKey = Object.keys(body).find((key) => key.toLowerCase() === name.toLowerCase());
  return matchingKey ? body[matchingKey] : undefined;
}

async function readJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
): Promise<JsonObject | typeof READ_JSON_FAILED> {
  const result = await readJsonBodyWithLimit(req, { maxBytes, emptyObjectOnEmpty: true });
  if (!result.ok) {
    if (result.code === "PAYLOAD_TOO_LARGE") {
      sendJson(res, 413, { error: "Payload too large" });
    } else if (result.code === "REQUEST_BODY_TIMEOUT") {
      sendJson(res, 408, { error: "Request body timeout" });
    } else {
      sendJson(res, 400, { error: "Invalid request" });
    }
    return READ_JSON_FAILED;
  }
  if (!isJsonObject(result.value)) {
    sendJson(res, 400, { error: "Invalid request" });
    return READ_JSON_FAILED;
  }
  return result.value;
}

const INVALID_BOOTSTRAP_ROLE = Symbol("invalid-bootstrap-role");

/**
 * The gateway role a login or refresh wants its bootstrap token for.
 *
 * An absent `role` means `operator`, the profile browsers have always been
 * given. Anything that is not one of the two gateway roles is a bad request,
 * never a silent fallback: a companion asking for `node` must not be handed
 * operator scopes because it misspelled the role.
 */
function resolveBootstrapRole(body: JsonObject): GatewayRole | typeof INVALID_BOOTSTRAP_ROLE {
  const raw = getJsonValue(body, "role");
  if (raw === undefined) {
    return DEFAULT_PLAYER_ONE_AUTH_BOOTSTRAP_ROLE;
  }
  return parseGatewayRole(raw) ?? INVALID_BOOTSTRAP_ROLE;
}

/**
 * Browser sign-in for a desktop companion, validated exactly once, here.
 *
 * Everything below is checked against the published contract rather than
 * merely parsed: a state nonce of the agreed size, an S256 challenge of the
 * agreed length, one of the two redirects the browser is allowed to be sent
 * to, a device name short enough to render, and one of the platforms. A
 * request that misses any of them mints nothing.
 */
const DEVICE_CODE_STATE_MIN_LENGTH = 16;
const DEVICE_CODE_STATE_MAX_LENGTH = 128;
const DEVICE_CODE_CHALLENGE_LENGTH = 43;
const DEVICE_CODE_VERIFIER_MIN_LENGTH = 43;
const DEVICE_CODE_VERIFIER_MAX_LENGTH = 128;
const DEVICE_CODE_DEVICE_ID_MAX_LENGTH = 200;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]+$/;

/**
 * The one other destination: the address a Chromium extension is given in
 * place of a loopback listener, which it cannot open.
 *
 * `<id>.chromiumapp.org` is not a site. The browser reserves that name for the
 * extension whose id it spells, intercepts the navigation itself and never
 * puts the request on the network -- and the name resolves nowhere, so a code
 * sent there reaches that one extension and no server at all.
 *
 * The shape is pinned to exactly that because this predicate is the whole of
 * the open-redirect guard. The approving page navigates to whatever passes
 * here carrying a live authorisation code, and whoever composed the request
 * also chose the PKCE challenge, so a host that merely looks like the real one
 * (`chromiumapp.org.evil.test`) is that user's sign-in handed to whoever
 * asked. A port, credentials, a query, a fragment, a deeper subdomain or the
 * bare domain are therefore refused rather than tidied away: none of them is
 * something the browser hands an extension. The host is
 * `DEVICE_CODE_EXTENSION_REDIRECT_HOST`, beside the code's grant in
 * `infra/device-code.ts`; this is Chromium's extension id alphabet, exactly 32
 * characters of `a` to `p`, restricted to the known Sidekick extension origins
 * in `infra/sidekick-extension-ids.ts`.
 */
export const DEVICE_CODE_EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

function isDeviceCodePlatform(value: unknown): value is DeviceCodePlatform {
  return typeof value === "string" && (DEVICE_CODE_PLATFORMS as readonly string[]).includes(value);
}

function isBase64UrlOfLength(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max && BASE64URL_PATTERN.test(value);
}

function isLoopbackRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" && (DEVICE_CODE_REDIRECT_HOSTS as readonly string[]).includes(url.hostname.toLowerCase())
  );
}

function isExtensionRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.search !== "" || url.hash !== "") {
    return false;
  }
  const [id, ...domain] = url.hostname.split(".");
  return (
    domain.join(".") === DEVICE_CODE_EXTENSION_REDIRECT_HOST &&
    DEVICE_CODE_EXTENSION_ID_PATTERN.test(id) &&
    isSidekickExtensionOrigin(`chrome-extension://${id}`)
  );
}

/** Either destination, and nothing else; the two above say why each is safe. */
/**
 * The third shape, and the one a browser extension really uses: this instance's
 * own `/connect-device` page, with the code in its query.
 *
 * An extension cannot listen on a loopback port, and Chromium refuses a web
 * page's navigation to an extension's own page however web-accessible it is
 * (measured 2026-09-20: "This page has been blocked by Chromium"), which is
 * what the `chromiumapp.org` address above is for. But that address resolves
 * nowhere, so the person is left looking at a network error while the
 * extension reads the code off the address bar, and only
 * `chrome.identity.launchWebAuthFlow` makes it pleasant, in a window with none
 * of their extensions, cookies or password manager in it (operator,
 * 2026-09-20).
 *
 * So the page may send the browser back to itself in an ordinary tab. It is
 * the same origin that served the page and took the approval, so there is no
 * redirect out of this instance to be open about, and the code lands on the
 * one origin that issued it. The extension reads it from the tab it opened,
 * which it may do because the person granted it host access to this instance
 * at sign in, and closes the tab.
 *
 * A computer may ask for this shape too, when it has no browser of its own: a
 * server signing in from a terminal. The page then shows the person the code
 * to paste back, and the code buys a node pairing alone (`deviceCodeGrantFor`).
 */
function isSelfReturnUri(value: unknown, ownOrigin: string | null): value is string {
  return typeof value === "string" && isSelfReturnRedirect(value, ownOrigin);
}

/**
 * The fourth shape: the Sidekick phone app's own address, taken only from a
 * request that says it is a phone. A computer or an extension that names it is
 * asking for a code to be sent somewhere it cannot be listening.
 */
function isPhoneAppRedirectUri(value: unknown, platform: unknown): value is string {
  return (
    typeof value === "string" && isAppRedirect(value) && isDeviceCodePlatform(platform) && isPhonePlatform(platform)
  );
}

function isDesktopLoopbackRedirectUri(value: unknown, platform: unknown): value is string {
  return isLoopbackRedirectUri(value) && isDeviceCodePlatform(platform) && isDesktopPlatform(platform);
}

function isDeviceCodeRedirectUri(value: unknown, ownOrigin: string | null, platform: unknown): value is string {
  return (
    isDesktopLoopbackRedirectUri(value, platform) ||
    isExtensionRedirectUri(value) ||
    isSelfReturnUri(value, ownOrigin) ||
    isPhoneAppRedirectUri(value, platform)
  );
}

function parseDeviceCodeRequest(
  body: JsonObject,
  ownOrigin: string | null,
): Omit<PlayerOneAuthDeviceCodeRequest, "userId"> | null {
  const state = getJsonValue(body, "state");
  const challenge = getJsonValue(body, "codeChallenge");
  const redirectUri = getJsonValue(body, "redirectUri");
  const deviceNameValue = getJsonValue(body, "deviceName");
  const platform = getJsonValue(body, "platform");
  if (!isBase64UrlOfLength(state, DEVICE_CODE_STATE_MIN_LENGTH, DEVICE_CODE_STATE_MAX_LENGTH)) {
    return null;
  }
  if (!isBase64UrlOfLength(challenge, DEVICE_CODE_CHALLENGE_LENGTH, DEVICE_CODE_CHALLENGE_LENGTH)) {
    return null;
  }
  if (!isDeviceCodeRedirectUri(redirectUri, ownOrigin, platform)) {
    return null;
  }
  if (typeof deviceNameValue !== "string") {
    return null;
  }
  const deviceName = deviceNameValue.trim();
  if (deviceName.length === 0 || deviceName.length > DEVICE_CODE_DEVICE_NAME_MAX_LENGTH) {
    return null;
  }
  if (!isDeviceCodePlatform(platform)) {
    return null;
  }
  // Fail closed: a request that asks to wait for approval and is not a phone
  // app's is refused, never issued as a code that signs in at once.
  const approveAfterClaimValue = getJsonValue(body, "approveAfterClaim");
  if (approveAfterClaimValue !== undefined && typeof approveAfterClaimValue !== "boolean") {
    return null;
  }
  const approveAfterClaim = approveAfterClaimValue === true;
  if (approveAfterClaim && !(isPhonePlatform(platform) && isAppRedirect(redirectUri))) {
    return null;
  }
  const takenInPageValue = getJsonValue(body, "takenInPage");
  if (takenInPageValue !== undefined && typeof takenInPageValue !== "boolean") {
    return null;
  }
  if (takenInPageValue !== undefined && !(platform === "browser" && isSelfReturnRedirect(redirectUri, ownOrigin))) {
    return null;
  }
  return {
    state,
    challenge,
    redirectUri,
    deviceName,
    platform,
    ownOrigin,
    ...(approveAfterClaim ? { approveAfterClaim } : {}),
    ...(takenInPageValue !== undefined ? { takenInPage: takenInPageValue } : {}),
  };
}

function isCodeVerifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= DEVICE_CODE_VERIFIER_MIN_LENGTH &&
    value.length <= DEVICE_CODE_VERIFIER_MAX_LENGTH &&
    PKCE_VERIFIER_PATTERN.test(value)
  );
}

function isOptionalDeviceId(value: unknown): value is string | undefined | null {
  if (value === undefined || value === null) {
    return true;
  }
  return typeof value === "string" && value.length <= DEVICE_CODE_DEVICE_ID_MAX_LENGTH;
}

function basicUser(user: PlayerOneAuthUser): Pick<PlayerOneAuthUser, "id" | "username" | "role"> {
  return { id: user.id, username: user.username, role: user.role };
}

async function validateSessionToken(
  token: string | null,
  service: PlayerOneAuthService,
  isDeviceRevoked: (deviceId: string) => boolean | Promise<boolean>,
  routeLabel: string,
): Promise<PlayerOneAuthUser | null> {
  if (!token) {
    return null;
  }
  const boundDeviceId = service.getDeviceIdForToken(token);
  if (boundDeviceId && (await isDeviceRevoked(boundDeviceId))) {
    service.revokeToken(token);
    await service.whenSessionsPersisted();
    logWarn(`player-one-auth: ${routeLabel} refused for revoked device ${describeForLog(boundDeviceId)}`);
    return null;
  }
  return service.validateToken(token);
}

async function validateSessionUser(
  req: IncomingMessage,
  service: PlayerOneAuthService,
  isDeviceRevoked: (deviceId: string) => boolean | Promise<boolean>,
  routeLabel: string,
): Promise<PlayerOneAuthUser | null> {
  const token = getBearerToken(req); // secret-scan-ok: runtime request credential
  return await validateSessionToken(token, service, isDeviceRevoked, routeLabel);
}

async function adminUser(
  req: IncomingMessage,
  service: PlayerOneAuthService,
  isDeviceRevoked: (deviceId: string) => boolean | Promise<boolean>,
  routeLabel: string,
): Promise<PlayerOneAuthUser | null> {
  const user = await validateSessionUser(req, service, isDeviceRevoked, routeLabel);
  return user?.role === "admin" ? user : null;
}

async function defaultReadinessReader(path: string): Promise<unknown> {
  const raw = await readFile(path, "utf8");
  return raw.trim().length > 0 ? (JSON.parse(raw) as unknown) : null;
}

function getCaseInsensitiveProperty(body: JsonObject, name: string): unknown {
  const matchingKey = Object.keys(body).find((key) => key.toLowerCase() === name.toLowerCase());
  return matchingKey ? body[matchingKey] : undefined;
}

function parseWarmupState(value: unknown): GatewayWarmupState | null {
  if (!isJsonObject(value)) {
    return null;
  }
  const statusValue = getCaseInsensitiveProperty(value, "status");
  const elapsedValue = getCaseInsensitiveProperty(value, "elapsedMs");
  const errorValue = getCaseInsensitiveProperty(value, "error");
  return {
    status: typeof statusValue === "string" ? statusValue : "idle",
    elapsedMs: typeof elapsedValue === "number" && Number.isInteger(elapsedValue) ? elapsedValue : null,
    error: typeof errorValue === "string" ? errorValue : null,
  };
}

const WARMUP_READ_TIMED_OUT = Symbol("warmup-read-timed-out");

function delayTimedOut(ms: number): Promise<typeof WARMUP_READ_TIMED_OUT> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(WARMUP_READ_TIMED_OUT), ms);
    timer.unref?.();
  });
}

function isTerminalWarmupStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized === "ready" || normalized === "failed";
}

/**
 * What a bounded read of the readiness file answered. `timedOut` is kept apart
 * from an unreadable file on purpose: the read is asynchronous and raced
 * against a timer, and on a booting gateway the event loop stalls for longer
 * than the timer (the boot steps run synchronously for seconds), so when the
 * loop resumes the timer fires before the completed read is seen. That says
 * nothing about the file. The 0.3.230 roll read a pair written 1.2 s earlier
 * as "unreadable" this way, on every tenant, and rewrote it.
 */
type WarmupFileRead = { state: GatewayWarmupState | null; timedOut: boolean };

async function readWarmupState(
  reader: PlayerOneAuthReadinessReader,
  path: string,
  timeoutMs: number,
): Promise<WarmupFileRead> {
  try {
    const read = Promise.resolve(reader(path));
    // A stalled read must not surface as an unhandled rejection after the
    // timeout below has already answered the probe.
    read.catch(() => {});
    const value = timeoutMs > 0 ? await Promise.race([read, delayTimedOut(timeoutMs)]) : await read;
    if (value === WARMUP_READ_TIMED_OUT) {
      return { state: null, timedOut: true };
    }
    return { state: parseWarmupState(value), timedOut: false };
  } catch {
    return { state: null, timedOut: false };
  }
}

/**
 * The same pair the handshake puts in its hello document: `version` is the
 * runtime service version (PLAYER_ONE_VERSION-overridable), the commit is the
 * runtime's own build stamp. Kept identical so a client polling `/health` and a
 * client reading `hello-ok` never disagree about which gateway they are on.
 */
function defaultBuildIdentity(): PlayerOneAuthBuildIdentity {
  return { version: resolveRuntimeServiceVersion(), commit: getPlayerOneBuildInfo().commit };
}

async function handleHealth(params: {
  res: ServerResponse;
  readWarmup: () => Promise<GatewayWarmupState | null>;
  now: () => Date;
  buildIdentity: () => PlayerOneAuthBuildIdentity;
}): Promise<void> {
  const warmup = await params.readWarmup();
  const normalizedStatus = warmup?.status.toLowerCase();
  const timestamp = params.now().toISOString();
  const { version, commit } = params.buildIdentity();
  if (warmup && normalizedStatus === "ready") {
    sendJson(params.res, 200, {
      ready: true,
      status: "healthy",
      gateway: "ready",
      warmup: warmup.status,
      elapsedMs: warmup.elapsedMs,
      timestamp,
      version,
      commit,
    });
    return;
  }
  if (warmup && normalizedStatus === "failed") {
    sendJson(params.res, 503, {
      ready: false,
      status: "unhealthy",
      gateway: "warm-up failed",
      warmup: warmup.status,
      error: warmup.error,
      elapsedMs: warmup.elapsedMs,
      timestamp,
      version,
      commit,
    });
    return;
  }
  sendJson(params.res, 503, {
    ready: false,
    status: "starting",
    gateway: "warming up",
    warmup: warmup?.status ?? "starting",
    elapsedMs: warmup?.elapsedMs ?? null,
    timestamp,
    version,
    commit,
  });
}

async function handleAuthRoute(params: {
  route: PlayerOneAuthRoute;
  req: IncomingMessage;
  res: ServerResponse;
  service: PlayerOneAuthService;
  maxJsonBodyBytes: number;
  gatewayProbe: PlayerOneAuthGatewayProbe;
  resolveLoginClient: (req: IncomingMessage) => LoginClient;
  loginThrottle: LoginThrottle;
  deviceExchangeThrottle: DeviceExchangeThrottle;
  isDeviceRevoked: (deviceId: string) => boolean | Promise<boolean>;
  oidc: PlayerOneOidcClient | null;
  platformDeviceSignIn: boolean;
  now: () => Date;
}): Promise<void> {
  const { route, req, res, service, oidc } = params;
  if (route.kind === "login") {
    if (oidc) {
      // Before the body, the throttle and any hashing: with the platform
      // signing people in there is no password here to check, and the page
      // reads this code to say so.
      sendJson(res, 403, { error: "password_login_disabled" });
      return;
    }
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const client = params.resolveLoginClient(req);
    const username = getJsonValue(body, "username");
    const password = getJsonValue(body, "password"); // secret-scan-ok: authenticated request input
    const deviceId = getJsonValue(body, "deviceId");
    if (typeof username !== "string" || typeof password !== "string") {
      logWarn(`player-one-auth: login failed (missing_credentials) via=${client.via}`);
      sendEmpty(res, 401);
      return;
    }
    if (deviceId !== undefined && deviceId !== null && typeof deviceId !== "string") {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const bootstrapRole = resolveBootstrapRole(body);
    if (bootstrapRole === INVALID_BOOTSTRAP_ROLE) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    // Counted, and refused in enforce mode, before the password is hashed:
    // see player-one-auth-login-throttle.ts.
    const account = params.loginThrottle.hashAccount(username);
    const admitted = params.loginThrottle.admit({ client, username });
    if (admitted.kind === "throttled") {
      // The sign-in page words the wait from `retryAfterSeconds`.
      const retryAfterSeconds = Math.max(1, Math.ceil(admitted.retryAfterMs / 1000));
      logWarn(
        `player-one-auth: login refused (throttled) account=${account} via=${client.via} retryAfterSeconds=${retryAfterSeconds}`,
      );
      res.setHeader("Retry-After", String(retryAfterSeconds));
      sendJson(res, 429, { error: "Too many sign-in attempts", retryAfterSeconds });
      return;
    }
    if (admitted.kind === "busy") {
      logWarn(`player-one-auth: login refused (busy) account=${account} via=${client.via}`);
      res.setHeader("Retry-After", "1");
      sendJson(res, 503, { error: "Busy" });
      return;
    }
    const session = await admitted.attempt.verify(() => service.login(username, password, deviceId));
    if (!session) {
      admitted.attempt.failed();
      logWarn(`player-one-auth: login failed (invalid_credentials) account=${account} via=${client.via}`);
      sendEmpty(res, 401);
      return;
    }
    admitted.attempt.succeeded();
    const loginDeviceId =
      typeof deviceId === "string" && deviceId.trim().length > 0 ? describeForLog(deviceId.trim()) : "(none)";
    logInfo(
      `player-one-auth: login succeeded user=${describeForLog(session.user.username)} (${session.user.id}) role=${session.user.role} device=${loginDeviceId} via=${client.via}`,
    );
    sendJson(res, 200, {
      token: session.token, // secret-scan-ok: generated runtime session token
      bootstrapToken: await service.issueBootstrapToken(bootstrapRole, undefined, {
        userId: session.user.id,
        signInMethod: "password",
      }),
      // Echo the profile the token was minted for. A client that asks for
      // `node` can then tell a runtime that honored the request from an older
      // one that ignored it and returned an operator bootstrap.
      bootstrapRole,
      gatewayUrl: service.gatewayUrl,
      // How long the session token lives from now, so a browser can renew it
      // before it lapses without keeping its own copy of the lifetime.
      expiresInMs: service.sessionLifetimeMs,
      user: basicUser(session.user),
    });
    return;
  }

  if (route.kind === "refresh") {
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const bootstrapRole = resolveBootstrapRole(body);
    if (bootstrapRole === INVALID_BOOTSTRAP_ROLE) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const token = getBearerToken(req); // secret-scan-ok: runtime request credential
    if (!token) {
      sendEmpty(res, 401);
      return;
    }
    const boundDeviceId = service.getDeviceIdForToken(token);
    if (boundDeviceId && (await params.isDeviceRevoked(boundDeviceId))) {
      service.revokeToken(token);
      await service.whenSessionsPersisted();
      logWarn(`player-one-auth: session refresh refused for revoked device ${describeForLog(boundDeviceId)}`);
      sendEmpty(res, 401);
      return;
    }
    const session = service.refreshToken(token);
    if (!session) {
      sendEmpty(res, 401);
      return;
    }
    const refreshSignInMethod = service.getPlatformSession(session.token) ? "oidc" : "password";
    sendJson(res, 200, {
      token: session.token, // secret-scan-ok: generated runtime session token
      // The session token is per user and per browser device, not per gateway
      // role: it binds the user record and the optional deviceId, and nothing
      // about the bootstrap profile a previous call asked for. Either role is
      // therefore issuable on refresh, exactly as it is on login.
      bootstrapToken: await service.issueBootstrapToken(bootstrapRole, undefined, {
        userId: session.user.id,
        signInMethod: refreshSignInMethod,
      }),
      bootstrapRole,
      gatewayUrl: service.gatewayUrl,
      expiresInMs: service.sessionLifetimeMs,
      user: basicUser(session.user),
    });
    return;
  }

  if (route.kind === "device-code") {
    // The signed-in browser is the authorisation here: the page has just shown
    // the user which computer is asking, and this call is their answer. The
    // code is bound to that session's user, never to a user id in the body.
    const user = await validateSessionUser(req, service, params.isDeviceRevoked, "device code");
    if (!user) {
      sendEmpty(res, 401);
      return;
    }
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const request = parseDeviceCodeRequest(body, requestOrigin(req));
    if (!request) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const code = await service.issueDeviceCode({ userId: user.id, ...request });
    if (!code) {
      logWarn(`player-one-auth: device code could not be stored for user ${user.id}`);
      sendJson(res, 503, { error: "Device code unavailable" });
      return;
    }
    logInfo(
      `player-one-auth: device code issued for user ${user.username} (${user.id}), device "${request.deviceName}" on ${request.platform}`,
    );
    sendJson(res, 200, { code });
    return;
  }

  if (
    route.kind === "device-code-status" ||
    route.kind === "device-code-decide" ||
    route.kind === "device-code-withdraw"
  ) {
    // The page that showed a phone's QR code, signed in as the person who
    // made it: it asks whether a phone has scanned it, and answers for it.
    const user = await validateSessionUser(req, service, params.isDeviceRevoked, route.kind);
    if (!user) {
      sendEmpty(res, 401);
      return;
    }
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const code = getJsonValue(body, "code");
    if (typeof code !== "string" || code.length === 0 || code.length > 200) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    if (route.kind === "device-code-status") {
      sendJson(res, 200, await service.deviceCodeStatus({ code, userId: user.id }));
      return;
    }
    if (route.kind === "device-code-withdraw") {
      // "New code" or the page left: the old picture stops signing anyone in.
      sendJson(res, 200, { ok: await service.withdrawDeviceCode({ code, userId: user.id }) });
      return;
    }
    const approve = getJsonValue(body, "approve");
    if (typeof approve !== "boolean") {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const decided = await service.decideDeviceCode({ code, userId: user.id, approve });
    if (!decided) {
      sendJson(res, 404, { ok: false });
      return;
    }
    logInfo(
      `player-one-auth: phone QR code ${approve ? "approved" : "denied"} by user ${user.username} (${user.id}), ` +
        `device "${decided.deviceName}" id ${decided.deviceId ?? "(none)"}`,
    );
    sendJson(res, 200, { ok: true });
    return;
  }

  if (route.kind === "device-exchange") {
    // No bearer: the companion holds the code and the verifier, and nothing
    // else. Possession of both is the proof, and the code is spent either way.
    const client = params.resolveLoginClient(req);
    const exchangeAdmitted = params.deviceExchangeThrottle.admit({ client });
    if (exchangeAdmitted.kind === "throttled") {
      const retryAfterSeconds = Math.max(1, Math.ceil(exchangeAdmitted.retryAfterMs / 1000));
      logWarn(
        `player-one-auth: device code exchange refused (throttled:${exchangeAdmitted.reason}) via=${client.via} retryAfterSeconds=${retryAfterSeconds}`,
      );
      res.setHeader("Retry-After", String(retryAfterSeconds));
      sendJson(res, 429, { error: "Too many device exchange attempts", retryAfterSeconds });
      return;
    }
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      exchangeAdmitted.attempt.failed();
      return;
    }
    const code = getJsonValue(body, "code");
    const codeVerifier = getJsonValue(body, "codeVerifier"); // secret-scan-ok: authenticated request input
    const deviceId = getJsonValue(body, "deviceId");
    if (typeof code !== "string" || !isCodeVerifier(codeVerifier) || !isOptionalDeviceId(deviceId)) {
      exchangeAdmitted.attempt.failed();
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const deviceNameValue = getJsonValue(body, "deviceName");
    const redeemed = await service.redeemDeviceCode({
      code,
      codeVerifier,
      deviceId: typeof deviceId === "string" ? deviceId : null,
      deviceName: typeof deviceNameValue === "string" ? deviceNameValue : null,
    });
    if (!redeemed.ok && redeemed.reason === "pending") {
      exchangeAdmitted.attempt.pending();
      // A phone's QR code waits for the person to approve this phone on the
      // page that showed it. The phone asks again; nothing is spent. It shows
      // the confirmation code, and the page shows the same digits beside its
      // name, so the person approves the phone in their hand.
      if (redeemed.newClaim) {
        logInfo(
          `player-one-auth: phone QR code claimed by device "${redeemed.claim.deviceName}" ` +
            `id ${redeemed.claim.deviceId ?? "(none)"}, waiting for approval`,
        );
      }
      sendJson(res, 202, {
        status: "pending",
        retryAfterMs: 2000,
        confirmationCode: redeemed.claim.confirmationCode,
      });
      return;
    }
    if (!redeemed.ok) {
      exchangeAdmitted.attempt.failed();
      // One answer for a bad code, a wrong verifier, a replay and an expiry:
      // the caller learns only that this attempt bought nothing.
      logWarn(`player-one-auth: device code exchange refused (${redeemed.reason})`);
      sendJson(res, 400, { error: "Invalid or expired code" });
      return;
    }
    const user = service.getUser(redeemed.record.userId);
    if (!user) {
      exchangeAdmitted.attempt.failed();
      logWarn(`player-one-auth: device code exchange found no user ${redeemed.record.userId}`);
      sendJson(res, 400, { error: "Invalid or expired code" });
      return;
    }
    exchangeAdmitted.attempt.succeeded();
    // The code's grant, recorded when it was issued, says what else it buys:
    // a code a person carried here by hand buys the node pairing alone.
    const { grant } = redeemed.record;
    const mintsOperator = grant.includes("operator");
    const companionDeviceId = typeof deviceId === "string" && deviceId.trim().length > 0 ? deviceId.trim() : null;
    // A phone signed in from a QR code connects as the one device it claimed
    // the code with, so everything the exchange mints pairs that device alone:
    // Revoke and Forget on it then reach all of it. Any companion that names a
    // device id also binds its node bootstrap token to that device id.
    const claimedDevice = redeemed.record.claim?.deviceId ?? undefined;
    const nodeDevice = claimedDevice ?? companionDeviceId ?? undefined;
    const signInMethod = redeemed.record.signInMethod ?? "unknown";
    // What the person's sign-ins ended since the code was made, the code no longer buys.
    const person = { userId: user.id, grantedAtMs: redeemed.record.ts, signInMethod };
    const bootstrapToken = await service.issueBootstrapToken("node", nodeDevice, person);
    const operatorBootstrapToken = mintsOperator // secret-scan-ok: minted at runtime
      ? await service.issueBootstrapToken("operator", claimedDevice, person)
      : null;
    if (!bootstrapToken || (mintsOperator && !operatorBootstrapToken)) {
      // The code is already spent, so the companion signs in again rather than
      // retrying: handing back a half-usable pairing would be worse.
      logWarn(`player-one-auth: device code exchange could not mint bootstrap tokens for user ${user.id}`);
      sendJson(res, 503, { error: "Bootstrap unavailable" });
      return;
    }
    // The renewal key is what makes this sign-in outlive its bootstrap tokens,
    // and it is bound to the pairing, so a companion that named no device gets
    // none: there would be nothing to revoke it with.
    const renewalDeviceId = grant.includes("renewal-key") ? companionDeviceId : null;
    const companionKey = renewalDeviceId
      ? await service.issueCompanionKey({
          userId: user.id,
          deviceId: renewalDeviceId,
          grantedAtMs: person.grantedAtMs,
          signInMethod,
          ...(claimedDevice ? { deviceBound: true } : {}),
        })
      : null;
    if (renewalDeviceId && !companionKey) {
      // The bootstrap tokens are already minted and the code is spent, so the
      // companion still pairs; it simply has to sign in again next time.
      logWarn(`player-one-auth: companion renewal key could not be issued for device ${companionDeviceId}`);
    } else if (companionKey) {
      logInfo(`player-one-auth: companion renewal key issued for user ${user.id}, device ${companionDeviceId}`);
    }
    const deviceIdSuffix = companionDeviceId ? ` id ${companionDeviceId}` : "";
    logInfo(
      `player-one-auth: device code redeemed for user ${user.username} (${user.id}), ` +
        `device "${redeemed.record.claim?.deviceName ?? redeemed.record.deviceName}"${deviceIdSuffix}, grant ${grant.join("+")}`,
    );
    sendJson(res, 200, {
      gatewayUrl: service.gatewayUrl,
      user: { id: user.id, username: user.username },
      bootstrapToken, // secret-scan-ok: generated single-use bootstrap token
      bootstrapRole: "node",
      ...(operatorBootstrapToken ? { operatorBootstrapToken } : {}), // secret-scan-ok: generated single-use bootstrap token
      ...(companionKey ? { companionKey } : {}), // secret-scan-ok: generated renewal key
    });
    return;
  }

  if (route.kind === "companion-bootstrap") {
    // A signed-in companion renewing itself. The bearer is its renewal key, not
    // a session token: sessions live in memory and die with the gateway, which
    // is the whole reason this route exists.
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const bootstrapRole = resolveBootstrapRole(body);
    if (bootstrapRole === INVALID_BOOTSTRAP_ROLE) {
      // Checked before the key, exactly as refresh does: a malformed request is
      // a malformed request whoever sent it.
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const companionKey = getBearerToken(req); // secret-scan-ok: runtime request credential
    const holder = companionKey ? await service.redeemCompanionKey(companionKey) : null;
    if (!holder) {
      // One answer for no key, an unknown key, a revoked key, a key whose device
      // is not paired and a key whose user is gone: the caller learns only that
      // it has to sign in again.
      logWarn("player-one-auth: companion bootstrap refused (unknown, revoked or unpaired renewal key)");
      sendEmpty(res, 401);
      return;
    }
    const { user } = holder;
    // A node bootstrap always binds to the companion device that holds this key;
    // a device-bound key (a phone signed in from a QR code) binds operator
    // bootstraps to that device too, so it cannot seed a pairing that Revoke on
    // its own device would miss.
    const targetDeviceId = bootstrapRole === "node" ? holder.deviceId : holder.boundDeviceId;
    const bootstrapToken = await service.issueBootstrapToken(bootstrapRole, targetDeviceId, {
      userId: user.id,
      grantedAtMs: holder.presentedAtMs,
      signInMethod: holder.signInMethod,
    });
    if (!bootstrapToken) {
      logWarn(`player-one-auth: companion bootstrap could not be minted for user ${user.id}`);
      sendJson(res, 503, { error: "Bootstrap unavailable" });
      return;
    }
    logInfo(
      `player-one-auth: companion bootstrap issued for user ${user.username} (${user.id}), role ${bootstrapRole}`,
    );
    sendJson(res, 200, {
      bootstrapToken, // secret-scan-ok: generated single-use bootstrap token
      bootstrapRole,
      gatewayUrl: service.gatewayUrl,
      user: basicUser(user),
    });
    return;
  }

  if (route.kind === "companion-logout") {
    // Signing out of the companion. This is the one call that ends the standing
    // authority; everything else about the device is the pairing store's.
    const companionKey = getBearerToken(req); // secret-scan-ok: runtime request credential
    if (!companionKey) {
      sendEmpty(res, 401);
      return;
    }
    const revoked = await service.revokeCompanionKey(companionKey);
    logInfo(`player-one-auth: companion renewal key ${revoked ? "revoked on sign-out" : "not found on sign-out"}`);
    sendJson(res, 200, { revoked });
    return;
  }

  if (route.kind === "oidc-start" || route.kind === "oidc-callback" || route.kind === "oidc-complete") {
    if (!oidc) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    await handleOidcRoute({
      route,
      req,
      res,
      service,
      oidc,
      maxJsonBodyBytes: params.maxJsonBodyBytes,
      resolveLoginClient: params.resolveLoginClient,
      now: params.now,
    });
    return;
  }

  if (route.kind === "logout") {
    const token = getBearerToken(req); // secret-scan-ok: runtime request credential
    let endSessionUrl: string | undefined;
    if (token) {
      // Read before the revocation takes the record away: sign-out needs the
      // ID token for the auth server and the refresh token to revoke there.
      const platform = oidc ? service.getPlatformSession(token) : null;
      await service.signOut(token);
      // Durable before the answer. A restart between the two would bring back
      // the session the person just ended, and they would have no way to know.
      await service.whenSessionsPersisted();
      if (platform && oidc) {
        try {
          // The page signing out is sent back to its own `/login` when its
          // origin is one of the configured redirect URIs (the dev server,
          // say), else to the default's. The header only picks from the
          // configured list; it is never itself a destination.
          const redirectUri = selectPlayerOneOidcRedirectUri(oidc.redirectUris, originHeader(req));
          endSessionUrl = await oidc.buildEndSessionUrl({
            idToken: platform.idToken, // secret-scan-ok: ID token hint for the end-session request
            state: oidc.randomState(),
            redirectUri,
          });
        } catch (error) {
          // The local session is gone either way; the auth server session
          // outlives it until it lapses, and the next sign-in is silent.
          logWarn(`player-one-auth: end-session URL could not be built on sign-out: ${describeError(error)}`);
        }
        if (platform.refreshToken) {
          // Best effort, and not awaited: the person is signing out now, not
          // after the platform's timeout.
          void oidc.revoke(platform.refreshToken).catch((error: unknown) => {
            logWarn(`player-one-auth: platform refresh token revocation failed on sign-out: ${describeError(error)}`);
          });
        }
      }
    }
    sendJson(res, 200, { message: "Logged out", ...(endSessionUrl ? { endSessionUrl } : {}) });
    return;
  }

  if (route.kind === "logout-other-devices") {
    const token = getBearerToken(req); // secret-scan-ok: runtime request credential
    const user = await validateSessionToken(token, service, params.isDeviceRevoked, "logout other devices");
    if (!user || !token) {
      sendEmpty(res, 401);
      return;
    }
    const outcome = await service.signOutOtherDevices(token);
    if (outcome === "invalid_session") {
      sendEmpty(res, 401);
      return;
    }
    if (outcome === "incomplete") {
      sendJson(res, 503, { error: OTHER_DEVICES_NOT_SIGNED_OUT_ERROR });
      return;
    }
    logInfo(`player-one-auth: signed out other devices for user ${describeForLog(user.username)} (${user.id})`);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (route.kind === "me") {
    const user = await validateSessionUser(req, service, params.isDeviceRevoked, "session profile");
    if (!user) {
      sendEmpty(res, 401);
      return;
    }
    sendJson(res, 200, basicUser(user));
    return;
  }

  if (route.kind === "gateway-status") {
    let gatewayReachable = false;
    try {
      gatewayReachable = await params.gatewayProbe();
    } catch {
      gatewayReachable = false;
    }
    // The gateway's address beside its reachability. Not a secret: every
    // login answer carries it. A page framed by the Sidekick extension checks
    // the gateway a sign-in seed names against this before it stores the
    // seed (ui/src/lib/sidekick-frame.ts), because on a tenant the site and the
    // gateway are on different hosts and the page has no other way to know
    // which host is its own.
    //
    // `signIn` is how the login page learns which form to show. With the
    // platform signing people in, the probe runs discovery on first use and
    // says whether sign-in is possible right now, so a broken registration
    // reads "temporarily unavailable" rather than a button that goes nowhere.
    //
    // `deviceCode.platforms` is what may sign in from a signed-in browser
    // (`/connect-device`). A companion reads it before it offers that path, so
    // a phone app on an instance from before phones were taken offers a
    // password alone and not a button the instance would refuse.
    // `deviceCode.appRedirects` is every address a phone app may collect its
    // code at, so an app asks for the verified https link only where it is taken.
    //
    // `platformToken` says a phone signed in to the platform can connect here with an instance token
    // (`platform-token.ts`). This gateway takes one while `gateway.auth.platformDeviceSignIn` lets it (by default
    // whenever the platform signs people in), but a phone can only get one from a platform that mints it, so it is true
    // only while the issuer's discovery lists the token-exchange grant, and false while discovery is unavailable. A phone reads it before it sends a token, because a gateway from before
    // them refuses the unknown field as invalid connect params, and on false it keeps to pairing.
    const deviceCode = { platforms: [...DEVICE_CODE_PLATFORMS], appRedirects: [...DEVICE_CODE_APP_REDIRECTS] };
    const signIn = oidc
      ? {
          methods: ["platform"],
          platform: await oidc.probe(),
          platformToken: params.platformDeviceSignIn && (await oidc.offersTokenExchange()), // secret-scan-ok: a boolean
          deviceCode,
        }
      : { methods: ["password"], deviceCode };
    const selfHosted = process.env.PLAYER_ONE_DEPLOY === "compose" ? { selfHosted: true as const } : {};
    sendJson(res, 200, { gatewayReachable, gatewayUrl: service.gatewayUrl, signIn, ...selfHosted });
    return;
  }

  if (route.kind === "device-revoke") {
    if (!(await adminUser(req, service, params.isDeviceRevoked, "device revoke"))) {
      sendEmpty(res, 401);
      return;
    }
    service.revokeDevice(route.id);
    recordDeviceAccessEnded(route.id);
    // Durable before the answer, for the same reason logout is: a revocation a
    // restart could undo is not a revocation.
    await service.whenSessionsPersisted();
    // A revoked device keeps no renewal authority: its session is gone above,
    // and the standing key that could mint a new one goes with it.
    const removedKeys = await service.revokeCompanionKeysForDevice(route.id);
    logInfo(`player-one-auth: device ${route.id} revoked, companion renewal keys removed: ${removedKeys}`);
    sendJson(res, 200, { revoked: true });
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sign in with Player One, the gateway's three legs of it.
 *
 * The browser starts here, is sent to the auth server, comes back to the
 * callback with a code the gateway exchanges as a confidential client, and is
 * then sent to the page with a one-time completion code of the gateway's own.
 * The page spends that code together with the verifier it kept, which is what
 * binds the completion to the browser that started the flow: a completion URL
 * handed to another browser cannot be finished there, and a leaked code is
 * useless on its own. Platform tokens never reach the browser.
 */
async function handleOidcRoute(params: {
  route: Extract<PlayerOneAuthRoute, { kind: "oidc-start" | "oidc-callback" | "oidc-complete" }>;
  req: IncomingMessage;
  res: ServerResponse;
  service: PlayerOneAuthService;
  oidc: PlayerOneOidcClient;
  maxJsonBodyBytes: number;
  resolveLoginClient: (req: IncomingMessage) => LoginClient;
  now: () => Date;
}): Promise<void> {
  const { route, req, res, service, oidc } = params;

  if (route.kind === "oidc-start") {
    const query = new URLSearchParams(parseQuery(req));
    const challenge = query.get("code_challenge");
    const prompt = query.get("prompt");
    const purpose = query.get("purpose");
    if (!isBase64UrlOfLength(challenge, OIDC_CODE_CHALLENGE_LENGTH, OIDC_CODE_CHALLENGE_LENGTH)) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    // `login` is the one prompt the page may ask for ("sign in with another
    // account"); anything else would be this instance relaying an unknown
    // instruction to the auth server on a stranger's say-so.
    if (prompt !== null && prompt !== "login") {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    // `reauth` is the backup re-check (platform-reauth.ts): credentials
    // entered now, recorded at the callback, and nobody signed in.
    if (purpose !== null && purpose !== PLATFORM_REAUTH_PURPOSE) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const reauth = purpose === PLATFORM_REAUTH_PURPOSE;
    // Which registered callback this flow uses: the one on the page's own
    // origin (the page sends `window.location.origin`), so a sign-in started
    // from the Vite dev server comes back to the dev server, else the
    // default. The parameter picks from the configured list and is used for
    // nothing else: an unknown or hostile value buys the default.
    const redirectUri = selectPlayerOneOidcRedirectUri(oidc.redirectUris, query.get("origin"));
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomCodeVerifier();
    let authorizeUrl: string;
    try {
      authorizeUrl = await oidc.buildAuthorizationUrl({
        state,
        nonce,
        codeChallenge: await oidc.codeChallenge(verifier),
        redirectUri,
        ...(prompt === "login" || reauth ? { prompt: "login" as const } : {}),
        ...(reauth ? { maxAge: 0 as const } : {}),
      });
    } catch (error) {
      // Discovery has not succeeded. The page already shows that from
      // gateway-status; this is the person clicking anyway.
      logWarn(`player-one-auth: sign-in could not start: ${describeError(error)}`);
      sendRedirect(res, loginPageUrl(redirectUri, "error", "sign_in_failed"));
      return;
    }
    // Who started it, when that can be believed: the same reading the sign-in
    // throttle makes, so a flood of starts from one address evicts its own
    // pending flows past the cap and not another person's. Loopback and an
    // untrusted proxy name nobody, and those flows share one owner.
    const client = params.resolveLoginClient(req);
    const flowClient =
      client.via === "direct" || client.via === "trusted-proxy" ? normalizeRateLimitClientIp(client.address) : null;
    service.storeOidcFlow(state, {
      nonce,
      verifier,
      challenge,
      redirectUri,
      createdAtMs: params.now().getTime(),
      client: flowClient,
      ...(reauth ? { purpose: PLATFORM_REAUTH_PURPOSE } : {}),
    });
    sendRedirect(res, authorizeUrl);
    return;
  }

  if (route.kind === "oidc-callback") {
    const rawQuery = parseQuery(req);
    const query = new URLSearchParams(rawQuery);
    const state = query.get("state");
    // Single use: the flow is taken before anything else is looked at, so a
    // callback replayed with the same state meets nothing.
    const flow = isBase64UrlOfLength(state, 1, OIDC_STATE_MAX_LENGTH) ? service.takeOidcFlow(state) : null;
    if (!flow) {
      // No flow, so no origin of its own to go back to: the default's page.
      sendRedirect(res, loginPageUrl(oidc.redirectUris[0], "error", "state_invalid"));
      return;
    }
    // Everything from here lands on the origin the flow was started with:
    // the registered callback the authorize request named, read off the
    // flow record and never off this request's host, origin or query.
    const error = query.get("error");
    if (error !== null) {
      // The description is free text from another origin: logged, never
      // forwarded, because the login page must not render it.
      logInfo(
        `player-one-auth: platform sign-in refused: error=${describeForLog(error)} description=${describeForLog(query.get("error_description"))}`,
      );
      const mapped = mapSignInError(error);
      sendRedirect(
        res,
        flow.purpose === PLATFORM_REAUTH_PURPOSE
          ? platformReauthPageUrl(flow.redirectUri, flow.challenge, { error: mapped })
          : loginPageUrl(flow.redirectUri, "error", mapped),
      );
      return;
    }
    let exchanged: Awaited<ReturnType<PlayerOneOidcClient["exchangeCode"]>>;
    try {
      exchanged = await oidc.exchangeCode({
        callbackQuery: rawQuery,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.verifier,
        expectedState: state ?? "",
        expectedNonce: flow.nonce,
      });
    } catch (exchangeError) {
      const code = exchangeError instanceof PlayerOneOidcError ? exchangeError.code : "exchange_failed";
      logWarn(`player-one-auth: platform code exchange failed (${code}): ${describeError(exchangeError)}`);
      sendRedirect(
        res,
        flow.purpose === PLATFORM_REAUTH_PURPOSE
          ? platformReauthPageUrl(flow.redirectUri, flow.challenge, { error: "exchange_failed" })
          : loginPageUrl(flow.redirectUri, "error", "exchange_failed"),
      );
      return;
    }
    if (flow.purpose === PLATFORM_REAUTH_PURPOSE) {
      sendRedirect(
        res,
        recordPlatformReauth({
          flow,
          exchanged,
          code: randomBytes(32).toString("base64url"), // secret-scan-ok: generated one-time re-check code
          service,
          oidc,
          nowMs: params.now().getTime(),
        }),
      );
      return;
    }
    const user = service.upsertPlatformUser(exchanged.claims);
    if (!user) {
      logWarn(`player-one-auth: platform sign-in refused, subject ${exchanged.claims.sub} cannot join the roster`);
      sendRedirect(res, loginPageUrl(flow.redirectUri, "error", "sign_in_failed"));
      return;
    }
    const completionCode = randomBytes(32).toString("base64url"); // secret-scan-ok: generated one-time completion code
    service.storeOidcCompletion(completionCode, {
      userId: user.id,
      challenge: flow.challenge,
      platform: exchanged.tokens,
      createdAtMs: params.now().getTime(),
    });
    logInfo(`player-one-auth: platform sign-in completed for user ${user.username} (${user.id}), role ${user.role}`);
    // Player One AI (A-1201-11): the install's claim (its first platform sign-in) asks the platform once which AI plans
    // it has, in the background. The marker makes every later sign-in a no-op, and a self-hosted install (no plan
    // source) does nothing.
    void runClaimPlayerOnePlanCheck().catch((err: unknown) => {
      logWarn(`player-one-auth: Player One plan check failed: ${describeError(err)}`);
    });
    sendRedirect(res, loginPageUrl(flow.redirectUri, "code", completionCode));
    return;
  }

  // oidc-complete: the page spends its code. Public, no bearer: the code and
  // the verifier are the proof, and the code is spent whatever the verifier.
  const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
  if (body === READ_JSON_FAILED) {
    return;
  }
  const code = getJsonValue(body, "code");
  const codeVerifier = getJsonValue(body, "codeVerifier"); // secret-scan-ok: authenticated request input
  const deviceId = getJsonValue(body, "deviceId");
  const bootstrapRole = resolveBootstrapRole(body);
  if (
    !isBase64UrlOfLength(code, 1, OIDC_COMPLETION_CODE_MAX_LENGTH) ||
    !isCodeVerifier(codeVerifier) ||
    typeof deviceId !== "string" ||
    deviceId.trim().length === 0 ||
    deviceId.length > DEVICE_CODE_DEVICE_ID_MAX_LENGTH ||
    bootstrapRole === INVALID_BOOTSTRAP_ROLE
  ) {
    sendJson(res, 400, { error: "Invalid request" });
    return;
  }
  const completion = service.takeOidcCompletion(code);
  // One answer for an unknown code, an expired one, a replay and a wrong
  // verifier: the caller learns only that this attempt bought nothing.
  if (!completion || !constantTimeStringEqual(deriveCodeChallenge(codeVerifier), completion.challenge)) {
    logWarn(`player-one-auth: platform sign-in completion refused (${completion ? "wrong verifier" : "unknown code"})`);
    sendJson(res, 400, { error: "Invalid or expired code" });
    return;
  }
  const user = service.getUser(completion.userId);
  if (!user) {
    logWarn(`player-one-auth: platform sign-in completion found no user ${completion.userId}`);
    sendJson(res, 400, { error: "Invalid or expired code" });
    return;
  }
  const token = service.generateToken(user, deviceId, { platform: completion.platform }); // secret-scan-ok: generated session token
  sendJson(res, 200, {
    token, // secret-scan-ok: generated runtime session token
    bootstrapToken: await service.issueBootstrapToken(bootstrapRole, undefined, {
      userId: user.id,
      signInMethod: "oidc",
    }),
    bootstrapRole,
    gatewayUrl: service.gatewayUrl,
    expiresInMs: service.sessionLifetimeMs,
    user: basicUser(user),
  });
}

async function handleUsersRoute(params: {
  route: Extract<PlayerOneAuthRoute, { kind: "users" | "user" }>;
  req: IncomingMessage;
  res: ServerResponse;
  service: PlayerOneAuthService;
  maxJsonBodyBytes: number;
  isDeviceRevoked: (deviceId: string) => boolean | Promise<boolean>;
}): Promise<void> {
  const { route, req, res, service } = params;
  if (!(await adminUser(req, service, params.isDeviceRevoked, "users"))) {
    sendEmpty(res, 403);
    return;
  }
  if (route.kind === "users" && req.method === "GET") {
    sendJson(res, 200, service.listUsers());
    return;
  }
  if (route.kind === "users") {
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const username = getJsonValue(body, "username");
    const password = getJsonValue(body, "password"); // secret-scan-ok: authenticated request input
    const roleValue = getJsonValue(body, "role");
    // A blank or overlong name or role is a bad request, not a taken name: it
    // is outside what the roster file brings back at the next boot.
    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      (roleValue !== undefined && typeof roleValue !== "string") ||
      !isAcceptableAuthUsername(username) ||
      (roleValue !== undefined && !isAcceptableAuthRole(roleValue))
    ) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    const user = await service.createUser(username, password, roleValue ?? "user");
    if (!user) {
      sendJson(res, 409, { error: "Username exists" });
      return;
    }
    if (!(await service.whenUsersPersisted())) {
      sendJson(res, 503, { error: USERS_NOT_SAVED_ERROR });
      return;
    }
    res.setHeader("Location", `/users/${user.id}`);
    sendJson(res, 201, basicUser(user));
    return;
  }

  if (req.method === "GET") {
    const user = service.getUser(route.id);
    if (!user) {
      sendEmpty(res, 404);
      return;
    }
    sendJson(res, 200, user);
    return;
  }
  if (req.method === "PUT") {
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const password = getJsonValue(body, "password"); // secret-scan-ok: authenticated request input
    const role = getJsonValue(body, "role");
    if (
      (password !== undefined && password !== null && typeof password !== "string") ||
      (role !== undefined && role !== null && typeof role !== "string") ||
      // An empty role changes nothing, as before; any other has to be one the roster can hold.
      (typeof role === "string" && role.length > 0 && !isAcceptableAuthRole(role))
    ) {
      sendJson(res, 400, { error: "Invalid request" });
      return;
    }
    if (!service.getUser(route.id)) {
      sendEmpty(res, 404);
      return;
    }
    const user = await service.updateUser(
      route.id,
      {
        password: password, // secret-scan-ok: authenticated request input
        role: role,
      },
      { keepSession: getBearerToken(req) ?? undefined },
    );
    if (!user) {
      // The user exists, so the service refused the change itself: a role
      // other than admin for the seed user, or a password for a user the
      // platform signs in.
      sendJson(res, 400, { error: "Cannot change" });
      return;
    }
    if (!(await service.whenUsersPersisted())) {
      sendJson(res, 503, { error: USERS_NOT_SAVED_ERROR });
      return;
    }
    if (typeof password === "string" && password.length > 0 && !(await service.whenAccessEnded(route.id))) {
      sendJson(res, 503, { error: DEVICES_NOT_SIGNED_OUT_ERROR });
      return;
    }
    sendJson(res, 200, basicUser(user));
    return;
  }
  if (!service.deleteUser(route.id)) {
    sendJson(res, 400, { error: "Cannot delete" });
    return;
  }
  // Answered once the roster no longer holds the user on disk: a restart in
  // between would otherwise bring back the account the admin just removed,
  // and when the write failed the admin is told the removal is not saved yet.
  if (!(await service.whenUsersPersisted())) {
    sendJson(res, 503, { error: USERS_NOT_SAVED_ERROR });
    return;
  }
  if (!(await service.whenAccessEnded(route.id))) {
    sendJson(res, 503, { error: DEVICES_NOT_SIGNED_OUT_ERROR });
    return;
  }
  sendEmpty(res, 204);
}

async function handleInternalRoute(params: {
  route: Extract<PlayerOneAuthRoute, { internal: true }>;
  req: IncomingMessage;
  res: ServerResponse;
  service: PlayerOneAuthService;
  maxJsonBodyBytes: number;
  isDeviceRevoked: (deviceId: string) => boolean | Promise<boolean>;
  now: () => Date;
}): Promise<void> {
  const { route, req, res, service } = params;
  if (route.kind === "internal-validate-token") {
    const body = await readJsonObject(req, res, params.maxJsonBodyBytes);
    if (body === READ_JSON_FAILED) {
      return;
    }
    const token = getJsonValue(body, "token"); // secret-scan-ok: authenticated request input
    const user =
      typeof token === "string"
        ? await validateSessionToken(token, service, params.isDeviceRevoked, "internal token check")
        : null;
    if (!user) {
      sendJson(res, 200, { valid: false });
      return;
    }
    sendJson(res, 200, {
      valid: true,
      userId: user.id,
      username: user.username,
      role: user.role,
    });
    return;
  }
  if (route.kind === "internal-user") {
    const user = service.getUser(route.id);
    if (!user) {
      sendEmpty(res, 404);
      return;
    }
    sendJson(res, 200, { userId: user.id, username: user.username, role: user.role });
    return;
  }
  sendJson(res, 200, { status: "healthy", timestamp: params.now().toISOString() });
}

export function createPlayerOneAuthHttpHandler(options: PlayerOneAuthHttpHandlerOptions): PlayerOneAuthHttpHandler {
  const allowInternal = options.allowInternal === true;
  const internalSecret = options.internalSecret ?? ""; // secret-scan-ok: runtime configuration
  const internalSecretHeaderName =
    options.internalSecretHeaderName?.trim() || DEFAULT_PLAYER_ONE_AUTH_INTERNAL_SECRET_HEADER;
  const maxJsonBodyBytes =
    typeof options.maxJsonBodyBytes === "number" && options.maxJsonBodyBytes > 0
      ? Math.floor(options.maxJsonBodyBytes)
      : DEFAULT_PLAYER_ONE_AUTH_MAX_JSON_BYTES;
  const gatewayProbe = options.gatewayProbe ?? (() => true);
  const readinessFilePath = options.readinessFilePath ?? DEFAULT_PLAYER_ONE_AUTH_READINESS_PATH;
  const readinessReader = options.readinessReader ?? defaultReadinessReader;
  const warmupReadTimeoutMs =
    typeof options.warmupReadTimeoutMs === "number" && options.warmupReadTimeoutMs >= 0
      ? options.warmupReadTimeoutMs
      : DEFAULT_PLAYER_ONE_AUTH_WARMUP_READ_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const buildIdentity = options.buildIdentity ?? defaultBuildIdentity;
  const warmupProbe = options.warmupProbe ?? getGatewayWarmupState;
  const readinessRepair =
    options.readinessRepair ??
    ((reason: string) => repairGatewayReadinessFiles(reason, { info: logInfo, warn: logWarn }));
  const resolveLoginClientFor = options.resolveLoginClient ?? ((req: IncomingMessage) => resolveLoginClient(req));
  const loginThrottle = options.loginThrottle ?? createLoginThrottle();
  const deviceExchangeThrottle =
    options.deviceExchangeThrottle ?? createDeviceExchangeThrottle({ mode: loginThrottle.mode });
  const isDeviceRevokedFor =
    options.isDeviceRevoked ?? ((deviceId: string) => options.service.isDeviceRevoked?.(deviceId) ?? false);
  const oidc = options.oidc ?? null;
  const platformDeviceSignIn = options.platformDeviceSignIn ?? oidc !== null;

  // Warm-up is terminal once it reaches ready or failed, so /health answers
  // from memory after that. Kubernetes probes this endpoint for the process
  // lifetime; it must not keep a disk read on that path (old tracker #377).
  //
  // Only `ready` is final, though. `failed` is re-checked against the
  // in-process state on every probe (a global read, no disk): the warm-up
  // watchdog writes `failed` for a load that overran and `ready` once it
  // finishes, and a `failed` latched here would outlive that recovery.
  let settledWarmupState: GatewayWarmupState | null = null;
  const readWarmup = async (): Promise<GatewayWarmupState | null> => {
    if (settledWarmupState?.status.toLowerCase() === "ready") {
      return settledWarmupState;
    }
    // The gateway's own state outranks its mirror. When the process says
    // ready and the file does not, the file is wrong: it was deleted, or was
    // left mid-transition by a restart the mirror never caught up with
    // (#716). Rewrite it, say so, and answer ready -- a listening gateway
    // reported "starting" for 21 hours is the failure this exists to end.
    const own = warmupProbe();
    if (own && own.status.toLowerCase() === "ready") {
      const onDisk = await readWarmupState(readinessReader, readinessFilePath, warmupReadTimeoutMs);
      if (onDisk.timedOut) {
        // A read the timer beat is not a broken file (see WarmupFileRead).
        // The process is ready, so answer ready; the files are left as they
        // are, and the self-heal stays for a file that was actually read and
        // found wrong, or could not be read at all.
        logInfo(
          `[health] ${readinessFilePath} read timed out after ${warmupReadTimeoutMs}ms while warm-up is ready in-process; answering from the process, readiness files left as written`,
        );
      } else {
        const onDiskStatus = onDisk.state ? onDisk.state.status : "unreadable";
        if (onDiskStatus.toLowerCase() !== "ready") {
          const reason = `/health found ${readinessFilePath} ${onDiskStatus} while warm-up is ready in-process`;
          const repaired = readinessRepair(reason);
          logInfo(`[health] ${reason}; readiness files ${repaired ? "rewritten" : "NOT rewritten"}`);
        }
      }
      settledWarmupState = {
        status: "ready",
        elapsedMs: typeof own.elapsedMs === "number" ? own.elapsedMs : (onDisk.state?.elapsedMs ?? null),
        error: null,
      };
      return settledWarmupState;
    }
    if (settledWarmupState) {
      return settledWarmupState;
    }
    const { state } = await readWarmupState(readinessReader, readinessFilePath, warmupReadTimeoutMs);
    if (state && isTerminalWarmupStatus(state.status)) {
      settledWarmupState = state;
    }
    return state;
  };

  return async (req, res) => {
    const pathname = parsePath(req);
    if (!pathname) {
      return false;
    }
    if (!allowInternal && /^\/internal(?:\/|$)/i.test(pathname)) {
      return false;
    }
    const route = matchRoute(pathname);
    if (!route || (isInternalRoute(route) && !allowInternal)) {
      return false;
    }

    const allow = routeAllows(route);
    applyCors(req, res);
    if (req.method === "OPTIONS") {
      sendCorsPreflight(req, res, allow);
      return true;
    }
    if (!methodAllowed(req.method ?? "GET", allow)) {
      sendMethodNotAllowed(res, allow);
      return true;
    }
    if (isInternalRoute(route) && !internalRequestAuthorized(req, internalSecret, internalSecretHeaderName)) {
      sendEmpty(res, 401);
      return true;
    }

    try {
      if (route.kind === "health") {
        await handleHealth({ res, readWarmup, now, buildIdentity });
      } else if (route.kind === "users" || route.kind === "user") {
        await handleUsersRoute({
          route,
          req,
          res,
          service: options.service,
          maxJsonBodyBytes,
          isDeviceRevoked: isDeviceRevokedFor,
        });
      } else if (isInternalRoute(route)) {
        await handleInternalRoute({
          route: route as Extract<PlayerOneAuthRoute, { internal: true }>,
          req,
          res,
          service: options.service,
          maxJsonBodyBytes,
          isDeviceRevoked: isDeviceRevokedFor,
          now,
        });
      } else {
        await handleAuthRoute({
          route,
          req,
          res,
          service: options.service,
          maxJsonBodyBytes,
          gatewayProbe,
          resolveLoginClient: resolveLoginClientFor,
          loginThrottle,
          deviceExchangeThrottle,
          isDeviceRevoked: isDeviceRevokedFor,
          oidc,
          platformDeviceSignIn,
          now,
        });
      }
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal Server Error" });
      } else {
        res.end();
      }
    }
    return true;
  };
}

export const createPlayerOneAuthRequestHandler = createPlayerOneAuthHttpHandler;
