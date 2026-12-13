/**
 * Single approved-hosts list and fail-closed URL validation for Player One's
 * centrally managed CLIProxyAPI proxies (full provider and trial extensions).
 *
 * Never trust an arbitrary `baseUrl` from a platform response or config: the
 * client key is sent wherever the URL points. `providers.1p.dev` is always
 * built in; an operator who runs an additional proxy adds its hostname through
 * the host-only `PLAYER_ONE_EXTRA_PROXY_HOSTS` environment variable.
 */

import { isIP } from "node:net";

export const PLAYER_ONE_DEFAULT_PROXY_HOST = "providers.1p.dev";
export const PLAYER_ONE_PROVIDER_BASE_URL = `https://${PLAYER_ONE_DEFAULT_PROXY_HOST}`;
export const PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV = "PLAYER_ONE_EXTRA_PROXY_HOSTS";

const BUILTIN_APPROVED_PROXY_HOSTS = Object.freeze([PLAYER_ONE_DEFAULT_PROXY_HOST] as const);
const APPROVED_BASE_PATHS: ReadonlySet<string> = new Set(["", "/v1"]);
const APPROVED_WIRE_PATHS: ReadonlySet<string> = new Set(["", "/v1", "/v1beta"]);
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const HTTPS_AUTHORITY_AND_PATH_RE = /^https:\/\/([^/]+)(\/.*)?$/i;
const STRICT_HTTPS_AUTHORITY_RE = /^[A-Za-z0-9.-]+(?::443)?$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALL_DIGITS_RE = /^[0-9]+$/;
const MAX_HOSTNAME_LENGTH = 253;
const MAX_LOGGED_INVALID_ENV_VALUES = 64;

/**
 * Built-in approved HTTPS hostnames for Player One's hosted CLIProxyAPI proxies.
 * This constant holds only the built-in list (`providers.1p.dev`); operators may
 * extend the effective allowlist at runtime through the host-only
 * `PLAYER_ONE_EXTRA_PROXY_HOSTS` environment variable (read by the validators
 * and `getApprovedPlayerOneProxyHosts()` / `getApprovedPlayerOneProxyOrigins()`).
 */
export const PLAYER_ONE_APPROVED_PROXY_HOSTS = BUILTIN_APPROVED_PROXY_HOSTS;

/**
 * Built-in approved HTTPS origins corresponding to `PLAYER_ONE_APPROVED_PROXY_HOSTS`.
 * Runtime validators and `getApprovedPlayerOneProxyOrigins()` also include valid
 * hosts from the host-only `PLAYER_ONE_EXTRA_PROXY_HOSTS` environment variable.
 */
export const PLAYER_ONE_APPROVED_PROXY_ORIGINS: readonly string[] = Object.freeze(
  PLAYER_ONE_APPROVED_PROXY_HOSTS.map((host) => `https://${host}`),
);

type ApprovedProxyHostState = {
  rawEnv: string | undefined;
  hosts: readonly string[];
  origins: readonly string[];
  hostSet: ReadonlySet<string>;
};

const DEFAULT_APPROVED_STATE: ApprovedProxyHostState = {
  rawEnv: undefined,
  hosts: BUILTIN_APPROVED_PROXY_HOSTS,
  origins: PLAYER_ONE_APPROVED_PROXY_ORIGINS,
  hostSet: new Set<string>(BUILTIN_APPROVED_PROXY_HOSTS),
};

let cachedState: ApprovedProxyHostState = DEFAULT_APPROVED_STATE;
const loggedInvalidEnvValues = new Set<string>();

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function formatInvalidEntryForLog(rawEntry: string): string {
  const bounded = rawEntry.length > 80 ? `${rawEntry.slice(0, 80)}...` : rawEntry;
  return JSON.stringify(bounded);
}

/**
 * Validates one comma-separated hostname entry from `PLAYER_ONE_EXTRA_PROXY_HOSTS`.
 * Accepts only strict ASCII DNS hostnames (optional `:443`, at least two labels,
 * non-numeric TLD, not `localhost`), refusing IPv4/IPv6 literals (including octal,
 * hex, integer and shortened forms), wildcards, schemes, paths, userinfo, non-443
 * ports, trailing dots, query/fragment, and control characters.
 */
