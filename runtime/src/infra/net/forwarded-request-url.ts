/**
 * The URL a request actually arrived at, reconstructed safely from its headers.
 *
 * MOVED HERE, not written here. This was `reconstructWebhookUrl` in
 * `extensions/voice-call/src/webhook-security.ts`, where it had been hardened
 * against host-header injection for the telephony webhooks. Two more callers
 * need exactly it -- the A2A pairing route and section 02's A2A ingress, both
 * of which sign and verify `@authority` and `@scheme` and so must agree with
 * the peer about what host the request was addressed to. Core cannot import an
 * extension, so the choice was a second copy or a move, and a second copy of a
 * host-injection guard is the worst kind of copy to have. voice-call now
 * imports it back through `easy/plugin-sdk/forwarded-url`.
 *
 * WHAT IT GUARDS. A forwarding header is a claim by whatever sat in front of
 * the process, so it is trusted only when the caller said which hosts are
 * acceptable, or explicitly opted in, AND the request came from a trusted
 * proxy address when the caller named any. Everything else falls back to the
 * `Host` header and then to the URL the server itself saw. A hostname is
 * validated to RFC 1123 before it is believed, an `@` anywhere in a host
 * header is a rejection outright (`attacker.com:80@legitimate.com`), and an
 * IPv6 literal is unwrapped from its brackets rather than split on the first
 * colon.
 *
 * The body is unchanged from the version that shipped; only the names and the
 * context type are generalised, because "webhook" was never what it was about.
 */

/**
 * A header map as a raw `node:http` request hands it over, and the reader for
 * it.
 *
 * `gateway/http-utils.ts` has a `getHeader` too, and it takes an
 * `IncomingMessage`; there is no request object here, only its headers, which
 * is what lets the same function serve a webhook body already parsed by an
 * extension and a raw socket read by the gateway. voice-call re-exports these
 * two through the seam rather than keeping its own copy.
 */
export type HttpHeaderMap = Record<string, string | string[] | undefined>;

export function getHeader(headers: HttpHeaderMap, name: string): string | undefined {
  const target = name.toLowerCase();
  const direct = headers[target];
  const value = direct ?? Object.entries(headers).find(([key]) => key.toLowerCase() === target)?.[1];
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

/**
 * What the reconstruction needs from a request: its headers, the URL the
 * server saw, and who it came from.
 */
export type ForwardedRequestContext = {
  headers: HttpHeaderMap;
  /** The URL as this process received it. The path and query come from here. */
  url: string;
  remoteAddress?: string;
};

export interface ForwardedUrlOptions {
  /**
   * Whitelist of allowed hostnames. If provided, only these hosts will be
   * accepted from forwarding headers. This prevents host header injection attacks.
   *
   * SECURITY: You must provide this OR set trustForwardingHeaders=true to use
   * X-Forwarded-Host headers. Without either, forwarding headers are ignored.
   */
  allowedHosts?: string[];
  /**
   * Explicitly trust X-Forwarded-* headers without a whitelist.
   * WARNING: Only set this to true if you trust your proxy configuration
   * and understand the security implications.
   *
   * @default false
   */
  trustForwardingHeaders?: boolean;
  /**
   * List of trusted proxy IP addresses. X-Forwarded-* headers will only be
   * trusted if the request comes from one of these IPs.
   * Requires remoteIP to be set for validation.
   */
  trustedProxyIPs?: string[];
  /**
   * The IP address of the incoming request (for proxy validation).
   */
  remoteIP?: string;
  /**
   * The scheme to assume when no trusted forwarding header says otherwise.
   *
   * Defaults to `https`, which is right for a public webhook and wrong for
   * anything reached over plain HTTP: a loopback caller reconstructs as
   * `https://...` and every comparison against its real origin fails. The A2A
   * ingress passes the scheme it is configured for.
   */
  defaultScheme?: "http" | "https";
  /**
   * Keep the port from the host header.
   *
   * Off by default, which is what the telephony webhooks assumed: their public
   * URLs are on 443 and the port never appears. A caller that compares the
   * reconstruction against a configured origin has to keep it, or every
   * instance not on a default port fails to recognise its own address. Found
   * by the two-instance A2A end-to-end test, which runs on ephemeral ports.
   */
  preservePort?: boolean;
}

/**
 * Validate that a hostname matches RFC 1123 format.
 * Prevents injection of malformed hostnames.
 */
function isValidHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) {
    return false;
  }
  // RFC 1123 hostname: alphanumeric, hyphens, dots
  // Also allow ngrok/tunnel subdomains
  const hostnameRegex = /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  return hostnameRegex.test(hostname);
}

