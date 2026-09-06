/**
 * The browser half of Easy Rider's sign-in.
 *
 * Rider opens `/connect-device` in the user's own browser with the state
 * nonce, the PKCE challenge and the loopback address it is listening on. This
 * module reads that request back and decides whether the browser may be sent
 * to the address it names.
 *
 * The runtime validates all of this again on `POST /api/auth/device-code`
 * (`parseDeviceCodeRequest` in `runtime/src/gateway/easy-auth-http.ts`), and
 * that check is the authoritative one -- nothing here can widen it. The point
 * of repeating it is the redirect: the page navigates the browser itself, so
 * an unchecked `redirect_uri` would be an open redirect regardless of what the
 * runtime thinks of it.
 */

export const DEVICE_CONNECT_ROUTE = "/connect-device";

/** The only hosts an approval may be handed back to. Mirrors the runtime's DEVICE_CODE_REDIRECT_HOSTS. */
export const DEVICE_CONNECT_REDIRECT_HOSTS = ["127.0.0.1", "localhost"];

export const DEVICE_CONNECT_PLATFORMS = ["windows", "macos", "linux"] as const;
export type DeviceConnectPlatform = (typeof DEVICE_CONNECT_PLATFORMS)[number];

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
  return "Linux";
}

function isBase64Url(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && BASE64URL.test(value);
}

/**
 * A redirect this page may navigate to, or null. Anything but plain `http` on
 * the two loopback names is refused, including a host that merely starts with
 * one of them (`127.0.0.1.example.com`).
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
 * The URL Rider's loopback listener is sent to, with the outcome attached.
 * Returns null for a redirect the guard above refuses, so a caller cannot
 * navigate to one by forgetting to check.
 */
export function buildDeviceRedirect(raw: string, params: Record<string, string>): string | null {
  const url = parseLoopbackRedirect(raw);
  if (!url) return null;
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}

export function parseDeviceConnectQuery(search: URLSearchParams): DeviceConnectParse {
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
  if (!parseLoopbackRedirect(redirectUri)) {
    return { reason: "This request asks to send you somewhere that is not this computer." };
  }
  if (deviceName.length === 0 || deviceName.length > DEVICE_NAME_MAX_LENGTH) {
    return { reason: "This request does not name the computer asking to connect." };
  }
  if (!(DEVICE_CONNECT_PLATFORMS as readonly string[]).includes(platform)) {
    return { reason: "This request names a platform Easy Rider does not run on." };
  }
  return {
    request: { state, codeChallenge, redirectUri, deviceName, platform: platform as DeviceConnectPlatform },
  };
}

/**
 * Leaving the single-page app for Rider's loopback listener. Its own function
 * so a test can watch the hand-off without a real navigation.
 */
export function navigateToRedirect(url: string): void {
  window.location.assign(url);
}
