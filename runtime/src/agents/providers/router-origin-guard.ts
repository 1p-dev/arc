import type { ModelApi } from "../../config/types.models.js";

const SUPPORTED_MODEL_API_MAP: Record<ModelApi, true> = {
  "openai-completions": true,
  "openai-responses": true,
  "openai-codex-responses": true,
  "anthropic-messages": true,
  "google-generative-ai": true,
  "github-copilot": true,
  "bedrock-converse-stream": true,
  ollama: true,
};

/**
 * True only when `value` is one of Arc's supported `ModelApi` wire names
 * (own-key check; rejects arbitrary strings and prototype keys).
 */
export function isSupportedModelApi(value: unknown): value is ModelApi {
  return typeof value === "string" && Object.hasOwn(SUPPORTED_MODEL_API_MAP, value);
}

/** Own-key lookup on a `wireBaseUrls` map, rejecting unsupported wire names and prototype keys. */
export function getOwnWireBaseUrl(
  wireBaseUrls: Partial<Record<ModelApi, string>> | undefined,
  api: string | undefined,
): string | undefined {
  if (!wireBaseUrls || !isSupportedModelApi(api) || !Object.hasOwn(wireBaseUrls, api)) {
    return undefined;
  }
  const value = wireBaseUrls[api];
  return typeof value === "string" ? value : undefined;
}

function parseHttpOrigin(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== "string") {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    // Reject embedded userinfo so a hook cannot smuggle credentials or host confusion.
    if (parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * True only when both URLs parse as http(s) URLs with no embedded credentials
 * and match on exact origin (scheme + host + port). Fails closed on invalid URLs.
 */
export function isSameOriginUrl(anchorBaseUrl: string | undefined, candidateUrl: string | undefined): boolean {
  const anchorOrigin = parseHttpOrigin(anchorBaseUrl);
  const candidateOrigin = parseHttpOrigin(candidateUrl);
  return anchorOrigin !== undefined && candidateOrigin !== undefined && anchorOrigin === candidateOrigin;
}

/**
 * Returns `candidateUrl` trimmed when it shares the exact http(s) origin of
 * `anchorBaseUrl`, otherwise `undefined`.
 */
export function resolveSameOriginUrl(
  anchorBaseUrl: string | undefined,
  candidateUrl: string | undefined,
): string | undefined {
  if (!isSameOriginUrl(anchorBaseUrl, candidateUrl)) {
    return undefined;
  }
  return candidateUrl?.trim();
}

/**
 * Filters a router hook's `wireBaseUrls` map to entries that stay strictly on
 * `anchorBaseUrl`'s origin. Off-origin or malformed entries are dropped.
 */
export function filterSameOriginWireBaseUrls(
  anchorBaseUrl: string | undefined,
  wireBaseUrls: Partial<Record<ModelApi, string>> | undefined,
): Partial<Record<ModelApi, string>> | undefined {
  if (!wireBaseUrls || typeof wireBaseUrls !== "object") {
    return undefined;
  }
  const filtered: Partial<Record<ModelApi, string>> = {};
  let count = 0;
  for (const [api, candidate] of Object.entries(wireBaseUrls)) {
    if (!isSupportedModelApi(api)) {
      continue;
    }
    const safe = resolveSameOriginUrl(anchorBaseUrl, candidate);
    if (safe) {
      filtered[api] = safe;
      count += 1;
    }
  }
  return count > 0 ? filtered : undefined;
}
