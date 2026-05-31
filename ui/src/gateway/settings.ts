import type { GatewayConfig } from "./types";

const CONFIG_KEY = "oc:gateway";

/**
 * Base URL for the sidecar HTTP API (auth/login, refresh, logout, device RPCs).
 * Same-origin in production (the sidecar serves the UI); for local dev against a
 * remote instance set VITE_SIDECAR_URL to that instance's https origin.
 */
export function getSidecarUrl(): string {
  return import.meta.env.VITE_SIDECAR_URL || window.location.origin;
}

/**
 * Direct (non-sidecar) mode is disabled: every instance now authenticates
 * through the sidecar, which mints per-device tokens. Kept as a function (rather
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
  // Sidecar mode no longer stores the shared gateway token; a sidecar session
  // (or a bootstrap/device credential) is what makes us "configured". The legacy
  // shared `token` is still accepted for backward compatibility.
  return (
    c.url.trim() !== "" &&
    (c.sidecarToken.trim() !== "" || c.bootstrapToken.trim() !== "" || c.token.trim() !== "")
  );
}
