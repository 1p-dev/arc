import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { isDirectLoopbackVaultImport } from "../../plugin/src/vault-import-http.js";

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
});
