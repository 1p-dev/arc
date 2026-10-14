import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_CODE_TTL_MS, deriveCodeChallenge } from "../infra/device-code.js";
import {
  PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES,
  PLAYER_ONE_AUTH_BOOTSTRAP_ROLES,
  PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES,
  PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS,
  createPlayerOneAuthService,
  resolvePlayerOneAuthEnvironment,
  type PlayerOneAuthService,
} from "./player-one-auth-service.js";

const logWarnSpy = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: logWarnSpy,
}));

const VERIFIER = "sidekick-verifier-that-is-long-enough-for-pkce-1";

describe("Player One auth service", () => {
  it("prefers canonical environment names and accepts legacy aliases", () => {
    expect(
      resolvePlayerOneAuthEnvironment({
        PLAYER_ONE_SEED_USERNAME: "canonical-user",
        PLAYER_ONE_SEED_PASSWORD: "canonical-password",
        PLAYER_ONE_GATEWAY_URL: "wss://canonical.example.test",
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
      resolvePlayerOneAuthEnvironment({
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
      resolvePlayerOneAuthEnvironment({
        Sidecar__GatewayUrl: "wss://configured.example.test/socket",
        PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://public.example.test",
      }).gatewayUrl,
    ).toBe("wss://configured.example.test/socket");

    expect(
      resolvePlayerOneAuthEnvironment({
        Sidecar__GatewayUrl: "",
        PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test",
        PLAYER_ONE_GATEWAY_LISTEN_URL: "https://ignored-gateway.example.test",
        PLAYER_ONE_PUBLIC_URL: "https://ignored-ui.example.test",
      }).gatewayUrl,
    ).toBe("wss://tenant.example.test/ws");

    expect(
      resolvePlayerOneAuthEnvironment({
        PLAYER_ONE_GATEWAY_LISTEN_URL: "http://tenant.example.test/custom-gateway",
      }).gatewayUrl,
    ).toBe("ws://tenant.example.test/custom-gateway");

    expect(
      resolvePlayerOneAuthEnvironment({
        Sidecar__GatewayUrl: "",
        PLAYER_ONE_PUBLIC_URL: "https://ui.example.test",
      }).gatewayUrl,
    ).toBe("wss://ui.example.test/ws");
  });

  it("preserves an explicitly empty legacy URL for the UI same-origin fallback", async () => {
    const environment = resolvePlayerOneAuthEnvironment({ Sidecar__GatewayUrl: "" });
    expect(environment.gatewayUrl).toBe("");

    const service = await createPlayerOneAuthService({ env: { Sidecar__GatewayUrl: "" } });
    expect(service.gatewayUrl).toBe("");
  });

  it("rotates opaque device sessions and preserves the 24 hour lifetime", async () => {
    let now = Date.UTC(2026, 6, 16, 12);
    const bootstrapIssuer = vi.fn(async () => ({ token: "bootstrap-token", expiresAtMs: now + 1 }));
    // Its own store directory: a test that signs anybody in owns the session
    // file that sign-in writes, rather than sharing one with its neighbours.
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-rotation-"));
    const service = await createPlayerOneAuthService({
      seedUsername: "Admin",
      seedPassword: "correct horse battery staple",
      now: () => now,
      bootstrapIssuer,
      deviceBootstrapBaseDir: baseDir,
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

    now += PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS;
    expect(service.validateToken(refreshed!.token)?.username).toBe("Admin");
    now += 1;
    expect(service.validateToken(refreshed!.token)).toBeNull();

    expect(await service.issueBootstrapToken()).toBe("bootstrap-token");
    expect(bootstrapIssuer).toHaveBeenCalledWith({
      baseDir,
      roles: PLAYER_ONE_AUTH_BOOTSTRAP_ROLES,
      scopes: PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES,
    });
    await service.whenSessionsPersisted();
    rmSync(baseDir, { recursive: true, force: true });
  });

  it("revokes by token or device and keeps in-memory user CRUD compatible", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-crud-"));
    const service = await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password",
      bootstrapIssuer: async () => null,
      deviceBootstrapBaseDir: baseDir,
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
    await service.whenSessionsPersisted();
    rmSync(baseDir, { recursive: true, force: true });
  });

  it("mints the node bootstrap profile on request and the operator profile by default", async () => {
    const bootstrapIssuer = vi.fn(async () => ({ token: "bootstrap-token", expiresAtMs: 1 }));
    const service = await createPlayerOneAuthService({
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
      roles: PLAYER_ONE_AUTH_BOOTSTRAP_ROLES,
      scopes: PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES,
    });

    expect(await service.issueBootstrapToken()).toBe("bootstrap-token");
    expect(bootstrapIssuer).toHaveBeenLastCalledWith({
      baseDir: undefined,
      roles: PLAYER_ONE_AUTH_BOOTSTRAP_ROLES,
      scopes: PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES,
    });
  });

  it("keeps the node profile free of operator scopes", () => {
    expect(PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES.node.roles).toEqual(["node"]);
    expect(PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES.node.scopes).toEqual([]);
    expect(PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES.operator.roles).toEqual(["operator"]);
    expect(PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES.operator.scopes).toContain("operator.admin");
  });

  it("degrades bootstrap issuance errors to null", async () => {
    const service = await createPlayerOneAuthService({
      bootstrapIssuer: async () => {
        throw new Error("bootstrap store unavailable");
      },
    });
    await expect(service.issueBootstrapToken()).resolves.toBeNull();
  });

  it("issues a device sign-in code bound to the approving user and spends it once", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-device-code-"));
    let clock = 1_700_000_000_000;
    try {
      const service = await createPlayerOneAuthService({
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
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-device-code-ttl-"));
    let clock = 1_700_000_000_000;
    try {
      const service = await createPlayerOneAuthService({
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

/**
 * The gateway used to keep every session token in a process map, so a restart
 * -- and therefore every deploy -- signed every browser out without telling it.
 * The page went on looking signed in, because its live gateway connection runs
 * on a per-device token of its own, and the person found out when something
 * asked the auth API and was answered 401.
 */
describe("Player One auth sessions across a restart", () => {
  const SEED = { seedUsername: "admin", seedPassword: "admin-password" } as const;

  function sessionsPath(baseDir: string): string {
    return path.join(baseDir, "devices", "auth-sessions.json");
  }

  function readSessions(baseDir: string): Record<string, { userId: string; deviceId: string | null }> {
    return JSON.parse(readFileSync(sessionsPath(baseDir), "utf8")) as Record<
      string,
      { userId: string; deviceId: string | null }
    >;
  }

  /** Computed here rather than imported, so the test pins the stored shape itself. */
  function digestOf(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("base64url");
  }

  type Store = {
    baseDir: string;
    /** Start a gateway over this store. Called twice, the second is the restart. */
    boot: (now?: () => number) => Promise<PlayerOneAuthService>;
  };

  async function withStore(run: (store: Store) => Promise<void>): Promise<void> {
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-restart-"));
    const booted: PlayerOneAuthService[] = [];
    try {
      await run({
        baseDir,
        boot: async (now) => {
          const service = await createPlayerOneAuthService({
            ...SEED,
            deviceBootstrapBaseDir: baseDir,
            ...(now ? { now } : {}),
          });
          booted.push(service);
          return service;
        },
      });
    } finally {
      // Every boot writes back what it honours, so let those writes land before
      // the directory goes. One that fails afterwards would complain into
      // whichever test happened to be running by then.
      await Promise.all(booted.map((service) => service.whenSessionsPersisted()));
      rmSync(baseDir, { recursive: true, force: true });
    }
  }

  beforeEach(() => {
    logWarnSpy.mockClear();
  });

  it("keeps the operator signed in through a restart, so /connect-device stops refusing them", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const session = await before.login("admin", "admin-password", "browser-1");
      expect(session).not.toBeNull();
      await before.whenSessionsPersisted();
      expect(Object.keys(readSessions(baseDir))).toHaveLength(1);

      const after = await boot();
      expect(after.validateToken(session!.token)?.id).toBe("seed-user");
      expect(after.getDeviceIdForToken(session!.token)).toBe("browser-1");
      expect(after.getUserByDeviceId("browser-1")?.username).toBe("admin");
    });
  });

  it("writes a verifier and never a token, so reading the file buys no session", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const service = await boot();
      const session = await service.login("admin", "admin-password", "browser-1");
      await service.whenSessionsPersisted();

      const stored = readSessions(baseDir);
      const digests = Object.keys(stored);
      expect(digests).toEqual([digestOf(session!.token)]);
      expect(digests[0]).not.toBe(session!.token);
      expect(stored[digests[0]]).toEqual({
        userId: "seed-user",
        deviceId: "browser-1",
        expiresAtMs: expect.any(Number),
      });

      const raw = readFileSync(sessionsPath(baseDir), "utf8");
      expect(raw).not.toContain(session!.token);
      expect(raw).not.toContain("admin-password");
    });
  });

  it("does not bring back a session that expired while the gateway was down", async () => {
    await withStore(async ({ baseDir, boot }) => {
      let clock = Date.UTC(2026, 8, 20, 9);
      const before = await boot(() => clock);
      const session = await before.login("admin", "admin-password", "browser-1");
      await before.whenSessionsPersisted();

      clock += PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS + 1;
      const after = await boot(() => clock);
      expect(after.validateToken(session!.token)).toBeNull();
      expect(after.getUserByDeviceId("browser-1")).toBeNull();
      await after.whenSessionsPersisted();
      expect(readSessions(baseDir)).toEqual({});
    });
  });

  it("carries a refreshed session across a restart and leaves its predecessor dead", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const first = await before.login("admin", "admin-password", "browser-1");
      const refreshed = before.refreshToken(first!.token);
      expect(refreshed).not.toBeNull();
      await before.whenSessionsPersisted();

      const after = await boot();
      expect(after.validateToken(refreshed!.token)?.id).toBe("seed-user");
      expect(after.validateToken(first!.token)).toBeNull();
      expect(Object.keys(readSessions(baseDir))).toEqual([digestOf(refreshed!.token)]);
    });
  });

  it("does not resurrect a session the person signed out of", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const session = await before.login("admin", "admin-password", "browser-1");
      await before.whenSessionsPersisted();
      expect(before.revokeToken(session!.token)).toBe(true);
      await before.whenSessionsPersisted();
      expect(readSessions(baseDir)).toEqual({});

      const after = await boot();
      expect(after.validateToken(session!.token)).toBeNull();
    });
  });

  it("does not resurrect a session an admin revoked by device", async () => {
    await withStore(async ({ boot }) => {
      const before = await boot();
      const session = await before.login("admin", "admin-password", "browser-1");
      await before.whenSessionsPersisted();
      expect(before.revokeDevice("browser-1")).toBe(true);
      await before.whenSessionsPersisted();

      const after = await boot();
      expect(after.validateToken(session!.token)).toBeNull();
      expect(after.getUserByDeviceId("browser-1")).toBeNull();
    });
  });

  it("keeps both of two logins that land at the same moment", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const [first, second] = await Promise.all([
        before.login("admin", "admin-password", "browser-1"),
        before.login("admin", "admin-password", "browser-2"),
      ]);
      await before.whenSessionsPersisted();
      expect(Object.keys(readSessions(baseDir)).toSorted()).toEqual(
        [digestOf(first!.token), digestOf(second!.token)].toSorted(),
      );

      const after = await boot();
      expect(after.validateToken(first!.token)?.id).toBe("seed-user");
      expect(after.validateToken(second!.token)?.id).toBe("seed-user");
    });
  });

  it("lets a login through when the store cannot be written, and complains once", async () => {
    await withStore(async ({ baseDir }) => {
      // A file where the store wants a directory: every write under it fails,
      // whoever the process is running as.
      const blocked = path.join(baseDir, "not-a-directory");
      writeFileSync(blocked, "");
      const service = await createPlayerOneAuthService({
        ...SEED,
        deviceBootstrapBaseDir: path.join(blocked, "state"),
      });

      const session = await service.login("admin", "admin-password", "browser-1");
      expect(session).not.toBeNull();
      expect(service.validateToken(session!.token)?.id).toBe("seed-user");
      await expect(service.whenSessionsPersisted()).resolves.toBeUndefined();

      await service.login("admin", "admin-password", "browser-2");
      await service.whenSessionsPersisted();
      expect(service.getUserByDeviceId("browser-2")?.id).toBe("seed-user");

      const complaints = logWarnSpy.mock.calls.filter(([message]) =>
        String(message).includes("session store write failed"),
      );
      expect(complaints).toHaveLength(1);
    });
  });

  it("refuses a restored session whose user only the last process knew", async () => {
    await withStore(async ({ baseDir, boot }) => {
      // Only the seed user is rebuilt at boot: the roster itself is in memory,
      // so a user created through /api/users does not come back and neither
      // may their session. The store fails closed rather than trusting the id.
      const before = await boot();
      expect(await before.createUser("alice", "alice-password", "user")).not.toBeNull();
      const session = await before.login("alice", "alice-password", "alice-device");
      await before.whenSessionsPersisted();
      expect(Object.keys(readSessions(baseDir))).toHaveLength(1);

      const after = await boot();
      expect(after.validateToken(session!.token)).toBeNull();
      await after.whenSessionsPersisted();
      expect(readSessions(baseDir)).toEqual({});
    });
  });

  it("ends a deleted user's session now, not at the next restart", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const service = await boot();
      const alice = await service.createUser("alice", "alice-password", "user");
      const session = await service.login("alice", "alice-password", "alice-device");
      expect(service.validateToken(session!.token)?.id).toBe(alice!.id);

      expect(service.deleteUser(alice!.id)).toBe(true);
      expect(service.validateToken(session!.token)).toBeNull();
      expect(service.getUserByDeviceId("alice-device")).toBeNull();
      await service.whenSessionsPersisted();
      expect(readSessions(baseDir)).toEqual({});
    });
  });
});
