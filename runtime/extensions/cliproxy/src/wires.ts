import type { ModelApi } from "player-one/plugin-sdk/provider-models";

export const CLIPROXY_PROVIDER_ID = "cliproxy";
export const CLIPROXY_DEFAULT_BASE_URL = "http://127.0.0.1:8317/v1";

/**
 * Known CLIProxyAPI wire path suffixes ordered longest-first so stripping a
 * configured connection URL yields the router's root while keeping any
 * reverse-proxy path prefix intact (for example `https://host.example/cpa/v1`
 * normalizes to `https://host.example/cpa`).
 */
const WIRE_PATH_SUFFIXES = [
  "/openai/v1/chat/completions",
  "/openai/v1/responses",
  "/openai/v1/models",
  "/openai/v1",
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/messages",
  "/v1/models",
  "/v1beta/models",
  "/v1beta",
  "/v1",
] as const;

/**
 * Normalizes a CLIProxyAPI connection URL down to its router root (no trailing
 * slash, no query/fragment, no wire suffix). Fails closed on non-http(s) URLs
 * or URLs carrying embedded userinfo so wire URLs never change origin or
 * smuggle credentials.
 */
export function normalizeCliProxyRootUrl(baseUrl: string | undefined): string | undefined {
  if (typeof baseUrl !== "string") {
    return undefined;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username || parsed.password) {
    return undefined;
  }

  let pathname = parsed.pathname.replace(/\/+$/u, "");
  const lowerPath = pathname.toLowerCase();
  for (const suffix of WIRE_PATH_SUFFIXES) {
    if (lowerPath === suffix || lowerPath.endsWith(suffix)) {
      pathname = pathname.slice(0, pathname.length - suffix.length).replace(/\/+$/u, "");
      break;
    }
  }
  return `${parsed.origin}${pathname}`;
}

/**
 * Maps a CLIProxyAPI connection base URL onto each native wire endpoint
 * CLIProxyAPI v8 serves on that same origin:
 * - `anthropic-messages` -> `<root>` (pi-ai appends `/v1/messages`)
 * - `openai-responses` -> `<root>/v1` (pi-ai appends `/responses`)
 * - `openai-completions` -> `<root>/v1` (pi-ai appends `/chat/completions`)
 * - `google-generative-ai` -> `<root>/v1beta` (pi-ai appends `/models/...`)
 */
export function buildCliProxyWireBaseUrls(baseUrl: string): Partial<Record<ModelApi, string>> {
  const root = normalizeCliProxyRootUrl(baseUrl);
  if (!root) {
    return {};
  }
  return {
    "anthropic-messages": root,
    "openai-responses": `${root}/v1`,
    "openai-completions": `${root}/v1`,
    "google-generative-ai": `${root}/v1beta`,
  };
}
