import path from "node:path";
import { isBlockedHostnameOrIp } from "../../infra/net/ssrf.js";
import { optionalText, uniqueStrings } from "../google-workspace-config.js";

/**
 * Pure configuration validation and normalization for custom OAuth 2.0 connections.
 *
 * Security invariants enforced here (and re-enforced on every outbound request):
 * - Endpoints (`authorizeUrl`, `tokenUrl`, `revocationUrl`, `apiBaseUrl`) must be
 *   plain `https://` URLs on port 443 with no userinfo, query, fragment, or wildcards.
 * - Hostnames are stored in normalized ASCII punycode (`URL.hostname.toLowerCase()`),
 *   never allowing wildcards, private IPs, or local/internal hostnames.
 * - API path prefixes always start AND end with `/` (e.g. `/api/` so `/api/` never
 *   matches `/api-admin`), with normalized segments and no percent-encoded dots/slashes.
 * - PKCE is always S256 (never configurable to off).
 */

export const CUSTOM_OAUTH_ADAPTER_ID = "custom-oauth";
export const CUSTOM_OAUTH_BROKER_CONSUMER = CUSTOM_OAUTH_ADAPTER_ID;
export const CUSTOM_OAUTH_SETUP_CONSUMER = `${CUSTOM_OAUTH_ADAPTER_ID}-setup`;
export const CUSTOM_OAUTH_TOKEN_ENV_ALIAS = "CUSTOM_OAUTH_ACCESS_TOKEN";

export type CustomOAuthAccess = "readonly" | "readwrite";
export type CustomOAuthClientAuthMethod = "body" | "basic";

export type CustomOAuthConfig = {
  name: string;
  authorizeUrl: string;
  tokenUrl: string;
  tokenHost: string;
  revocationUrl?: string;
  revocationHost?: string;
  issuer?: string;
  requestedScopes: string[];
  apiHost: string;
  apiPathPrefixes: string[];
  access: CustomOAuthAccess;
  clientAuthMethod: CustomOAuthClientAuthMethod;
  extraAuthorizeParams?: Record<string, string>;
};

const MAX_NAME_LENGTH = 64;
const MAX_URL_LENGTH = 1_024;
const MAX_SCOPES = 32;
const MAX_SCOPE_LENGTH = 256;
const MAX_EXTRA_PARAMS = 12;
const MAX_EXTRA_KEY_LENGTH = 64;
const MAX_EXTRA_VALUE_LENGTH = 256;

const SCOPE_PATTERN = /^[\x21-\x7e]{1,256}$/u;
const EXTRA_PARAM_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
const EXTRA_PARAM_VALUE_PATTERN = /^[\x20-\x7e]{1,256}$/u;
const ENCODED_PATH_TRAVERSAL = /%(?:2e|2f|5c)/iu;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * OAuth 2.0 protocol parameters that callers must never override via extraAuthorizeParams.
 */
export const RESERVED_AUTHORIZE_PARAMS = new Set([
  "client_id",
  "client_secret",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "code",
  "grant_type",
  "refresh_token",
]);

export function allowedMethodsForAccess(access: CustomOAuthAccess): readonly string[] {
  return access === "readonly" ? ["GET", "HEAD"] : ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
}

export function normalizeCustomOAuthName(value: unknown): string {
  const text = optionalText(value, MAX_NAME_LENGTH);
  if (!text || hasControlChar(text)) {
    throw new Error("Connection name is required (1-64 plain text characters).");
  }
  return text;
}

export function normalizePublicHttpsHost(hostname: string, label: string): string {
  const normalized = hostname.trim().toLowerCase();
  if (!normalized || normalized.includes("*") || normalized.includes(" ") || hasControlChar(normalized)) {
    throw new Error(`${label} must specify an exact hostname with no wildcards.`);
  }
  if (isBlockedHostnameOrIp(normalized)) {
    throw new Error(`${label} must target a public host, not a private or local address.`);
  }
  return normalized;
}

export function normalizeCustomOAuthEndpointUrl(value: unknown, label: string): { url: string; host: string } {
  const raw = optionalText(value, MAX_URL_LENGTH);
  if (!raw || hasControlChar(raw)) {
    throw new Error(`${label} must be a valid public HTTPS URL.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid public HTTPS URL.`);
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.port !== "" && parsed.port !== "443")
  ) {
    throw new Error(`${label} must be a plain HTTPS URL on port 443 with no query, fragment, or credentials.`);
  }
  const host = normalizePublicHttpsHost(parsed.hostname, label);
  parsed.port = "";
  return { url: parsed.toString(), host };
}

