/**
 * The reconstruction, at the two ends it is used from.
 *
 * `extensions/voice-call/src/webhook-security.test.ts` still owns the
 * telephony cases this was hardened for. These are the ones core added when it
 * moved here: a RAW `node:http` request, whose `url` is a path and not an
 * absolute URL, and the two options an origin comparison needs.
 */

import { describe, expect, it } from "vitest";
import { reconstructForwardedRequestUrl } from "./forwarded-request-url.js";

const rawRequest = (host: string, url: string) => ({ headers: { host }, url });

describe("reconstructForwardedRequestUrl", () => {
  it("keeps the path of a raw node:http request", () => {
    // `req.url` on a raw request is a path, which `new URL` alone cannot parse.
    // Losing it is invisible to a caller that compares origins and fatal to one
    // that verifies a signature over `@path`.
    expect(
      reconstructForwardedRequestUrl(rawRequest("example.test", "/__a2a__/pair/request?x=1"), {
        allowedHosts: ["example.test"],
      }),
    ).toBe("https://example.test/__a2a__/pair/request?x=1");
  });

  it("keeps the path of an absolute context url", () => {
    expect(
      reconstructForwardedRequestUrl(rawRequest("example.test", "https://example.test/hooks/voice?call=7"), {
        allowedHosts: ["example.test"],
      }),
    ).toBe("https://example.test/hooks/voice?call=7");
  });

  it("assumes https, and takes http when the caller says so", () => {
    expect(reconstructForwardedRequestUrl(rawRequest("example.test", "/x"))).toBe("https://example.test/x");
    expect(reconstructForwardedRequestUrl(rawRequest("example.test", "/x"), { defaultScheme: "http" })).toBe(
      "http://example.test/x",
    );
  });

  it("drops the port unless asked, because a public webhook has none", () => {
    expect(reconstructForwardedRequestUrl(rawRequest("127.0.0.1:41811", "/x"))).toBe("https://127.0.0.1/x");
    expect(reconstructForwardedRequestUrl(rawRequest("127.0.0.1:41811", "/x"), { preservePort: true })).toBe(
      "https://127.0.0.1:41811/x",
    );
  });

  it("does not take the port from a forwarding header whose host it rejected", () => {
    // The host fell back to the Host header and the PORT did not: it was taken
    // from `x-forwarded-host` whatever that header's host turned out to be, so
    // a proxy naming an internal host dropped the port of the host actually in
    // use, and every origin comparison failed on an instance not on 443.
    expect(
      reconstructForwardedRequestUrl(
        { headers: { host: "a.example:8443", "x-forwarded-host": "evil.example" }, url: "/p" },
        { allowedHosts: ["a.example"], preservePort: true },
      ),
    ).toBe("https://a.example:8443/p");
  });

  it("believes a forwarded scheme only when somebody vouched for the hop", () => {
    const headers = { host: "a.example", "x-forwarded-proto": "https" };
    // No trusted proxies named: the scheme is the caller's to choose, and a
    // route that signs `@scheme` would be binding a value the caller picked.
    expect(
      reconstructForwardedRequestUrl({ headers, url: "/p" }, { allowedHosts: ["a.example"], defaultScheme: "http" }),
    ).toBe("http://a.example/p");
    // Named and matched: believed.
    expect(
      reconstructForwardedRequestUrl(
        { headers, url: "/p", remoteAddress: "10.0.0.2" },
        { allowedHosts: ["a.example"], defaultScheme: "http", trustedProxyIPs: ["10.0.0.2"] },
      ),
    ).toBe("https://a.example/p");
    // Or opted into explicitly, which is what the telephony webhooks do.
    expect(
      reconstructForwardedRequestUrl(
        { headers, url: "/p" },
        { allowedHosts: ["a.example"], defaultScheme: "http", trustForwardingHeaders: true },
      ),
    ).toBe("https://a.example/p");
  });

  it("keeps an IPv6 literal a URL", () => {
    // `new URL("http://[::1]:8080").hostname` is `::1`, unbracketed. Splitting
    // that on the first colon left an empty host and the reconstruction emitted
    // `http://::1:8080`, which is not a URL, so an instance on an IPv6 address
    // refused every peer request.
    expect(reconstructForwardedRequestUrl({ headers: { host: "[::1]:8080" }, url: "/p" }, { preservePort: true })).toBe(
      "https://[::1]:8080/p",
    );
    expect(reconstructForwardedRequestUrl({ headers: { host: "[::1]" }, url: "/p" })).toBe("https://[::1]/p");
  });

  it("refuses a multi-colon host header that is not an IPv6 address", () => {
    // The bare-IPv6 branch was "more than two colons and no bracket, return it
    // verbatim", out of a function whose docstring says it prevents injection
    // via malformed values: the one branch in it that believed its input. Both
    // callers today pass an `allowedHosts` list, so the allowlist was what
    // saved them, and the next caller that does not would have found out the
    // hard way.
    expect(reconstructForwardedRequestUrl({ headers: { host: "a:b:c" }, url: "/p" })).toBe("https:///p");
    expect(reconstructForwardedRequestUrl({ headers: { host: "evil.test:1:2" }, url: "/p" })).toBe("https:///p");
    // And a genuine bare literal, as `new URL(...).hostname` hands it over,
    // still works: the point is validating it, not refusing the shape.
    expect(reconstructForwardedRequestUrl({ headers: { host: "::1" }, url: "/p" })).toBe("https://[::1]/p");
    expect(reconstructForwardedRequestUrl({ headers: { host: "fe80::1ff:fe23:4567:890a" }, url: "/p" })).toBe(
      "https://[fe80::1ff:fe23:4567:890a]/p",
    );
  });

  it("refuses a host header carrying user info", () => {
    // `attacker.test:80@example.test` reads as example.test to a careless
    // parser. The host falls back to nothing, not to the attacker's name.
    expect(reconstructForwardedRequestUrl(rawRequest("attacker.test:80@example.test", "/x"))).toBe("https:///x");
  });

  it("ignores a forwarding header for a host the caller did not allow", () => {
    expect(
      reconstructForwardedRequestUrl(
        { headers: { host: "example.test", "x-forwarded-host": "attacker.test" }, url: "/x" },
        { allowedHosts: ["example.test"] },
      ),
    ).toBe("https://example.test/x");
  });
});
