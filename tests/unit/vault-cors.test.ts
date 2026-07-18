import { afterEach, describe, expect, it } from "vitest";
import {
  VAULT_ALLOW_LOOPBACK_ORIGINS_ENV,
  vaultCorsHeaders,
  vaultRequestOrigin,
} from "../../plugin/src/vault-cors.js";

const originalFlag = process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV];

afterEach(() => {
  if (originalFlag === undefined) {
    delete process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV];
  } else {
    process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV] = originalFlag;
  }
});

describe("vault CORS origins", () => {
  it("allows same-host browser requests and requests without a browser origin", () => {
    expect(
      vaultRequestOrigin({ host: "gateway.example", origin: "https://gateway.example" }),
    ).toBe("https://gateway.example");
    expect(vaultRequestOrigin({ host: "gateway.example" })).toBe("server");
  });

  it("denies a loopback UI connected to a remote gateway by default", () => {
    delete process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV];

    expect(
      vaultRequestOrigin({ host: "gateway.example", origin: "https://localhost:3248" }),
    ).toBeUndefined();
  });

  it("allows an exact loopback origin when the development flag is enabled", () => {
    process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV] = "1";

    expect(
      vaultCorsHeaders({ host: "gateway.example", origin: "https://localhost:3248" }),
    ).toMatchObject({
      "Access-Control-Allow-Origin": "https://localhost:3248",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      Vary: "Origin",
    });
  });

  it("does not admit non-loopback cross-origin requests when the flag is enabled", () => {
    process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV] = "true";

    expect(
      vaultRequestOrigin({ host: "gateway.example", origin: "https://untrusted.example" }),
    ).toBeUndefined();
  });
});