export function normalizeCustomOAuthIssuer(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const raw = optionalText(value, MAX_URL_LENGTH);
  if (!raw || hasControlChar(raw)) {
    throw new Error("Issuer must be a valid HTTPS URL with no query or fragment.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Issuer must be a valid HTTPS URL with no query or fragment.");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.port !== "" && parsed.port !== "443")
  ) {
    throw new Error("Issuer must be a plain HTTPS URL on port 443 with no query, fragment, or credentials.");
  }
  normalizePublicHttpsHost(parsed.hostname, "Issuer");
  // RFC 9207 compares issuer identifiers literally; preserve explicit path without trailing slash mutation if non-root,
  // while normalizing bare origin to origin without trailing slash (matching e.g. https://accounts.google.com).
  return parsed.pathname === "/" ? parsed.origin : `${parsed.origin}${parsed.pathname}`;
}

/**
 * Validates and normalizes an API path prefix.
 * Every prefix starts with `/` and ends with `/`, contains no dot segments or
 * percent-encoded dot/slash/backslash sequences, and is already posix-normalized.
 */
export function normalizeApiPathPrefix(rawPath: string): string {
  if (!rawPath || hasControlChar(rawPath) || /[\s\\#?]/u.test(rawPath)) {
    throw new Error("API path prefix contains invalid characters.");
  }
  if (ENCODED_PATH_TRAVERSAL.test(rawPath)) {
    throw new Error("API path prefix must not contain percent-encoded dots or slashes.");
  }
  if (rawPath.includes("//") || rawPath.split("/").includes("..") || rawPath.split("/").includes(".")) {
    throw new Error("API path prefix must not contain '.', '..', or '//'.");
  }
  const withLeading = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const withTrailing = withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
  const normalized = path.posix.normalize(withTrailing);
  if (normalized !== withTrailing || !normalized.startsWith("/") || !normalized.endsWith("/")) {
    throw new Error("API path prefix must be a normalized path ending with '/'.");
  }
  return normalized;
}

export function normalizeApiBaseUrl(value: unknown): {
  apiBaseUrl: string;
  apiHost: string;
  apiPathPrefix: string;
} {
  const raw = optionalText(value, MAX_URL_LENGTH);
  if (!raw || hasControlChar(raw)) {
    throw new Error("API base URL must be a valid public HTTPS URL.");
  }
  const { url, host } = normalizeCustomOAuthEndpointUrl(raw, "API base URL");
  // Validate the raw path before URL parsing collapses dot segments such as `/v1/../admin/`.
  const schemeEnd = raw.indexOf("://");
  const pathStart = schemeEnd >= 0 ? raw.indexOf("/", schemeEnd + 3) : -1;
  const rawPath = pathStart >= 0 ? raw.slice(pathStart) : "/";
  const apiPathPrefix = normalizeApiPathPrefix(rawPath);
  const parsed = new URL(url);
  if (normalizeApiPathPrefix(parsed.pathname || "/") !== apiPathPrefix) {
    throw new Error("API base URL path must be normalized with no dot segments.");
  }
  return {
    apiBaseUrl: `https://${host}${apiPathPrefix}`,
    apiHost: host,
    apiPathPrefix,
  };
}

export function normalizeCustomOAuthScopes(value: unknown): string[] {
  let parts: string[];
  if (typeof value === "string") {
    parts = value
      .split(/[\s,]+/u)
      .map((entry) => entry.trim())
      .filter(Boolean);
  } else if (Array.isArray(value)) {
    parts = value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
    if (parts.length !== value.length) {
      throw new Error("Scopes must be non-empty strings.");
    }
  } else {
    throw new Error("At least one OAuth scope is required.");
  }
  const deduped = uniqueStrings(parts);
  if (deduped.length === 0 || deduped.length > MAX_SCOPES) {
    throw new Error(`Scopes must contain between 1 and ${MAX_SCOPES} entries.`);
  }
  for (const scope of deduped) {
    if (scope.length > MAX_SCOPE_LENGTH || !SCOPE_PATTERN.test(scope)) {
      throw new Error("Each OAuth scope must contain only printable non-whitespace ASCII characters.");
    }
  }
  return deduped;
}

export function normalizeCustomOAuthAccess(value: unknown): CustomOAuthAccess {
  if (value === undefined || value === null || value === "") {
    return "readonly";
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "readonly" || normalized === "readwrite") {
      return normalized;
    }
  }
  throw new Error("access must be 'readonly' or 'readwrite'.");
}

export function normalizeClientAuthMethod(value: unknown): CustomOAuthClientAuthMethod {
  if (value === undefined || value === null || value === "") {
    return "body";
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "body" || normalized === "basic") {
      return normalized;
    }
  }
  throw new Error("clientAuthMethod must be 'body' or 'basic'.");
}

