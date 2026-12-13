import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  getApprovedPlayerOneProxyHosts,
  getApprovedPlayerOneProxyOrigins,
  isApprovedPlayerOneWireUrl,
  normalizePlayerOneApprovedRootUrl,
  normalizePlayerOneApprovedWireUrl,
  PLAYER_ONE_APPROVED_PROXY_HOSTS,
  PLAYER_ONE_APPROVED_PROXY_ORIGINS,
  PLAYER_ONE_DEFAULT_PROXY_HOST,
  PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV,
  PLAYER_ONE_PROVIDER_BASE_URL,
  resolvePlayerOneApprovedSubscriptionUrl,
} from "./player-one-proxy-hosts.js";

const SUBSCRIPTION_PATH = "/v0/resource/plugins/cpa-key-billing/subscription";
const EXTRA_PROXY_HOST = "proxy.example.com";
const SECOND_EXTRA_PROXY_HOST = "proxy-eu.example.com";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __testing.resetExtraProxyHostsCache();
});

describe("player-one-proxy-hosts allowlist", () => {
  it("keeps providers.1p.dev as the sole built-in proxy host and refuses unconfigured extra hosts", () => {
    expect(PLAYER_ONE_DEFAULT_PROXY_HOST).toBe("providers.1p.dev");
    expect(PLAYER_ONE_PROVIDER_BASE_URL).toBe("https://providers.1p.dev");
    expect(PLAYER_ONE_APPROVED_PROXY_HOSTS).toEqual(["providers.1p.dev"]);
    expect(PLAYER_ONE_APPROVED_PROXY_ORIGINS).toEqual(["https://providers.1p.dev"]);
    expect(getApprovedPlayerOneProxyHosts()).toEqual(["providers.1p.dev"]);
    expect(getApprovedPlayerOneProxyOrigins()).toEqual(["https://providers.1p.dev"]);

    // With no override, an extra host is refused everywhere.
    expect(normalizePlayerOneApprovedRootUrl(`https://${EXTRA_PROXY_HOST}`)).toBeUndefined();
    expect(normalizePlayerOneApprovedRootUrl(`https://${EXTRA_PROXY_HOST}/v1`)).toBeUndefined();
    expect(normalizePlayerOneApprovedWireUrl(`https://${EXTRA_PROXY_HOST}/v1`)).toBeUndefined();
    expect(isApprovedPlayerOneWireUrl(`https://${EXTRA_PROXY_HOST}/v1`)).toBe(false);
    expect(resolvePlayerOneApprovedSubscriptionUrl(`https://${EXTRA_PROXY_HOST}`, SUBSCRIPTION_PATH)).toBeUndefined();
  });

  it("normalizes approved root and /v1 base forms (including uppercase and :443) for built-in and extra hosts", () => {
    vi.stubEnv(
      PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV,
      `  ${EXTRA_PROXY_HOST.toUpperCase()}:443 , ${SECOND_EXTRA_PROXY_HOST} `,
    );

    // Built-in constants remain frozen to providers.1p.dev; live accessors include the extras.
    expect(PLAYER_ONE_APPROVED_PROXY_HOSTS).toEqual(["providers.1p.dev"]);
    expect(PLAYER_ONE_APPROVED_PROXY_ORIGINS).toEqual(["https://providers.1p.dev"]);
    expect(getApprovedPlayerOneProxyHosts()).toEqual(["providers.1p.dev", EXTRA_PROXY_HOST, SECOND_EXTRA_PROXY_HOST]);
    expect(getApprovedPlayerOneProxyOrigins()).toEqual([
      "https://providers.1p.dev",
      `https://${EXTRA_PROXY_HOST}`,
      `https://${SECOND_EXTRA_PROXY_HOST}`,
    ]);

    for (const host of getApprovedPlayerOneProxyHosts()) {
      const expected = `https://${host}`;
      const upper = host.toUpperCase();
      for (const input of [
        `https://${host}`,
        `https://${host}/`,
        `https://${host}/v1`,
        `https://${host}/v1/`,
        `https://${host}/V1`,
        `https://${upper}`,
        `https://${upper}:443`,
        `https://${upper}:443/v1/`,
        `HTTPS://${upper}/v1`,
        `  https://${host}/v1/  `,
      ]) {
        expect(normalizePlayerOneApprovedRootUrl(input), input).toBe(expected);
        expect(resolvePlayerOneApprovedSubscriptionUrl(input, SUBSCRIPTION_PATH), input).toBe(
          `${expected}${SUBSCRIPTION_PATH}`,
        );
      }

      expect(normalizePlayerOneApprovedWireUrl(`https://${host}`)).toBe(expected);
      expect(normalizePlayerOneApprovedWireUrl(`https://${host}/`)).toBe(expected);
      expect(normalizePlayerOneApprovedWireUrl(`https://${host}/v1`)).toBe(`${expected}/v1`);
      expect(normalizePlayerOneApprovedWireUrl(`https://${host}/v1/`)).toBe(`${expected}/v1`);
      expect(normalizePlayerOneApprovedWireUrl(`https://${host}/v1beta`)).toBe(`${expected}/v1beta`);
      expect(normalizePlayerOneApprovedWireUrl(`https://${upper}:443/v1beta/`)).toBe(`${expected}/v1beta`);
      expect(isApprovedPlayerOneWireUrl(`https://${host}`)).toBe(true);
      expect(isApprovedPlayerOneWireUrl(`https://${host}/v1`)).toBe(true);
      expect(isApprovedPlayerOneWireUrl(`https://${host}/v1beta`)).toBe(true);
      // Wire paths remain case-sensitive and reject extra segments.
      expect(isApprovedPlayerOneWireUrl(`https://${host}/V1`)).toBe(false);
      expect(isApprovedPlayerOneWireUrl(`https://${host}/v1/v1`)).toBe(false);
      expect(isApprovedPlayerOneWireUrl(`https://${host}/v0/management`)).toBe(false);
    }

    // Clearing the override removes the extra host immediately on the next call.
    vi.stubEnv(PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV, "");
    expect(getApprovedPlayerOneProxyHosts()).toEqual(["providers.1p.dev"]);
    expect(normalizePlayerOneApprovedRootUrl(`https://${EXTRA_PROXY_HOST}`)).toBeUndefined();
    expect(normalizePlayerOneApprovedRootUrl("https://providers.1p.dev")).toBe("https://providers.1p.dev");
  });

  it("defaults omitted or blank usage baseUrl to providers.1p.dev", () => {
    const expected = `https://providers.1p.dev${SUBSCRIPTION_PATH}`;
    expect(resolvePlayerOneApprovedSubscriptionUrl(undefined, SUBSCRIPTION_PATH)).toBe(expected);
    expect(resolvePlayerOneApprovedSubscriptionUrl("", SUBSCRIPTION_PATH)).toBe(expected);
    expect(resolvePlayerOneApprovedSubscriptionUrl("   ", SUBSCRIPTION_PATH)).toBe(expected);
  });

  it("fails closed on near-miss hosts, trailing dots, userinfo, non-https, ports, query/hash, dot-segments, and encoding", () => {
    vi.stubEnv(PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV, EXTRA_PROXY_HOST);
    const nearMisses = [
      // Lookalike hosts, subdomains, suffixes, punycode
      "https://providers.1p.dev.evil.com",
      "https://providers.1p.dev.evil.com/v1",
      `https://${EXTRA_PROXY_HOST}.evil.com`,
      `https://${EXTRA_PROXY_HOST}.evil.com/v1`,
      "https://staging.providers.1p.dev",
      `https://sub.${EXTRA_PROXY_HOST}/v1`,
      "https://evil-providers.1p.dev",
      "https://providers-1p.dev",
      "https://example.com",
      "https://other-proxy.example.com",
      "https://xn--providers-1p.dev",
      // Trailing dot (FQDN root dot)
      "https://providers.1p.dev.",
      "https://providers.1p.dev./v1",
      `https://${EXTRA_PROXY_HOST}.`,
      `https://${EXTRA_PROXY_HOST}./v1`,
      `https://${EXTRA_PROXY_HOST}.:443/v1`,
      // Userinfo (named, password, empty @, host-before-@)
      "https://x@providers.1p.dev", // pii-ok: synthetic hostile URL userinfo test fixture
      `https://x@${EXTRA_PROXY_HOST}/v1`, // pii-ok: synthetic hostile URL userinfo test fixture
      `https://user:secret@${EXTRA_PROXY_HOST}/v1`, // pii-ok: synthetic hostile URL userinfo test fixture
      "https://@providers.1p.dev",
      `https://@${EXTRA_PROXY_HOST}/v1`,
      "https://providers.1p.dev@evil.com/v1", // pii-ok: synthetic hostile URL userinfo test fixture
      `https://${EXTRA_PROXY_HOST}\\@evil.com/v1`,
      // Non-https schemes
      "http://providers.1p.dev",
      "http://providers.1p.dev/v1",
      `http://${EXTRA_PROXY_HOST}`,
      `http://${EXTRA_PROXY_HOST}/v1`,
      "http://127.0.0.1:8317/v1",
      "file:///etc/passwd",
      "javascript:alert(1)",
      // Different or malformed ports
      "https://providers.1p.dev:8443",
      "https://providers.1p.dev:8443/v1",
      `https://${EXTRA_PROXY_HOST}:8443/v1`,
      `https://${EXTRA_PROXY_HOST}:80`,
      `https://${EXTRA_PROXY_HOST}:444`,
      "https://providers.1p.dev:0",
      "https://providers.1p.dev:0443/v1",
      `https://${EXTRA_PROXY_HOST}:`,
      // Query / fragment (including bare ? and #)
      "https://providers.1p.dev/v1?x=1",
      `https://${EXTRA_PROXY_HOST}/v1?`,
      "https://providers.1p.dev/v1#frag",
      `https://${EXTRA_PROXY_HOST}/v1#`,
      // Dot-segments, percent-encoding, unapproved paths, non-ASCII lookalikes
      `https://${EXTRA_PROXY_HOST}/v0/../v1`,
      "https://providers.1p.dev/./v1",
      "https://providers.1p.dev/%761",
      `https://${EXTRA_PROXY_HOST}/v1/v1`,
      `https://${EXTRA_PROXY_HOST}/v0/management`,
      "https://рroviders.1p.dev/v1", // Cyrillic 'р' lookalike
      "https://providers.1p.dev/v1\n",
      "not-a-url",
    ];

    for (const hostile of nearMisses) {
      expect(normalizePlayerOneApprovedRootUrl(hostile), `root: ${hostile}`).toBeUndefined();
      expect(normalizePlayerOneApprovedWireUrl(hostile), `wire: ${hostile}`).toBeUndefined();
      expect(isApprovedPlayerOneWireUrl(hostile), `isWire: ${hostile}`).toBe(false);
      expect(resolvePlayerOneApprovedSubscriptionUrl(hostile, SUBSCRIPTION_PATH), `usage: ${hostile}`).toBeUndefined();
    }
  });

  it("refuses IP literals, wildcards, schemes, paths, non-443 ports, userinfo, and malformed entries in PLAYER_ONE_EXTRA_PROXY_HOSTS without widening the list", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const invalidEntries = [
      // IPv4 (standard, octal, hex, decimal integer, shortened)
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "0x7f000001",
      "2130706433",
      "127.1",
      "127.0.0.1:443",
      // IPv6
      "[::1]",
      "::1",
      "[2001:db8::1]",
      // Wildcards
      "*.example.com",
      "*",
      "proxy.*.example.com",
      // Schemes and paths
      "https://proxy.example.com",
      "http://proxy.example.com",
      "proxy.example.com/v1",
      "proxy.example.com/",
      // Ports other than 443
      "proxy.example.com:8443",
      "proxy.example.com:80",
      "proxy.example.com:0443",
      "proxy.example.com:",
      // Userinfo, query, fragment, backslash, percent
      "user@proxy.example.com", // pii-ok: synthetic hostile URL userinfo test fixture
      "@proxy.example.com",
      "proxy.example.com?x=1",
      "proxy.example.com#frag",
      "proxy.example.com\\evil",
      "proxy.example.com%2f",
      // Malformed DNS names / loopback / non-ASCII / control chars
      "proxy.example.com.",
      ".proxy.example.com",
      "proxy..example.com",
      "localhost",
      "sub.localhost",
      "singlelabel",
      "-leading.example.com",
      "trailing-.example.com",
      `${"a".repeat(64)}.example.com`,
      "рroxy.example.com", // Cyrillic 'р'
      "proxy.example.com\n",
      "proxy.example.com\t",
    ];

    for (const bad of invalidEntries) {
      warnSpy.mockClear();
      __testing.resetExtraProxyHostsCache();
      vi.stubEnv(PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV, bad);

      expect(getApprovedPlayerOneProxyHosts(), bad).toEqual(["providers.1p.dev"]);
      expect(getApprovedPlayerOneProxyOrigins(), bad).toEqual(["https://providers.1p.dev"]);
      expect(normalizePlayerOneApprovedRootUrl("https://providers.1p.dev"), bad).toBe("https://providers.1p.dev");
      expect(normalizePlayerOneApprovedRootUrl(`https://${EXTRA_PROXY_HOST}`), bad).toBeUndefined();
      expect(warnSpy, bad).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps valid hosts while ignoring bad entries in a mixed list with one deduplicated warning line", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv(
      PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV,
      `providers.1p.dev, ${EXTRA_PROXY_HOST}, 127.0.0.1, *.evil.com, ${EXTRA_PROXY_HOST.toUpperCase()}, ${SECOND_EXTRA_PROXY_HOST}/v1, ,`,
    );

    expect(getApprovedPlayerOneProxyHosts()).toEqual(["providers.1p.dev", EXTRA_PROXY_HOST]);
    expect(normalizePlayerOneApprovedRootUrl(`https://${EXTRA_PROXY_HOST}`)).toBe(`https://${EXTRA_PROXY_HOST}`);
    expect(normalizePlayerOneApprovedRootUrl(`https://${SECOND_EXTRA_PROXY_HOST}`)).toBeUndefined();
    expect(normalizePlayerOneApprovedRootUrl("https://127.0.0.1")).toBeUndefined();
    expect(normalizePlayerOneApprovedRootUrl("https://providers.1p.dev")).toBe("https://providers.1p.dev");

    // Repeated calls with the same env value must not spam additional warnings.
    expect(isApprovedPlayerOneWireUrl(`https://${EXTRA_PROXY_HOST}/v1`)).toBe(true);
    expect(getApprovedPlayerOneProxyOrigins()).toEqual(["https://providers.1p.dev", `https://${EXTRA_PROXY_HOST}`]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("[player-one-proxy-hosts]");
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("3 invalid PLAYER_ONE_EXTRA_PROXY_HOSTS entries");
  });

  it("logs only the ignored-entry count and never prints credentials or raw env entries in warnings", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secret = "s3cr3t-proxy-token-never-logged"; // secret-scan-ok: synthetic test fixture
    vi.stubEnv(
      PLAYER_ONE_EXTRA_PROXY_HOSTS_ENV,
      `https://user:${secret}@${EXTRA_PROXY_HOST}/v1, ${EXTRA_PROXY_HOST}?key=${secret}`, // pii-ok: synthetic hostile URL userinfo test fixture
    );

    expect(getApprovedPlayerOneProxyHosts()).toEqual(["providers.1p.dev"]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().map(String).join(" ");
    expect(logged).toContain("[player-one-proxy-hosts]");
    expect(logged).toContain("2 invalid PLAYER_ONE_EXTRA_PROXY_HOSTS entries");
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain("user:");
    expect(logged).not.toContain(EXTRA_PROXY_HOST);
  });
});
