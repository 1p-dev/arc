import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEVICE_CODE_TTL_MS, deriveCodeChallenge } from "../infra/device-code.js";
import {
  EASY_AUTH_BOOTSTRAP_PROFILES,
  EASY_AUTH_BOOTSTRAP_ROLES,
  EASY_AUTH_BOOTSTRAP_SCOPES,
  EASY_AUTH_TOKEN_LIFETIME_MS,
  createEasyAuthService,
  resolveEasyAuthEnvironment,
} from "./easy-auth-service.js";

const VERIFIER = "rider-verifier-that-is-long-enough-for-pkce-1";

describe("easy auth service", () => {
  it("prefers canonical environment names and accepts legacy aliases", () => {
    expect(
      resolveEasyAuthEnvironment({
        EASY_SEED_USERNAME: "canonical-user",
        EASY_SEED_PASSWORD: "canonical-password",
        EASY_GATEWAY_URL: "wss://canonical.example.test",
        Sidecar__SeedUsername: "legacy-user",
        Sidecar__SeedPassword: "legacy-password",
        Sidecar__GatewayUrl: "wss://legacy.example.test",
      }),
    ).toEqual({
      seedUsername: "canonical-user",
      seedPassword: "canonical-password",
      gatewayUrl: "wss://canonical.example.test",
    });

    expect(
      resolveEasyAuthEnvironment({
        SIDECAR__SEEDUSERNAME: "legacy-user",
        SIDECAR__SEEDPASSWORD: "legacy-password",
        SIDECAR_GATEWAY_URL: "wss://legacy.example.test",
      }),
    ).toEqual({
      seedUsername: "legacy-user",
      seedPassword: "legacy-password",
      gatewayUrl: "wss://legacy.example.test",
    });
  });

  it("derives the public browser WebSocket URL from existing gateway environment", () => {
    expect(
      resolveEasyAuthEnvironment({
        Sidecar__GatewayUrl: "wss://configured.example.test/socket",
        EASY_GATEWAY_PUBLIC_URL: "https://public.example.test",
      }).gatewayUrl,
    ).toBe("wss://configured.example.test/socket");

    expect(
      resolveEasyAuthEnvironment({
        Sidecar__GatewayUrl: "",
        EASY_GATEWAY_PUBLIC_URL: "https://tenant.example.test",
        OPENCLAW_GATEWAY_URL: "https://ignored-gateway.example.test",
        EASY_PUBLIC_URL: "https://ignored-ui.example.test",
      }).gatewayUrl,
    ).toBe("wss://tenant.example.test/ws");

    expect(
      resolveEasyAuthEnvironment({
        OPENCLAW_GATEWAY_URL: "http://tenant.example.test/custom-gateway",
      }).gatewayUrl,
    ).toBe("ws://tenant.example.test/custom-gateway");

    expect(
      resolveEasyAuthEnvironment({
        Sidecar__GatewayUrl: "",
        EASY_PUBLIC_URL: "https://ui.example.test",
      }).gatewayUrl,
    ).toBe("wss://ui.example.test/ws");
  });

  it("preserves an explicitly empty legacy URL for the UI same-origin fallback", async () => {
    const environment = resolveEasyAuthEnvironment({ Sidecar__GatewayUrl: "" });
    expect(environment.gatewayUrl).toBe("");

    const service = await createEasyAuthService({ env: { Sidecar__GatewayUrl: "" } });
    expect(service.gatewayUrl).toBe("");
  });

  it("rotates opaque device sessions and preserves the 24 hour lifetime", async () => {
    let now = Date.UTC(2026, 6, 16, 12);
    const bootstrapIssuer = vi.fn(async () => ({ token: "bootstrap-token", expiresAtMs: now + 1 }));
    const service = await createEasyAuthService({
      seedUsername: "Admin",
      seedPassword: "correct horse battery staple",
      now: () => now,
      bootstrapIssuer,
    });

    expect(await service.validateCredentials("admin", "wrong password")).toBeNull();
    const first = await service.login("admin", "correct horse battery staple", " browser-1 ");
    expect(first).not.toBeNull();
    expect(Buffer.from(first!.token, "base64")).toHaveLength(32);

    const second = await service.login("ADMIN", "correct horse battery staple", "browser-1");
    expect(second).not.toBeNull();
    expect(second!.token).not.toBe(first!.token);
    expect(service.validateToken(first!.token)).toBeNull();

    const refreshed = service.refreshToken(second!.token);
    expect(refreshed).not.toBeNull();
    expect(refreshed!.token).not.toBe(second!.token);
    expect(service.getDeviceIdForToken(refreshed!.token)).toBe("browser-1");
    expect(service.validateToken(second!.token)).toBeNull();

    now += EASY_AUTH_TOKEN_LIFETIME_MS;
    expect(service.validateToken(refreshed!.token)?.username).toBe("Admin");
    now += 1;
    expect(service.validateToken(refreshed!.token)).toBeNull();

    expect(await service.issueBootstrapToken()).toBe("bootstrap-token");
    expect(bootstrapIssuer).toHaveBeenCalledWith({
      baseDir: undefined,
      roles: EASY_AUTH_BOOTSTRAP_ROLES,
      scopes: EASY_AUTH_BOOTSTRAP_SCOPES,
    });
  });

  it("revokes by token or device and keeps in-memory user CRUD compatible", async () => {
    const service = await createEasyAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      bootstrapIssuer: async () => null,
    });
    const admin = await service.validateCredentials("admin", "admin-password");
    expect(admin).not.toBeNull();

    const created = await service.createUser("Alice", "first-password", "user");
    expect(created).not.toBeNull();
    expect(await service.createUser("alice", "another-password", "user")).toBeNull();

    const session = await service.login("ALICE", "first-password", "alice-device");
    expect(session).not.toBeNull();
    expect(service.revokeDevice("alice-device")).toBe(true);
    expect(service.validateToken(session!.token)).toBeNull();

    const updated = await service.updateUser(created!.id, {
      password: "second-password",
      role: "admin",
    });
    expect(updated?.role).toBe("admin");
    expect(await service.validateCredentials("alice", "first-password")).toBeNull();
    expect((await service.validateCredentials("alice", "second-password"))?.role).toBe("admin");

    const token = service.generateToken(updated!, null);
    expect(service.revokeToken(token)).toBe(true);
    expect(service.validateToken(token)).toBeNull();
    expect(service.deleteUser("seed-user")).toBe(false);
    expect(service.deleteUser(created!.id)).toBe(true);
    expect(service.getUser(created!.id)).toBeNull();
  });

  it("mints the node bootstrap profile on request and the operator profile by default", async () => {
    const bootstrapIssuer = vi.fn(async () => ({ token: "bootstrap-token", expiresAtMs: 1 }));
    const service = await createEasyAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      bootstrapIssuer,
    });

    expect(await service.issueBootstrapToken("node")).toBe("bootstrap-token");
    expect(bootstrapIssuer).toHaveBeenLastCalledWith({
      baseDir: undefined,
      roles: ["node"],
      scopes: [],
    });

    expect(await service.issueBootstrapToken("operator")).toBe("bootstrap-token");
    expect(bootstrapIssuer).toHaveBeenLastCalledWith({
      baseDir: undefined,
      roles: EASY_AUTH_BOOTSTRAP_ROLES,
      scopes: EASY_AUTH_BOOTSTRAP_SCOPES,
    });

    expect(await service.issueBootstrapToken()).toBe("bootstrap-token");
    expect(bootstrapIssuer).toHaveBeenLastCalledWith({
      baseDir: undefined,
      roles: EASY_AUTH_BOOTSTRAP_ROLES,
      scopes: EASY_AUTH_BOOTSTRAP_SCOPES,
    });
  });

  it("keeps the node profile free of operator scopes", () => {
    expect(EASY_AUTH_BOOTSTRAP_PROFILES.node.roles).toEqual(["node"]);
    expect(EASY_AUTH_BOOTSTRAP_PROFILES.node.scopes).toEqual([]);
    expect(EASY_AUTH_BOOTSTRAP_PROFILES.operator.roles).toEqual(["operator"]);
    expect(EASY_AUTH_BOOTSTRAP_PROFILES.operator.scopes).toContain("operator.admin");
  });

  it("degrades bootstrap issuance errors to null", async () => {
    const service = await createEasyAuthService({
      bootstrapIssuer: async () => {
        throw new Error("bootstrap store unavailable");
      },
    });
    await expect(service.issueBootstrapToken()).resolves.toBeNull();
  });

  it("issues a device sign-in code bound to the approving user and spends it once", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "easy-auth-device-code-"));
    let clock = 1_700_000_000_000;
    try {
      const service = await createEasyAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password",
        deviceBootstrapBaseDir: baseDir,
        now: () => clock,
      });

      const code = await service.issueDeviceCode({
        userId: "seed-user",
        state: "state-nonce-value",
        challenge: deriveCodeChallenge(VERIFIER),
        redirectUri: "http://localhost:53125/callback",
        deviceName: "Frank's PC",
        platform: "windows",
      });
      expect(code).toBeTruthy();

      const redeemed = await service.redeemDeviceCode({ code: code!, codeVerifier: VERIFIER });
      expect(redeemed.ok && redeemed.record).toMatchObject({
        userId: "seed-user",
        state: "state-nonce-value",
        redirectUri: "http://localhost:53125/callback",
      });
      await expect(service.redeemDeviceCode({ code: code!, codeVerifier: VERIFIER })).resolves.toEqual({
        ok: false,
        reason: "code_invalid",
      });
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("expires a device sign-in code on the service's own clock", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "easy-auth-device-code-ttl-"));
    let clock = 1_700_000_000_000;
    try {
      const service = await createEasyAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password",
        deviceBootstrapBaseDir: baseDir,
        now: () => clock,
      });
      const code = await service.issueDeviceCode({
        userId: "seed-user",
        state: "state-nonce-value",
        challenge: deriveCodeChallenge(VERIFIER),
        redirectUri: "http://127.0.0.1:53125/callback",
        deviceName: "Frank's PC",
        platform: "macos",
      });

      clock += DEVICE_CODE_TTL_MS + 1;
      await expect(service.redeemDeviceCode({ code: code!, codeVerifier: VERIFIER })).resolves.toEqual({
        ok: false,
        reason: "code_invalid",
      });
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
