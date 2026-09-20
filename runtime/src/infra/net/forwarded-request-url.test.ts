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
