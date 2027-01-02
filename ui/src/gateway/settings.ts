import type { PlayerOneAuthLoginResponse, GatewayConfig } from "./types";

export const SIGN_IN_STORAGE_KEY = "oc:gateway";

/**
 * Base URL for the runtime-owned Player One auth API (login, refresh, logout and device RPCs).
 * Same-origin in production; for local development against a
 * remote instance set VITE_PLAYER_ONE_AUTH_URL to that instance's HTTPS origin.
 * VITE_SIDECAR_URL remains a legacy deployment alias.
 */
export function getPlayerOneAuthUrl(): string {
  return (
    import.meta.env.VITE_PLAYER_ONE_AUTH_URL ||
    import.meta.env.VITE_SIDECAR_URL ||
    window.location.origin
  );
}

/**
 * Direct gateway-token mode is disabled: every instance now authenticates
 * through the Player One auth API, which mints per-device tokens. Kept as a function (rather
 * than deleting call sites) so the direct code paths stay dormant but available
 * if a raw-gateway escape hatch is ever needed again.
 */
export function isDirectMode(): boolean {
  return false;
}

export const defaultConfig: GatewayConfig = {
  url: "",
  token: "",
  bootstrapToken: "",
  sessionKey: "team-agent-main",
  language: "English",
  sidecarUrl: "",
  sidecarToken: "",
};

export function loadConfig(): GatewayConfig {
  try {
    const raw = localStorage.getItem(SIGN_IN_STORAGE_KEY);
    if (raw) return { ...defaultConfig, ...JSON.parse(raw) };
  } catch { /* ignore corrupt data */ }
  return { ...defaultConfig };
}

export function normaliseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  if (/^https:\/\//i.test(trimmed)) return trimmed.replace(/^https:\/\//i, "wss://");
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, "ws://");
  return `wss://${trimmed}`;
}

/**
 * Resolve runtime WebSocket URL with fallback to current host.
 * If gatewayUrl is empty, falls back to wss://{host}/ws.
 * If gatewayUrl is provided, uses it as-is (after normalisation).
 */
export function resolveGatewayUrl(gatewayUrl: string | undefined | null): string {
  if (!gatewayUrl || !gatewayUrl.trim()) {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${window.location.host}/ws`;
  }

  return normaliseUrl(gatewayUrl);
}

export function saveConfig(config: GatewayConfig): void {
  const normalised = { ...config, url: normaliseUrl(config.url) };
  localStorage.setItem(SIGN_IN_STORAGE_KEY, JSON.stringify(normalised));
}

export function isConfigured(config?: GatewayConfig): boolean {
  const c = config ?? loadConfig();
  // Player One auth no longer stores the shared runtime token; its session
  // (or a bootstrap/device credential) is what makes us "configured". The legacy
  // shared `token` is still accepted for backward compatibility.
  return (
    c.url.trim() !== "" &&
    (c.sidecarToken.trim() !== "" || c.bootstrapToken.trim() !== "" || c.token.trim() !== "")
  );
}

/**
 * Whether the stored sign-in, or `stored` as it was written, is one that a person's own sign-out left (`defaultConfig`),
 * or a device that was removed. A session that ran out clears its credentials and keeps the server's address, and "Sign
 * in again" on a connection that is stuck leaves no entry at all: neither is a sign-out. Nor is storage that is blocked.
 */
export function isSignedOut(stored?: string | null): boolean {
  try {
    const entry = stored === undefined ? localStorage.getItem(SIGN_IN_STORAGE_KEY) : stored;
    if (!entry) return false;
    const config = { ...defaultConfig, ...JSON.parse(entry) } as GatewayConfig;
    return !isConfigured(config) && config.sidecarUrl === "";
  } catch {
    return false;
  }
}

/**
 * The session fields to store from a login or refresh answer: the server that
 * gave it (isSignedOut goes by it), the token, and when it was issued and
 * lapses. Both are measured on this browser's clock from
 * the lifetime the runtime reports, so renewal (sessionRefresh.ts) keeps no
 * copy of that lifetime and no clock skew between the two reaches it.
 */
export function sessionFrom(
  response: PlayerOneAuthLoginResponse,
  now = Date.now(),
): Pick<GatewayConfig, "sidecarUrl" | "sidecarToken" | "sidecarIssuedAtMs" | "sidecarExpiresAtMs"> {
  const lifetime = response.expiresInMs;
  const known = typeof lifetime === "number" && lifetime > 0;
  return {
    sidecarUrl: getPlayerOneAuthUrl(),
    sidecarToken: response.token, // secret-scan-ok: runtime-issued, not a literal
    sidecarIssuedAtMs: known ? now : undefined,
    sidecarExpiresAtMs: known ? now + lifetime : undefined,
  };
}
