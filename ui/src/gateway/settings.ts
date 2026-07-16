import type { GatewayConfig } from "./types";

const CONFIG_KEY = "oc:gateway";

/**
 * Base URL for the gateway-owned Easy auth API (login, refresh, logout and device RPCs).
 * Same-origin in production; for local development against a
 * remote instance set VITE_EASY_AUTH_URL to that instance's HTTPS origin.
 * VITE_SIDECAR_URL remains a legacy deployment alias.
 */
export function getEasyAuthUrl(): string {
  return (
    import.meta.env.VITE_EASY_AUTH_URL ||
    import.meta.env.VITE_SIDECAR_URL ||
    window.location.origin
  );
}

/**
 * Direct gateway-token mode is disabled: every instance now authenticates
 * through the Easy auth API, which mints per-device tokens. Kept as a function (rather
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
    const raw = localStorage.getItem(CONFIG_KEY);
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
 * Resolve gateway WebSocket URL with fallback to current host.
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
  localStorage.setItem(CONFIG_KEY, JSON.stringify(normalised));
}

export function isConfigured(config?: GatewayConfig): boolean {
  const c = config ?? loadConfig();
  // Easy auth no longer stores the shared gateway token; its session
  // (or a bootstrap/device credential) is what makes us "configured". The legacy
  // shared `token` is still accepted for backward compatibility.
  return (
    c.url.trim() !== "" &&
    (c.sidecarToken.trim() !== "" || c.bootstrapToken.trim() !== "" || c.token.trim() !== "")
  );
}
