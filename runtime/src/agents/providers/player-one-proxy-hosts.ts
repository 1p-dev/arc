/**
 * Single approved-hosts list and fail-closed URL validation for Player One's
 * centrally managed CLIProxyAPI proxies (full provider and trial extensions).
 *
 * Never trust an arbitrary `baseUrl` from a platform response or config: the
 * client key is sent wherever the URL points. Adding the production host later
 * is a single-line addition to `PLAYER_ONE_APPROVED_PROXY_HOSTS`.
 */

export const PLAYER_ONE_DEFAULT_PROXY_HOST = "providers.1p.dev";
export const PLAYER_ONE_PROVIDER_BASE_URL = `https://${PLAYER_ONE_DEFAULT_PROXY_HOST}`;

/**
 * Approved HTTPS hostnames for Player One's hosted CLIProxyAPI proxies.
 * Adding production later is a one-line addition here.
 */
export const PLAYER_ONE_APPROVED_PROXY_HOSTS = [PLAYER_ONE_DEFAULT_PROXY_HOST, "dev.example.com"] as const;

export const PLAYER_ONE_APPROVED_PROXY_ORIGINS: readonly string[] = PLAYER_ONE_APPROVED_PROXY_HOSTS.map(
  (host) => `https://${host}`,
);

const APPROVED_PROXY_HOSTS: ReadonlySet<string> = new Set(PLAYER_ONE_APPROVED_PROXY_HOSTS);
const APPROVED_BASE_PATHS: ReadonlySet<string> = new Set(["", "/v1"]);
const APPROVED_WIRE_PATHS: ReadonlySet<string> = new Set(["", "/v1", "/v1beta"]);
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const HTTPS_AUTHORITY_AND_PATH_RE = /^https:\/\/([^/]+)(\/.*)?$/i;
const STRICT_HTTPS_AUTHORITY_RE = /^[A-Za-z0-9.-]+(?::443)?$/;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasRawDotSegment(rawPath: string): boolean {
  if (!rawPath) {
    return false;
  }
  return rawPath.split("/").some((segment) => segment === "." || segment === "..");
}

function parseApprovedPlayerOneUrl(rawUrl: string | undefined): { origin: string; pathname: string } | undefined {
  if (typeof rawUrl !== "string" || hasAsciiControlChar(rawUrl)) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    !PRINTABLE_ASCII_RE.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("%")
  ) {
    return undefined;
  }
  const structure = HTTPS_AUTHORITY_AND_PATH_RE.exec(trimmed);
  if (!structure) {
    return undefined;
  }
  const rawAuthority = structure[1];
  const rawPath = structure[2] ?? "";
  if (!STRICT_HTTPS_AUTHORITY_RE.test(rawAuthority) || hasRawDotSegment(rawPath)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "") {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined;
  }
  if (!APPROVED_PROXY_HOSTS.has(parsed.hostname)) {
    return undefined;
  }
  const canonicalOrigin = `https://${parsed.hostname}`;
  if (parsed.origin !== canonicalOrigin) {
    return undefined;
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return { origin: canonicalOrigin, pathname };
}

/**
 * Validates and normalizes a Player One proxy base URL to its canonical
 * approved HTTPS origin (`https://<approved-host>`). Accepts root and `/v1`
 * base forms on any host in `PLAYER_ONE_APPROVED_PROXY_HOSTS` (handling
 * trailing slashes, case-insensitive ASCII host, and explicit `:443`). Fails
 * closed on any unapproved host, trailing dot, non-443 port, plaintext `http:`,
 * userinfo, query/fragment, backslash, percent-encoding, dot-segment, or
 * unapproved path.
 */
export function normalizePlayerOneApprovedRootUrl(baseUrl: string | undefined): string | undefined {
  const parsed = parseApprovedPlayerOneUrl(baseUrl);
  if (!parsed || !APPROVED_BASE_PATHS.has(parsed.pathname.toLowerCase())) {
    return undefined;
  }
  return parsed.origin;
}

/**
 * Validates and normalizes a Player One proxy wire endpoint URL on an approved
 * HTTPS host (`""`, `"/v1"`, or `"/v1beta"`). Returns the canonical URL without
 * trailing slashes, or `undefined` when unapproved.
 */
export function normalizePlayerOneApprovedWireUrl(rawUrl: string | undefined): string | undefined {
  const parsed = parseApprovedPlayerOneUrl(rawUrl);
  if (!parsed || !APPROVED_WIRE_PATHS.has(parsed.pathname)) {
    return undefined;
  }
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * True only when `rawUrl` is an approved HTTPS Caddy-safe wire endpoint
 * (`""`, `"/v1"`, or `"/v1beta"`) on a host in `PLAYER_ONE_APPROVED_PROXY_HOSTS`.
 */
export function isApprovedPlayerOneWireUrl(rawUrl: string | undefined): boolean {
  return normalizePlayerOneApprovedWireUrl(rawUrl) !== undefined;
}

/**
 * Resolves the approved key-holder subscription usage URL for `configuredBaseUrl`.
 * Omitted or blank values default to `PLAYER_ONE_PROVIDER_BASE_URL`; any
 * non-empty value must normalize to an approved Player One proxy root or this
 * returns `undefined` (fail closed).
 */
export function resolvePlayerOneApprovedSubscriptionUrl(
  configuredBaseUrl: string | undefined,
  subscriptionPath: string,
): string | undefined {
  if (configuredBaseUrl !== undefined && hasAsciiControlChar(configuredBaseUrl)) {
    return undefined;
  }
  const raw = configuredBaseUrl === undefined ? PLAYER_ONE_PROVIDER_BASE_URL : configuredBaseUrl.trim();
  if (!raw) {
    return `${PLAYER_ONE_PROVIDER_BASE_URL}${subscriptionPath}`;
  }
  const approvedRoot = normalizePlayerOneApprovedRootUrl(raw);
  if (!approvedRoot) {
    return undefined;
  }
  return `${approvedRoot}${subscriptionPath}`;
}
