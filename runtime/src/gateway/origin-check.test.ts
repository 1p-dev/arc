import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { SIDEKICK_EXTENSION_IDS, SIDEKICK_EXTENSION_ORIGINS } from "../infra/sidekick-extension-ids.js";
import { isLocalDirectRequest } from "./auth.js";
import { checkBrowserOrigin } from "./origin-check.js";

describe("checkBrowserOrigin", () => {
  it.each([
    {
      name: "accepts host-header fallback when explicitly enabled",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://127.0.0.1:18789",
        allowHostHeaderOriginFallback: true,
      },
      expected: { ok: true as const, matchedBy: "host-header-fallback" as const },
    },
    {
      name: "rejects same-origin host matches when fallback is disabled",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "https://gateway.example.com:18789",
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "accepts local loopback mismatches for local clients",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://localhost:5173",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-loopback" as const },
    },
    {
      name: "rejects loopback mismatches for non-local clients",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://localhost:5173",
        isLocalClient: false,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "accepts trimmed lowercase-normalized allowlist matches",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "https://CONTROL.example.com",
        allowedOrigins: [" https://control.example.com "],
      },
      expected: { ok: true as const, matchedBy: "allowlist" as const },
    },
    {
      name: "accepts wildcard allowlists even alongside specific entries",
      input: {
        requestHost: "gateway.tailnet.ts.net:18789",
        origin: "https://any-origin.example.com",
        allowedOrigins: ["https://control.example.com", " * "],
      },
      expected: { ok: true as const, matchedBy: "allowlist" as const },
    },
    {
      name: "accepts an explicitly allowlisted chrome-extension origin",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb",
        allowedOrigins: ["chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb"],
      },
      expected: { ok: true as const, matchedBy: "allowlist" as const },
    },
    {
      name: "rejects a chrome-extension origin that is not allowlisted",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "chrome-extension://unlistedaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        allowedOrigins: ["chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb"],
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "accepts a chrome-extension origin under a wildcard allowlist",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb",
        allowedOrigins: ["*"],
      },
      expected: { ok: true as const, matchedBy: "allowlist" as const },
    },
    {
      name: "rejects missing origin",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "",
      },
      expected: { ok: false as const, reason: "origin missing or invalid" },
    },
    {
      name: 'rejects literal "null" origin',
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "null",
      },
      expected: { ok: false as const, reason: "origin missing or invalid" },
    },
    {
      name: "rejects malformed origin URLs",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "not a url",
      },
      expected: { ok: false as const, reason: "origin missing or invalid" },
    },
    {
      name: "rejects mismatched origins",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "https://attacker.example.com",
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      // The exact journal shape of 0.3.206 int-3 abnormality 5:
      // remote=127.0.0.1 fwd=n/a origin=http://127.0.0.1:18789 host=127.0.0.1:18789
      name: "admits a same-origin loopback browser whose socket is loopback",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://127.0.0.1:18789",
        isLocalClient: false,
        isLoopbackRemote: true,
      },
      expected: { ok: true as const, matchedBy: "local-loopback" as const },
    },
    {
      name: "still refuses a loopback origin on another port",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://127.0.0.1:3000",
        isLocalClient: false,
        isLoopbackRemote: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "still refuses a rebinding origin that matches the Host header",
      input: {
        requestHost: "evil.example",
        origin: "http://evil.example",
        isLocalClient: false,
        isLoopbackRemote: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "still refuses the same origin when the socket peer is not loopback",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://127.0.0.1:18789",
        isLocalClient: false,
        isLoopbackRemote: false,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
  ])("$name", ({ input, expected }) => {
    expect(checkBrowserOrigin(input)).toEqual(expected);
  });
});

/**
 * The Sidekick extensions open their node connection with their own Origin and
 * are admitted without a config entry, as they are for framing. The case that
 * found it: the Web Store build refused by an instance whose list named only the
 * unpacked build, which every instance seeded before this did.
 */
