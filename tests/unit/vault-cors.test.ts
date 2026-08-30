import { afterEach, describe, expect, it } from "vitest";
import {
  VAULT_ALLOW_LOOPBACK_ORIGINS_ENV,
  vaultCorsHeaders,
  vaultRequestOrigin,
} from "../../easyclaw/src/vault/cors.js";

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
  it("returns the whole header map for an admitted browser origin", () => {
    // chunk 18 pin: the browser capture page reads these five headers, so the
    // method list and the max age are contract.
    expect(
      vaultCorsHeaders({ host: "gateway.example", origin: "https://gateway.example" }),
    ).toEqual({
      "Access-Control-Allow-Origin": "https://gateway.example",
      "Access-Control-Allow-Methods": "POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    });
  });

  it("distinguishes a server-side call from a denial: {} versus undefined", () => {
    expect(vaultCorsHeaders({ host: "gateway.example" })).toEqual({});
    expect(vaultCorsHeaders({ host: "gateway.example", origin: "" })).toEqual({});
    expect(
      vaultCorsHeaders({ host: "gateway.example", origin: "https://untrusted.example" }),
    ).toBeUndefined();
  });

  it("admits a loopback origin against a loopback host with no flag at all", () => {
    delete process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV];

    expect(vaultRequestOrigin({ host: "127.0.0.1:3248", origin: "http://localhost:3248" })).toBe(
      "http://localhost:3248",
    );
    expect(vaultRequestOrigin({ host: "[::1]:3248", origin: "http://[::1]:3248" })).toBe(
      "http://[::1]:3248",
    );
  });

  it("refuses a non-http scheme and an origin it cannot parse", () => {
    delete process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV];

    expect(
      vaultRequestOrigin({ host: "gateway.example", origin: "chrome-extension://abcdef" }),
    ).toBeUndefined();
    expect(vaultRequestOrigin({ host: "gateway.example", origin: "not a url" })).toBeUndefined();
  });

  it("lets the explicit option override the environment in both directions", () => {
    delete process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV];
    expect(
      vaultRequestOrigin(
        { host: "gateway.example", origin: "https://localhost:3248" },
        { allowLoopbackOrigins: true },
      ),
    ).toBe("https://localhost:3248");

    process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV] = "1";
    expect(
      vaultRequestOrigin(
        { host: "gateway.example", origin: "https://localhost:3248" },
        { allowLoopbackOrigins: false },
      ),
    ).toBeUndefined();
  });

  it("reads exactly 1, true, yes and on as the flag being set", () => {
    const origin = { host: "gateway.example", origin: "https://localhost:3248" } as const;
    for (const enabled of ["1", "true", "yes", "on", " ON ", "True"]) {
      process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV] = enabled;
      expect(vaultRequestOrigin(origin), enabled).toBe("https://localhost:3248");
    }
    for (const disabled of ["", "0", "off", "no", "enabled"]) {
      process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV] = disabled;
      expect(vaultRequestOrigin(origin), disabled).toBeUndefined();
    }
  });
});
