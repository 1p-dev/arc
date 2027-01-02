import { isSidekickExtensionOrigin } from "./sidekick-frame";

/**
 * The browser half of Sidekick's sign-in.
 *
 * Sidekick opens `/connect-device` in the user's own browser with the state
 * nonce, the PKCE challenge and the address it will collect the answer at:
 * the loopback port a desktop companion is listening on, or the
 * `chromiumapp.org` address the browser reserves for the extension's own id.
 * This module reads that request back and decides whether the browser may be
 * sent to the address it names.
 *
 * The runtime validates all of this again on `POST /api/auth/device-code`
 * (`parseDeviceCodeRequest` in `runtime/src/gateway/player-one-auth-http.ts`), and
 * that check is the authoritative one -- nothing here can widen it. The point
 * of repeating it is the redirect: the page navigates the browser itself, so
 * an unchecked `redirect_uri` would be an open redirect regardless of what the
 * runtime thinks of it.
 */

export const DEVICE_CONNECT_ROUTE = "/connect-device";

/** The only hosts an approval may be handed back to. Mirrors the runtime's DEVICE_CODE_REDIRECT_HOSTS. */
export const DEVICE_CONNECT_REDIRECT_HOSTS = ["127.0.0.1", "localhost"];

/**
 * The extension's address instead of a loopback port, mirroring the runtime's
 * DEVICE_CODE_EXTENSION_REDIRECT_HOST and DEVICE_CODE_EXTENSION_ID_PATTERN.
 * The browser owns this name: it hands `<id>.chromiumapp.org` to the extension
 * whose id it spells and never puts the request on the network.
 */
export const DEVICE_CONNECT_EXTENSION_HOST = "chromiumapp.org";
export const DEVICE_CONNECT_EXTENSION_ID = /^[a-p]{32}$/;

export const DEVICE_CONNECT_PLATFORMS = ["windows", "macos", "linux", "browser", "ios", "android"] as const;
export type DeviceConnectPlatform = (typeof DEVICE_CONNECT_PLATFORMS)[number];

/** The desktop companion platforms, which collect their code on a loopback listener. */
export function isDesktopPlatform(platform: DeviceConnectPlatform): boolean {
  return platform === "windows" || platform === "macos" || platform === "linux";
}

/** The Sidekick phone apps, which collect their code at the app's own address. */
export function isPhonePlatform(platform: DeviceConnectPlatform): boolean {
  return platform === "ios" || platform === "android";
}

/**
 * The phone app's own address, matched whole. The runtime's copy is
 * `DEVICE_CODE_APP_REDIRECT` in `runtime/src/infra/device-code.ts`; the two
 * must agree.
 */
export const DEVICE_CONNECT_APP_REDIRECT = "dev.1p.sidekick:/connect";
// Retire this scheme (here and DEVICE_CODE_APP_REDIRECT in the runtime) once
// every Sidekick Mobile release in use asks for DEVICE_CONNECT_APP_LINK_REDIRECT:
// another Android app may claim a custom scheme (RFC 8252 §8.6). Nothing on
// this side asks for it any more; it stays accepted for apps already installed.

/**
 * The same way back as a verified https link on 1p.dev, which only the Sidekick
 * app may open (1p.dev says which app that is, and the phone checks), unlike a
 * custom scheme any Android app may claim. The runtime's copy is
 * `DEVICE_CODE_APP_LINK_REDIRECT`. Both are accepted, each matched whole.
 */
export const DEVICE_CONNECT_APP_LINK_REDIRECT = "https://1p.dev/sidekick-app/connect";

const DEVICE_CONNECT_APP_REDIRECTS: readonly string[] = [DEVICE_CONNECT_APP_REDIRECT, DEVICE_CONNECT_APP_LINK_REDIRECT];

/**
 * The QR sign-in link the Sidekick app opens: `https://1p.dev/sidekick-app/sign-in`,
 * with the instance, the code and its verifier after the `#`, which a browser
 * never sends to a server. Apps from before it read it too: their scanner takes
 * the instance from `url=`.
 */
export const SIDEKICK_SIGN_IN_LINK = "https://1p.dev/sidekick-app/sign-in";

export function sidekickSignInLink(instance: string, code: string, verifier: string): string {
  const link = new URL(SIDEKICK_SIGN_IN_LINK);
  link.hash = new URLSearchParams({ url: instance, code, verifier }).toString();
  return link.toString();
}

