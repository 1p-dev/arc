import { describe, expect, it } from "vitest";
import {
  isApprovedPlayerOneWireUrl,
  normalizePlayerOneApprovedRootUrl,
  normalizePlayerOneApprovedWireUrl,
  PLAYER_ONE_APPROVED_PROXY_HOSTS,
  PLAYER_ONE_APPROVED_PROXY_ORIGINS,
  PLAYER_ONE_DEFAULT_PROXY_HOST,
  PLAYER_ONE_PROVIDER_BASE_URL,
  resolvePlayerOneApprovedSubscriptionUrl,
} from "./player-one-proxy-hosts.js";

const SUBSCRIPTION_PATH = "/v0/resource/plugins/cpa-key-billing/subscription";

describe("player-one-proxy-hosts allowlist", () => {
  it("lists both approved Player One proxy hosts in one place", () => {
    expect(PLAYER_ONE_DEFAULT_PROXY_HOST).toBe("providers.1p.dev");
    expect(PLAYER_ONE_PROVIDER_BASE_URL).toBe("https://providers.1p.dev");
    expect(PLAYER_ONE_APPROVED_PROXY_HOSTS).toEqual(["providers.1p.dev", "dev.example.com"]);
    expect(PLAYER_ONE_APPROVED_PROXY_ORIGINS).toEqual(["https://providers.1p.dev", "https://dev.example.com"]);
  });

  it("normalizes approved root and /v1 base forms (including uppercase and :443) for every approved host", () => {
    for (const host of PLAYER_ONE_APPROVED_PROXY_HOSTS) {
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
  });

  it("defaults omitted or blank usage baseUrl to providers.1p.dev", () => {
    const expected = `https://providers.1p.dev${SUBSCRIPTION_PATH}`;
    expect(resolvePlayerOneApprovedSubscriptionUrl(undefined, SUBSCRIPTION_PATH)).toBe(expected);
    expect(resolvePlayerOneApprovedSubscriptionUrl("", SUBSCRIPTION_PATH)).toBe(expected);
    expect(resolvePlayerOneApprovedSubscriptionUrl("   ", SUBSCRIPTION_PATH)).toBe(expected);
  });

  it("fails closed on near-miss hosts, trailing dots, userinfo, non-https, ports, query/hash, dot-segments, and encoding", () => {
    const nearMisses = [
      // Lookalike hosts, subdomains, suffixes, punycode
      "https://providers.1p.dev.evil.com",
      "https://providers.1p.dev.evil.com/v1",
      "https://dev.example.com.evil.com",
      "https://dev.example.com.evil.com/v1",
      "https://staging.providers.1p.dev",
      "https://dev.example.com/v1",
      "https://evil-providers.1p.dev",
      "https://providers-1p.dev",
      "https://dev.example.com",
      "https://providers.d2-1p.dev",
      "https://xn--providers-1p.dev",
      // Trailing dot (FQDN root dot)
      "https://providers.1p.dev.",
      "https://providers.1p.dev./v1",
      "https://dev.example.com.",
      "https://dev.example.com./v1",
      "https://dev.example.com.:443/v1",
      // Userinfo (named, password, empty @, host-before-@)
      "https://x@providers.1p.dev", // pii-ok: synthetic hostile URL userinfo test fixture
      "https://x@dev.example.com/v1", // pii-ok: synthetic hostile URL userinfo test fixture
      "https://user:secret@dev.example.com/v1", // pii-ok: synthetic hostile URL userinfo test fixture
      "https://@providers.1p.dev",
      "https://@dev.example.com/v1",
      "https://providers.1p.dev@evil.com/v1", // pii-ok: synthetic hostile URL userinfo test fixture
      "https://dev.example.com\\@evil.com/v1",
      // Non-https schemes
      "http://providers.1p.dev",
      "http://providers.1p.dev/v1",
      "http://dev.example.com",
      "http://dev.example.com/v1",
      "http://127.0.0.1:8317/v1",
      "file:///etc/passwd",
      "javascript:alert(1)",
      // Different or malformed ports
      "https://providers.1p.dev:8443",
      "https://providers.1p.dev:8443/v1",
      "https://dev.example.com:8443/v1",
      "https://dev.example.com:80",
      "https://dev.example.com:444",
      "https://providers.1p.dev:0",
      "https://providers.1p.dev:0443/v1",
      "https://dev.example.com:",
      // Query / fragment (including bare ? and #)
      "https://providers.1p.dev/v1?x=1",
      "https://dev.example.com/v1?",
      "https://providers.1p.dev/v1#frag",
      "https://dev.example.com/v1#",
      // Dot-segments, percent-encoding, unapproved paths, non-ASCII lookalikes
      "https://dev.example.com/v0/../v1",
      "https://providers.1p.dev/./v1",
      "https://providers.1p.dev/%761",
      "https://dev.example.com/v1/v1",
      "https://dev.example.com/v0/management",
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
});