describe("checkBrowserOrigin and the Sidekick extensions", () => {
  const [unpacked, ...published] = SIDEKICK_EXTENSION_ORIGINS;
  const id = SIDEKICK_EXTENSION_IDS[1];

  it.each([...SIDEKICK_EXTENSION_ORIGINS])("admits %s with no allowlist at all", (origin) => {
    expect(checkBrowserOrigin({ requestHost: "gateway.example.com", origin })).toEqual({
      ok: true,
      matchedBy: "sidekick-extension",
    });
  });

  it.each(published)("admits %s when the allowlist names only the unpacked build", (origin) => {
    expect(
      checkBrowserOrigin({
        requestHost: "gateway.example.com",
        origin,
        allowedOrigins: ["https://gateway.example.com", unpacked],
      }),
    ).toEqual({ ok: true, matchedBy: "sidekick-extension" });
  });

  it.each([
    { name: "another extension", origin: `chrome-extension://${"a".repeat(32)}` },
    {
      name: "the retired pre-rename publisher extension",
      origin: "chrome-extension://flnabefpklgfgenlnjgkibgiieliholn",
    },
    { name: "the same id under another scheme", origin: `moz-extension://${id}` },
    { name: "a host that starts with the id", origin: `chrome-extension://${id}.evil.example` },
    { name: "a host that ends with the id", origin: `chrome-extension://evil.${id}` },
    { name: "the id with a port", origin: `chrome-extension://${id}:443` },
    { name: "the extension's sign-in address as a web origin", origin: `https://${id}.chromiumapp.org` },
  ])("still refuses $name", ({ origin }) => {
    expect(checkBrowserOrigin({ requestHost: "gateway.example.com", origin })).toEqual({
      ok: false,
      reason: "origin not allowed",
    });
  });
});

/**
 * Why the loopback branch did not fire on mai.
 *
 * The probe's connection was as local as a connection gets -- peer 127.0.0.1,
 * no forwarding headers, Host `127.0.0.1:18789` -- and `isLocalClient` was
 * still false, so `checkBrowserOrigin`'s local-loopback branch never ran. The
 * cause is one line in `resolveClientIp`: when the peer is itself a configured
 * trusted proxy it fails closed unless a forwarded client came with it, and mai
 * lists 127.0.0.1 because it terminates TLS through a local reverse proxy.
 *
 * That fail-closed is deliberate and stays: this pins it as the cause, so the
 * next reader does not go looking for the bug in the origin check itself.
 */
function loopbackUpgradeRequest(): IncomingMessage {
  return {
    headers: { host: "127.0.0.1:18789", origin: "http://127.0.0.1:18789" },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
}

describe("isLocalDirectRequest on the probe's connection", () => {
  it("is true when no trusted proxy is configured", () => {
    expect(isLocalDirectRequest(loopbackUpgradeRequest(), [], false)).toBe(true);
  });

  it("is false once loopback is itself a trusted proxy, which is the refusal", () => {
    expect(isLocalDirectRequest(loopbackUpgradeRequest(), ["127.0.0.1"], false)).toBe(false);
    // And that is exactly the input the new branch answers on.
    expect(
      checkBrowserOrigin({
        requestHost: "127.0.0.1:18789",
        origin: "http://127.0.0.1:18789",
        isLocalClient: isLocalDirectRequest(loopbackUpgradeRequest(), ["127.0.0.1"], false),
        isLoopbackRemote: true,
      }),
    ).toEqual({ ok: true, matchedBy: "local-loopback" });
  });
});

/**
 * A warm gateway is given its owner's address after it has booted, so that
 * address is in no allowlist the boot seeded. The origin check admits the
 * instance's own public origin by itself, and nothing that only resembles it.
 */
describe("checkBrowserOrigin with the instance's public origin", () => {
  const publicOrigin = "https://owner.example.com";

  it("admits the public origin with no allowlist entry", () => {
    expect(checkBrowserOrigin({ origin: "https://owner.example.com", publicOrigin })).toEqual({
      ok: true,
      matchedBy: "public-origin",
    });
  });

  it("compares hosts case-insensitively, as a browser serialises them", () => {
    expect(checkBrowserOrigin({ origin: "https://OWNER.example.com", publicOrigin })).toEqual({
      ok: true,
      matchedBy: "public-origin",
    });
  });

  it.each([
    { name: "another scheme", origin: "http://owner.example.com" },
    { name: "another port", origin: "https://owner.example.com:8443" },
    { name: "a subdomain", origin: "https://evil.owner.example.com" },
    { name: "a suffix lookalike", origin: "https://owner.example.com.evil.test" },
    { name: "a prefix lookalike", origin: "https://xowner.example.com" },
    { name: "a userinfo trick", origin: "https://owner.example.com@evil.test" },
  ])("refuses $name", ({ origin }) => {
    expect(checkBrowserOrigin({ origin, publicOrigin })).toEqual({ ok: false, reason: "origin not allowed" });
  });

  it("admits nothing extra when no public origin is known", () => {
    expect(checkBrowserOrigin({ origin: "https://owner.example.com" })).toEqual({
      ok: false,
      reason: "origin not allowed",
    });
  });
});