function parseExtraProxyHostEntry(trimmed: string): string | undefined {
  if (
    !trimmed ||
    !PRINTABLE_ASCII_RE.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("%") ||
    !STRICT_HTTPS_AUTHORITY_RE.test(trimmed)
  ) {
    return undefined;
  }
  const hostCandidate = trimmed.endsWith(":443") ? trimmed.slice(0, -4) : trimmed;
  const hostLower = hostCandidate.toLowerCase();
  if (
    !hostLower ||
    hostLower.length > MAX_HOSTNAME_LENGTH ||
    hostLower.startsWith(".") ||
    hostLower.endsWith(".") ||
    hostLower.includes("..")
  ) {
    return undefined;
  }
  const labels = hostLower.split(".");
  if (labels.length < 2) {
    return undefined;
  }
  const tld = labels[labels.length - 1];
  if (!tld || ALL_DIGITS_RE.test(tld) || tld === "localhost") {
    return undefined;
  }
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${trimmed}`);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  if (parsed.hostname !== hostLower || isIP(parsed.hostname) !== 0) {
    return undefined;
  }
  if (parsed.origin !== `https://${parsed.hostname}`) {
    return undefined;
  }
  return parsed.hostname;
}

function resolveApprovedProxyHostState(): ApprovedProxyHostState {
  const rawEnv = process.env[PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV];
  if (rawEnv === undefined || rawEnv === "") {
    return DEFAULT_APPROVED_STATE;
  }
  if (cachedState.rawEnv === rawEnv) {
    return cachedState;
  }

  const hosts: string[] = [...BUILTIN_APPROVED_PROXY_HOSTS];
  const seen = new Set<string>(BUILTIN_APPROVED_PROXY_HOSTS);
  const invalidEntries: string[] = [];

  for (const rawEntry of rawEnv.split(",")) {
    if (hasAsciiControlChar(rawEntry)) {
      invalidEntries.push(rawEntry);
      continue;
    }
    const trimmed = rawEntry.trim();
    if (!trimmed) {
      continue;
    }
    const host = parseExtraProxyHostEntry(trimmed);
    if (!host) {
      invalidEntries.push(trimmed);
      continue;
    }
    if (!seen.has(host)) {
      seen.add(host);
      hosts.push(host);
    }
  }

  if (invalidEntries.length > 0 && !loggedInvalidEnvValues.has(rawEnv)) {
    if (loggedInvalidEnvValues.size >= MAX_LOGGED_INVALID_ENV_VALUES) {
      loggedInvalidEnvValues.clear();
    }
    loggedInvalidEnvValues.add(rawEnv);
    const invalidSummary = invalidEntries.slice(0, 5).map(formatInvalidEntryForLog).join(", ");
    const extra = invalidEntries.length > 5 ? ` (+${invalidEntries.length - 5} more)` : "";
    console.warn(
      `[player-one-proxy-hosts] ignored ${invalidEntries.length} invalid ${PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV} ${invalidEntries.length === 1 ? "entry" : "entries"}: ${invalidSummary}${extra}`,
    );
  }

  const nextState: ApprovedProxyHostState = {
    rawEnv,
    hosts: Object.freeze(hosts),
    origins: Object.freeze(hosts.map((host) => `https://${host}`)),
    hostSet: seen,
  };
  cachedState = nextState;
  return nextState;
}

/** Returns a plain frozen snapshot of the currently approved proxy hostnames. */
export function getApprovedPlayerOneProxyHosts(): readonly string[] {
  return resolveApprovedProxyHostState().hosts;
}

/** Returns a plain frozen snapshot of the currently approved HTTPS proxy origins. */
export function getApprovedPlayerOneProxyOrigins(): readonly string[] {
  return resolveApprovedProxyHostState().origins;
}

/** Test-only: clear cached env state and logged-warning deduplication. */
export const __testing = {
  resetExtraProxyHostsCache(): void {
    cachedState = DEFAULT_APPROVED_STATE;
    loggedInvalidEnvValues.clear();
  },
};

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
  if (!resolveApprovedProxyHostState().hostSet.has(parsed.hostname)) {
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
 * base forms on `providers.1p.dev` or any valid host configured via
 * `PLAYER_ONE_EXTRA_PROXY_HOSTS` (handling trailing slashes, case-insensitive
 * ASCII host, and explicit `:443`). Fails closed on any unapproved host,
 * trailing dot, non-443 port, plaintext `http:`, userinfo, query/fragment,
 * backslash, percent-encoding, dot-segment, or unapproved path.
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
 * (`""`, `"/v1"`, or `"/v1beta"`) on `providers.1p.dev` or a valid host
 * configured via `PLAYER_ONE_EXTRA_PROXY_HOSTS`.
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