const STATE_MIN_LENGTH = 16;
const STATE_MAX_LENGTH = 128;
const CHALLENGE_LENGTH = 43;
const DEVICE_NAME_MAX_LENGTH = 64;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export interface DeviceConnectRequest {
  state: string;
  codeChallenge: string;
  redirectUri: string;
  deviceName: string;
  platform: DeviceConnectPlatform;
}

/**
 * One shape with two halves rather than a discriminated union: this package
 * type-checks with `strict: false`, where narrowing an `ok: true | false`
 * discriminant does not work, and a union that only narrows under strict mode
 * is a trap for the next reader.
 */
export interface DeviceConnectParse {
  /** The validated request; absent when the query cannot be trusted. */
  request?: DeviceConnectRequest;
  /** Why it was refused, when it was. */
  reason?: string;
}

/** The platform's own name for itself, for the one line of body copy. */
export function platformLabel(platform: DeviceConnectPlatform): string {
  if (platform === "windows") return "Windows";
  if (platform === "macos") return "macOS";
  if (platform === "browser") return "Browser extension";
  if (platform === "ios") return "iPhone";
  if (platform === "android") return "Android";
  return "Linux";
}

function isBase64Url(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && BASE64URL.test(value);
}

/**
 * A companion's loopback redirect, or null. Anything but plain `http` on the
 * two loopback names is refused, including a host that merely starts with one
 * of them (`127.0.0.1.example.com`).
 */
export function parseLoopbackRedirect(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (!DEVICE_CONNECT_REDIRECT_HOSTS.includes(url.hostname.toLowerCase())) return null;
  return url;
}

/**
 * An extension's own redirect, or null. The shape is pinned exactly: `https`
 * on `<32 characters of a-p>.chromiumapp.org` whose id matches one of the known
 * Sidekick extension origins (`SIDEKICK_EXTENSION_ORIGINS`), no port, no
 * credentials, no query and no fragment. A host that merely resembles it
 * (`chromiumapp.org.evil.test`) or names an unknown extension id is a stranger
 * being handed the sign-in this page is about to approve.
 */
export function parseExtensionRedirect(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (url.search || url.hash) return null;
  const [id, ...domain] = url.hostname.split(".");
  if (domain.join(".") !== DEVICE_CONNECT_EXTENSION_HOST) return null;
  if (!DEVICE_CONNECT_EXTENSION_ID.test(id)) return null;
  return isSidekickExtensionOrigin(`chrome-extension://${id}`) ? url : null;
}

/** Where this instance sends a browser back to, when it sends it to itself. */
export const DEVICE_CONNECT_RETURN_PATH = "/connect-device";

/**
 * This instance's own page, or null. A browser extension cannot listen on a
 * loopback port, and Chromium refuses a page's navigation to an extension's
 * own page whatever its manifest says, so the extension asks to be sent back
 * here: same origin, this one path, nothing else. The code then lands on the
 * origin that issued it and never leaves the instance, and the extension reads
 * it from the tab it opened.
 *
 * The runtime is the authority (`isSelfReturnUri` in `player-one-auth-http.ts`); this
 * is the page's own guard on the address it is about to navigate to.
 */
export function parseSelfReturnRedirect(raw: string, ownOrigin: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== ownOrigin) return null;
  if (url.pathname !== DEVICE_CONNECT_RETURN_PATH || url.search || url.hash) return null;
  return url;
}

/**
 * This page's own origin, or "" where there is none. Its own function, as
 * `navigateToRedirect` is, so a test can stand the page on an instance other
 * than jsdom's localhost.
 */
export function pageOrigin(): string {
  return typeof location === "undefined" ? "" : location.origin;
}