/**
 * Safely extract hostname from a host header value.
 * Handles IPv6 addresses and prevents injection via malformed values.
 */
function extractHostname(hostHeader: string): string | null {
  if (!hostHeader) {
    return null;
  }

  let hostname: string;

  // Handle IPv6 addresses: [::1]:8080
  if (hostHeader.startsWith("[")) {
    const endBracket = hostHeader.indexOf("]");
    if (endBracket === -1) {
      return null; // Malformed IPv6
    }
    hostname = hostHeader.substring(1, endBracket);
    return hostname.toLowerCase();
  }

  // Handle IPv4/domain with optional port
  // Check for @ which could indicate user info injection attempt
  if (hostHeader.includes("@")) {
    return null; // Reject potential injection: attacker.com:80@legitimate.com
  }

  hostname = hostHeader.split(":")[0];

  // Validate the extracted hostname
  if (!isValidHostname(hostname)) {
    return null;
  }

  return hostname.toLowerCase();
}

function extractHostnameFromHeader(headerValue: string): string | null {
  const first = headerValue.split(",")[0]?.trim();
  if (!first) {
    return null;
  }
  return extractHostname(first);
}

function normalizeAllowedHosts(allowedHosts?: string[]): Set<string> | null {
  if (!allowedHosts || allowedHosts.length === 0) {
    return null;
  }
  const normalized = new Set<string>();
  for (const host of allowedHosts) {
    const extracted = extractHostname(host.trim());
    if (extracted) {
      normalized.add(extracted);
    }
  }
  return normalized.size > 0 ? normalized : null;
}

/** The host:port a URL carries, for the port fallback below. */
function hostFromContextUrl(raw: string): string | undefined {
  try {
    return new URL(raw).host;
  } catch {
    return undefined;
  }
}

/**
 * The port from a host header value, if it names one.
 *
 * IPv6 literals wrap the address in brackets, so the port is whatever follows
 * the closing one; everything else is the tail after the single colon, and a
 * value with several colons and no brackets is not a host:port at all.
 */
function extractPort(hostHeader: string | undefined): string | null {
  if (!hostHeader) {
    return null;
  }
  const first = hostHeader.split(",")[0]?.trim();
  if (!first) {
    return null;
  }
  const afterBracket = first.startsWith("[") ? first.slice(first.indexOf("]") + 1) : first;
  const colon = afterBracket.lastIndexOf(":");
  if (colon < 0 || (!first.startsWith("[") && afterBracket.indexOf(":") !== colon)) {
    return null;
  }
  const port = afterBracket.slice(colon + 1);
  return /^[0-9]{1,5}$/.test(port) ? port : null;
}

/**
 * Reconstruct the URL a request was addressed to, from its headers.
 *
 * SECURITY: validates host headers to prevent host-header injection. When
 * using forwarding headers (X-Forwarded-Host and friends), always pass
 * `allowedHosts` to whitelist valid hostnames.
 *
 * Behind a reverse proxy (Tailscale, nginx, ngrok) the URL the caller used
 * differs from the local request URL, so the standard forwarding headers
 * reconstruct it.
 *
 * Priority order:
 * 1. X-Forwarded-Proto + X-Forwarded-Host (standard proxy headers)
 * 2. X-Original-Host (nginx)
 * 3. Ngrok-Forwarded-Host (ngrok specific)
 * 4. Host header (direct connection)
 */
