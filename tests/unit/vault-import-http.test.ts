import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { isDirectLoopbackVaultImport } from "../../easyclaw/src/vault/import-http.js";

function request(overrides: {
  remoteAddress?: string;
  localAddress?: string;
  localPort?: number;
  headers?: Record<string, string>;
} = {}): IncomingMessage {
  return {
    socket: {
      remoteAddress: overrides.remoteAddress ?? "127.0.0.1",
      localAddress: overrides.localAddress ?? "127.0.0.1",
      localPort: overrides.localPort ?? 18789,
    },
    headers: {
      host: "127.0.0.1:18789",
      ...overrides.headers,
    },
  } as IncomingMessage;
}

describe("agent Vault import HTTP boundary", () => {
  it("accepts only a direct loopback request to the actual local listener", () => {
    expect(isDirectLoopbackVaultImport(request())).toBe(true);
    expect(
      isDirectLoopbackVaultImport(request({ remoteAddress: "10.0.0.5" })),
    ).toBe(false);
    expect(isDirectLoopbackVaultImport(request({ localAddress: "10.0.0.8" }))).toBe(false);
    expect(
      isDirectLoopbackVaultImport(request({ headers: { host: "127.0.0.1:9999" } })),
    ).toBe(false);
    expect(
      isDirectLoopbackVaultImport(request({ headers: { "x-forwarded-for": "127.0.0.1" } })),
    ).toBe(false);
    expect(
      isDirectLoopbackVaultImport(request({ headers: { origin: "https://localhost:3248" } })),
    ).toBe(false);
  });
  it("denies every proxy header, one at a time", () => {
    // chunk 18 pin: the one-of-six case left five headers unexercised, and each
    // is the whole guard on its own.
    for (const name of [
      "forwarded",
      "via",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
    ]) {
      expect(
        isDirectLoopbackVaultImport(request({ headers: { [name]: "anything" } })),
        name,
      ).toBe(false);
    }
    // Control: the same request without the header is admitted, so each false
    // above is the header and not the fixture.
    expect(isDirectLoopbackVaultImport(request())).toBe(true);
  });

  it("accepts the IPv6 loopback spellings on the socket", () => {
    expect(
      isDirectLoopbackVaultImport(request({ remoteAddress: "::1", localAddress: "::1" })),
    ).toBe(true);
    expect(
      isDirectLoopbackVaultImport(
        request({ remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" }),
      ),
    ).toBe(true);
    expect(
      isDirectLoopbackVaultImport(request({ remoteAddress: "::2", localAddress: "::1" })),
    ).toBe(false);
  });

  it("compares the host header trimmed and case-folded, and refuses a missing one", () => {
    expect(
      isDirectLoopbackVaultImport(request({ headers: { host: "  127.0.0.1:18789  " } })),
    ).toBe(true);
    expect(
      isDirectLoopbackVaultImport(request({ headers: { host: undefined as unknown as string } })),
    ).toBe(false);
    expect(isDirectLoopbackVaultImport(request({ headers: { host: "localhost:18789" } }))).toBe(
      false,
    );
  });
});