/** The phone app's own address (the scheme or the https link), and nothing that only resembles either. */
export function parseAppRedirect(raw: string): URL | null {
  if (!DEVICE_CONNECT_APP_REDIRECTS.includes(raw)) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** Any address this page may navigate to, or null. */
export function parseDeviceRedirect(raw: string, ownOrigin?: string): URL | null {
  return (
    parseLoopbackRedirect(raw) ??
    parseExtensionRedirect(raw) ??
    parseAppRedirect(raw) ??
    (ownOrigin ? parseSelfReturnRedirect(raw, ownOrigin) : null)
  );
}

/**
 * The extension an approval is for, as the browser knows it, or null when the
 * request is a computer's. It is the one part of the request the person can
 * check against their own list of installed extensions, since the name beside
 * it is only what the caller chose to say.
 */
export function extensionIdFromRedirect(raw: string): string | null {
  return parseExtensionRedirect(raw)?.hostname.split(".")[0] ?? null;
}

/**
 * The URL Sidekick is sent back to, with the outcome attached. Returns null for a
 * redirect the guards above refuse, so a caller cannot navigate to one by
 * forgetting to check.
 */
export function buildDeviceRedirect(
  raw: string,
  params: Record<string, string>,
  ownOrigin: string = pageOrigin(),
): string | null {
  const url = parseDeviceRedirect(raw, ownOrigin);
  if (!url) return null;
  if (raw === DEVICE_CONNECT_APP_LINK_REDIRECT) {
    // The https way back is a real web address: when the phone does not hand it
    // to the app, a browser fetches it. After the `#` the code and state reach
    // no server, 1p.dev's and its CDN's included, and Sidekick reads them there.
    url.hash = new URLSearchParams(params).toString();
    return url.toString();
  }
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}

export function parseDeviceConnectQuery(
  search: URLSearchParams,
  ownOrigin: string = pageOrigin(),
): DeviceConnectParse {
  const state = search.get("state") ?? "";
  const codeChallenge = search.get("code_challenge") ?? "";
  const redirectUri = search.get("redirect_uri") ?? "";
  const deviceName = (search.get("device") ?? "").trim();
  const platform = search.get("platform") ?? "";

  if (!isBase64Url(state, STATE_MIN_LENGTH, STATE_MAX_LENGTH)) {
    return { reason: "This request is missing a valid state value." };
  }
  if (!isBase64Url(codeChallenge, CHALLENGE_LENGTH, CHALLENGE_LENGTH)) {
    return { reason: "This request is missing a valid code challenge." };
  }
  if (!parseDeviceRedirect(redirectUri, ownOrigin)) {
    return { reason: "This request asks to send you somewhere that is neither this computer nor this browser." };
  }
  if (deviceName.length === 0 || deviceName.length > DEVICE_NAME_MAX_LENGTH) {
    return { reason: "This request does not name what is asking to connect." };
  }
  if (!(DEVICE_CONNECT_PLATFORMS as readonly string[]).includes(platform)) {
    return { reason: "This request names a platform Sidekick does not run on." };
  }
  const typedPlatform = platform as DeviceConnectPlatform;
  // The app's address is a phone's alone, as the runtime holds too: anything else naming it could not be listening there.
  if (parseAppRedirect(redirectUri) && !isPhonePlatform(typedPlatform)) {
    return { reason: "This request asks to send you to the Sidekick phone app, and it is not from one." };
  }
  // A loopback port belongs to a desktop companion, as the runtime holds too: a browser extension or phone app cannot listen there.
  if (
    parseLoopbackRedirect(redirectUri) &&
    !(ownOrigin && parseSelfReturnRedirect(redirectUri, ownOrigin)) &&
    !isDesktopPlatform(typedPlatform)
  ) {
    return { reason: "This request asks to send you to a local computer, and it is not from one." };
  }
  return {
    request: { state, codeChallenge, redirectUri, deviceName, platform: typedPlatform },
  };
}

/** The port a URL reaches: its own, or the scheme's default. */
function effectivePort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/**
 * Does this redirect land on the instance whose page this is? The instance's
 * own origin at any path, and any loopback address on the instance's port,
 * whatever name the instance is reached by: a companion listens on a port of
 * its own and cannot also be listening on the instance's. Mirrors
 * `landsOnInstance` in `runtime/src/infra/device-code.ts`, which decides the
 * grant.
 */
export function redirectLandsOnThisInstance(raw: string, ownOrigin: string): boolean {
  let url: URL;
  let own: URL;
  try {
    url = new URL(raw);
    own = new URL(ownOrigin);
  } catch {
    return false;
  }
  if (url.origin === own.origin) return true;
  return parseLoopbackRedirect(raw) !== null && effectivePort(url) === effectivePort(own);
}

/**
 * Does this approval end with the code on the page, for the person to carry?
 *
 * Only for a computer that asked to come back to this instance itself: it has
 * nothing listening here (a server signing in from a terminal), so the page
 * shows the code to paste back instead of navigating with it, and the runtime
 * grants that code a node pairing alone (`deviceCodeGrantFor` in
 * `runtime/src/infra/device-code.ts`). This instance is tested before loopback
 * is: an instance reached at `http://localhost:PORT` has its own page on
 * loopback, and a loopback address is a program that is listening only where
 * this instance is not. The extension reads its own code from the tab, and the
 * reserved `chromiumapp.org` address belongs to the browser, so those navigate.
 */
export function showsCodeToPerson(request: DeviceConnectRequest, ownOrigin: string = pageOrigin()): boolean {
  if (request.platform === "browser") return false;
  if (parseExtensionRedirect(request.redirectUri)) return false;
  return redirectLandsOnThisInstance(request.redirectUri, ownOrigin);
}

/**
 * Leaving the single-page app for Sidekick, on its loopback port or at the
 * address its browser holds for it. Its own function so a test can watch the
 * hand-off without a real navigation.
 */
export function navigateToRedirect(url: string): void {
  window.location.assign(url);
}

/**
 * In-page code hand-off between `/connect-device` and the Sidekick browser
 * extension's injected script (`window.postMessage` on this instance's origin).
 */
export const SIDEKICK_SIGN_IN_PROTOCOL_VERSION = 1;
export const SIDEKICK_SIGN_IN_READY = "sidekick:sign-in-ready";
export const SIDEKICK_SIGN_IN_HERE = "sidekick:sign-in-here";
export const SIDEKICK_SIGN_IN_CODE = "sidekick:sign-in-code";
export const SIDEKICK_SIGN_IN_TAKEN = "sidekick:sign-in-taken";
export const SIDEKICK_SIGN_IN_WAIT_MS = 3_000;
export const SIDEKICK_SIGN_IN_ACK_TIMEOUT_MS = 10_000;

export type InPageExtensionMessage =
  | { type: typeof SIDEKICK_SIGN_IN_HERE; v: 1; state: string }
  | { type: typeof SIDEKICK_SIGN_IN_TAKEN; v: 1; state: string };

export type InPageCodeMessage =
  | { type: typeof SIDEKICK_SIGN_IN_CODE; v: 1; state: string; code: string }
  | { type: typeof SIDEKICK_SIGN_IN_CODE; v: 1; state: string; error: "access_denied" };

/** True when this approval request is for the browser extension on this instance's own `/connect-device` page. */
export function usesInPageExtensionSignIn(
  request: DeviceConnectRequest,
  ownOrigin: string = pageOrigin(),
): boolean {
  return request.platform === "browser" && Boolean(ownOrigin) && parseSelfReturnRedirect(request.redirectUri, ownOrigin) !== null;
}

/** Top-frame, non-opaque origin check shared by the in-page handshake. */
export function canUseInPageSignInWindow(
  win: { top: unknown; location?: { origin?: string } } = window,
): boolean {
  const origin = win.location?.origin;
  return win.top === win && typeof origin === "string" && origin.length > 0 && origin !== "null";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Parse a `window` message sent by the extension script to the approval page.
 *
 * Accepts only the page's inbound allow-list (`sidekick:sign-in-here` and
 * `sidekick:sign-in-taken`) from the same top-level window and origin with
 * matching `v === 1` and `state`.
 */
export function readInPageExtensionMessage(
  event: { source: unknown; origin: string; data: unknown },
  expectedState: string,
  win: { top: unknown; location?: { origin?: string } } = window,
): InPageExtensionMessage | null {
  if (!canUseInPageSignInWindow(win)) return null;
  if (event.source !== win) return null;
  if (event.origin !== win.location?.origin) return null;
  if (!isPlainRecord(event.data)) return null;
  if (event.data.v !== SIDEKICK_SIGN_IN_PROTOCOL_VERSION) return null;
  if (typeof event.data.state !== "string" || event.data.state !== expectedState) return null;
  if (event.data.type === SIDEKICK_SIGN_IN_HERE) {
    return { type: SIDEKICK_SIGN_IN_HERE, v: 1, state: expectedState };
  }
  if (event.data.type === SIDEKICK_SIGN_IN_TAKEN) {
    return { type: SIDEKICK_SIGN_IN_TAKEN, v: 1, state: expectedState };
  }
  return null;
}

/**
 * Validate a `sidekick:sign-in-code` payload against the strict contract:
 * non-empty `code` XOR `error: "access_denied"`, never both and never other errors.
 */
export function parseInPageCodeMessage(
  data: unknown,
  expectedState: string,
): InPageCodeMessage | null {
  if (!isPlainRecord(data)) return null;
  if (data.type !== SIDEKICK_SIGN_IN_CODE) return null;
  if (data.v !== SIDEKICK_SIGN_IN_PROTOCOL_VERSION) return null;
  if (typeof data.state !== "string" || data.state !== expectedState) return null;
  const hasCode = typeof data.code === "string" && data.code.length > 0 && data.error === undefined;
  const hasError = data.error === "access_denied" && data.code === undefined;
  if (hasCode) {
    return { type: SIDEKICK_SIGN_IN_CODE, v: 1, state: expectedState, code: data.code as string };
  }
  if (hasError) {
    return { type: SIDEKICK_SIGN_IN_CODE, v: 1, state: expectedState, error: "access_denied" };
  }
  return null;
}