export function reconstructForwardedRequestUrl(
  ctx: ForwardedRequestContext,
  options?: ForwardedUrlOptions,
): string {
  const { headers } = ctx;

  // SECURITY: Only trust forwarding headers if explicitly configured.
  // Either allowedHosts must be set (for whitelist validation) or
  // trustForwardingHeaders must be true (explicit opt-in to trust).
  const allowedHosts = normalizeAllowedHosts(options?.allowedHosts);
  const hasAllowedHosts = allowedHosts !== null;
  const explicitlyTrusted = options?.trustForwardingHeaders === true;

  // Also check trusted proxy IPs if configured
  const trustedProxyIPs = options?.trustedProxyIPs?.filter(Boolean) ?? [];
  const hasTrustedProxyIPs = trustedProxyIPs.length > 0;
  const remoteIP = options?.remoteIP ?? ctx.remoteAddress;
  const fromTrustedProxy = !hasTrustedProxyIPs || (remoteIP ? trustedProxyIPs.includes(remoteIP) : false);

  // Only trust forwarding headers if: (has whitelist OR explicitly trusted) AND from trusted proxy
  const shouldTrustForwardingHeaders = (hasAllowedHosts || explicitlyTrusted) && fromTrustedProxy;

  const isAllowedForwardedHost = (host: string): boolean => !allowedHosts || allowedHosts.has(host);

  // Determine protocol - only trust X-Forwarded-Proto from trusted proxies
  let proto: string = options?.defaultScheme ?? "https";
  if (shouldTrustForwardingHeaders) {
    const forwardedProto = getHeader(headers, "x-forwarded-proto");
    if (forwardedProto === "http" || forwardedProto === "https") {
      proto = forwardedProto;
    }
  }

  // Determine host - with security validation
  let host: string | null = null;

  if (shouldTrustForwardingHeaders) {
    // Try forwarding headers in priority order
    const forwardingHeaders = ["x-forwarded-host", "x-original-host", "ngrok-forwarded-host"];

    for (const headerName of forwardingHeaders) {
      const headerValue = getHeader(headers, headerName);
      if (headerValue) {
        const extracted = extractHostnameFromHeader(headerValue);
        if (extracted && isAllowedForwardedHost(extracted)) {
          host = extracted;
          break;
        }
      }
    }
  }

  // Fallback to Host header if no valid forwarding header found
  if (!host) {
    const hostHeader = getHeader(headers, "host");
    if (hostHeader) {
      const extracted = extractHostnameFromHeader(hostHeader);
      if (extracted) {
        host = extracted;
      }
    }
  }

  // Last resort: try to extract from ctx.url
  if (!host) {
    try {
      const parsed = new URL(ctx.url);
      const extracted = extractHostname(parsed.host);
      if (extracted) {
        host = extracted;
      }
    } catch {
      // URL parsing failed - use empty string (will result in invalid URL)
      host = "";
    }
  }

  if (!host) {
    host = "";
  }

  // The port, when the caller asked to keep it. Taken from the same header the
  // host came from, and only after that host was validated and allowed.
  if (options?.preservePort && host) {
    const portSource =
      (shouldTrustForwardingHeaders ? getHeader(headers, "x-forwarded-host") : undefined) ??
      getHeader(headers, "host") ??
      hostFromContextUrl(ctx.url);
    const port = extractPort(portSource);
    if (port) {
      host = `${host}:${port}`;
    }
  }

  // The path and query, from the URL this process saw.
  //
  // THE BASE IS LOAD-BEARING. On a raw `node:http` request `ctx.url` is a PATH
  // ("/__a2a__/pair/request"), and `new URL` with no base throws on it, so the
  // reconstruction silently fell back to "/" and returned an origin with the
  // path cut off. Harmless where the caller only compares hosts, which is what
  // the telephony webhooks do; fatal where the path is inside a signature base,
  // because the verifier then reconstructs a URL the peer never signed and
  // every A2A request fails as `bad_signature`. Nothing from the base reaches
  // the result -- an absolute `ctx.url` ignores it, and the host comes from the
  // headers above.
  let path = "/";
  try {
    const parsed = new URL(ctx.url, "http://invalid.invalid");
    path = parsed.pathname + parsed.search;
  } catch {
    // Neither a URL nor a path. Keep "/".
  }

  return `${proto}://${host}${path}`;
}