export function normalizeExtraAuthorizeParams(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const entries: Array<[string, string]> = [];
  if (typeof value === "string") {
    const tokens = value
      .split(/[&\r\n]+/u)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const token of tokens) {
      const sep = token.indexOf("=");
      if (sep <= 0) {
        throw new Error("extraAuthorizeParams entries must be key=value pairs (for example access_type=offline).");
      }
      entries.push([token.slice(0, sep).trim(), token.slice(sep + 1).trim()]);
    }
  } else if (typeof value === "object" && !Array.isArray(value)) {
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (typeof raw !== "string") {
        throw new Error("extraAuthorizeParams values must be strings.");
      }
      entries.push([key.trim(), raw.trim()]);
    }
  } else {
    throw new Error("extraAuthorizeParams must be key=value text or an object of string values.");
  }

  if (entries.length === 0) {
    return undefined;
  }
  if (entries.length > MAX_EXTRA_PARAMS) {
    throw new Error(`At most ${MAX_EXTRA_PARAMS} extra authorization parameters are allowed.`);
  }
  const result: Record<string, string> = {};
  for (const [key, val] of entries) {
    if (key.length > MAX_EXTRA_KEY_LENGTH || !EXTRA_PARAM_KEY_PATTERN.test(key)) {
      throw new Error(`Extra authorization parameter name '${key}' is invalid.`);
    }
    if (RESERVED_AUTHORIZE_PARAMS.has(key.toLowerCase())) {
      throw new Error(`Extra authorization parameter '${key}' is reserved and cannot be overridden.`);
    }
    if (val.length > MAX_EXTRA_VALUE_LENGTH || !EXTRA_PARAM_VALUE_PATTERN.test(val)) {
      throw new Error(`Extra authorization parameter '${key}' has an invalid value.`);
    }
    result[key] = val;
  }
  return result;
}

export function normalizeCustomOAuthConfig(input: Record<string, unknown>): CustomOAuthConfig {
  const name = normalizeCustomOAuthName(input.name);
  const { url: authorizeUrl } = normalizeCustomOAuthEndpointUrl(input.authorizeUrl, "Authorization URL");
  const { url: tokenUrl, host: tokenHost } = normalizeCustomOAuthEndpointUrl(input.tokenUrl, "Token URL");
  let revocationUrl: string | undefined;
  let revocationHost: string | undefined;
  if (input.revocationUrl !== undefined && input.revocationUrl !== null && input.revocationUrl !== "") {
    const rev = normalizeCustomOAuthEndpointUrl(input.revocationUrl, "Revocation URL");
    revocationUrl = rev.url;
    revocationHost = rev.host;
  }
  const issuer = normalizeCustomOAuthIssuer(input.issuer);
  const requestedScopes = normalizeCustomOAuthScopes(input.scopes ?? input.requestedScopes);

  let apiHost: string;
  let apiPathPrefixes: string[];
  if (input.apiBaseUrl !== undefined && input.apiBaseUrl !== null && input.apiBaseUrl !== "") {
    const base = normalizeApiBaseUrl(input.apiBaseUrl);
    apiHost = base.apiHost;
    apiPathPrefixes = [base.apiPathPrefix];
  } else if (
    typeof input.apiHost === "string" &&
    Array.isArray(input.apiPathPrefixes) &&
    input.apiPathPrefixes.length > 0
  ) {
    apiHost = normalizePublicHttpsHost(input.apiHost, "API host");
    const prefixes: string[] = [];
    for (const entry of input.apiPathPrefixes) {
      if (typeof entry !== "string") {
        throw new Error("API path prefixes must be strings.");
      }
      prefixes.push(normalizeApiPathPrefix(entry));
    }
    apiPathPrefixes = uniqueStrings(prefixes);
  } else {
    throw new Error("API base URL is required.");
  }

  const access = normalizeCustomOAuthAccess(input.access);
  const clientAuthMethod = normalizeClientAuthMethod(input.clientAuthMethod);
  const extraAuthorizeParams = normalizeExtraAuthorizeParams(input.extraAuthorizeParams);

  // Verify pinned tokenHost / revocationHost if explicitly present in stored JSON.
  if (typeof input.tokenHost === "string" && input.tokenHost.toLowerCase() !== tokenHost) {
    throw new Error("Token host does not match Token URL.");
  }
  if (
    revocationHost &&
    typeof input.revocationHost === "string" &&
    input.revocationHost.toLowerCase() !== revocationHost
  ) {
    throw new Error("Revocation host does not match Revocation URL.");
  }

  return {
    name,
    authorizeUrl,
    tokenUrl,
    tokenHost,
    ...(revocationUrl && revocationHost ? { revocationUrl, revocationHost } : {}),
    ...(issuer ? { issuer } : {}),
    requestedScopes,
    apiHost,
    apiPathPrefixes,
    access,
    clientAuthMethod,
    ...(extraAuthorizeParams ? { extraAuthorizeParams } : {}),
  };
}

/**
 * Expected RFC 9207 issuer identifier for a custom-OAuth config.
 * Uses the owner-configured `issuer` when set, otherwise the origin of `authorizeUrl`.
 */
export function expectedCustomOAuthIssuer(config: Pick<CustomOAuthConfig, "authorizeUrl" | "issuer">): string {
  return config.issuer ?? new URL(config.authorizeUrl).origin;
}
