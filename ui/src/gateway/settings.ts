import type { GatewayConfig } from "./types";

const CONFIG_KEY = "oc:gateway";

export function getSidecarUrl(): string {
  return import.meta.env.VITE_SIDECAR_URL || window.location.origin;
}

export function getApiUrl(): string {
  return import.meta.env.VITE_API_URL || window.location.origin;
}

/** When true, skip sidecar login and show direct gateway URL + token fields. */
export function isDirectMode(): boolean {
  return import.meta.env.VITE_AUTH_MODE === "none";
}

export const defaultConfig: GatewayConfig = {
  url: "",
  token: "",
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
 * If gatewayUrl is empty or missing /ws path, use sensible defaults.
 */
export function resolveGatewayUrl(gatewayUrl: string | undefined | null): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const defaultUrl = `${protocol}//${window.location.host}/ws`;

  if (!gatewayUrl || !gatewayUrl.trim()) {
    return defaultUrl;
  }

  const normalised = normaliseUrl(gatewayUrl);
  
  // If URL doesn't end with /ws, add it (handles case where sidecar returns URL without path)
  try {
    const url = new URL(normalised);
    if (!url.pathname || url.pathname === "/") {
      url.pathname = "/ws";
      return url.toString();
    }
  } catch {
    // Invalid URL, return default
    return defaultUrl;
  }

  return normalised;
}

export function saveConfig(config: GatewayConfig): void {
  const normalised = { ...config, url: normaliseUrl(config.url) };
  localStorage.setItem(CONFIG_KEY, JSON.stringify(normalised));
}

export function isConfigured(config?: GatewayConfig): boolean {
  const c = config ?? loadConfig();
  return c.url.trim() !== "" && c.token.trim() !== "";
}
