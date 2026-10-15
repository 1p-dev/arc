import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_CODE_TTL_MS, deriveCodeChallenge } from "../infra/device-code.js";
import type { PlatformRefreshOutcome, PlatformSessionTokens } from "../infra/platform-sessions.js";
import {
  PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES,
  PLAYER_ONE_AUTH_BOOTSTRAP_ROLES,
  PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES,
  PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS,
  PLAYER_ONE_OIDC_COMPLETION_TTL_MS,
  PLAYER_ONE_OIDC_FLOW_TTL_MS,
  PLAYER_ONE_OIDC_PENDING_MAX,
  PLAYER_ONE_PLATFORM_SESSION_GRACE_MS,
  createPlayerOneAuthService,
  resolvePlayerOneAuthEnvironment,
  type PlatformSessionEndedEvent,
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
      oidc: null,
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
      oidc: null,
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

/**
 * Sign in with Player One: a user keyed on the platform's subject, with no
 * password, whose session stands only while the platform keeps confirming it.
 */
describe("Player One platform sign-in sessions", () => {
  const PLATFORM_ENV = {
    PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
    PLAYER_ONE_OIDC_CLIENT_ID: "app-1",
    PLAYER_ONE_OIDC_CLIENT_SECRET: "client-secret-fixture", // secret-scan-ok: inert fixture
    PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://instance.example.test",
    PLAYER_ONE_SEED_USERNAME: "admin",
    PLAYER_ONE_SEED_PASSWORD: "admin-password", // secret-scan-ok: inert fixture
  };

  let baseDir: string;
  let clock: number;
  const booted: PlayerOneAuthService[] = [];

  function tokens(overrides: Partial<PlatformSessionTokens> = {}): PlatformSessionTokens {
    return {
      refreshToken: "rt-1", // secret-scan-ok: inert fixture
      idToken: "id-token-1", // secret-scan-ok: inert fixture
      accessTokenExpiresAtMs: clock + 300_000,
      ...overrides,
    };
  }

  async function boot(
    options: { env?: NodeJS.ProcessEnv; platformSignIn?: boolean } = {},
  ): Promise<PlayerOneAuthService> {
    const service = await createPlayerOneAuthService({
      env: options.env ?? {},
      platformSignIn: options.platformSignIn ?? true,
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
      bootstrapIssuer: async () => null,
    });
    booted.push(service);
    return service;
  }

  function readFile(name: string): Record<string, Record<string, unknown>> {
    const file = path.join(baseDir, "devices", name);
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>) : {};
  }

  function digestOf(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("base64url");
  }

  beforeEach(async () => {
    await Promise.all(booted.splice(0).map((service) => service.whenSessionsPersisted()));
    if (baseDir) {
      rmSync(baseDir, { recursive: true, force: true });
    }
    baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-platform-"));
    clock = Date.UTC(2026, 9, 15, 9);
    logWarnSpy.mockClear();
  });

  it("reads the platform registration from the environment and creates no seed user then", async () => {
    const environment = resolvePlayerOneAuthEnvironment(PLATFORM_ENV);
    expect(environment.oidc).toMatchObject({
      issuer: "https://auth.example.test/",
      clientId: "app-1",
      redirectUris: ["https://instance.example.test/api/auth/oidc/callback"],
    });
    const service = await createPlayerOneAuthService({ env: PLATFORM_ENV, deviceBootstrapBaseDir: baseDir });
    booted.push(service);
    expect(service.platformSignIn).toBe(true);
    expect(service.listUsers()).toEqual([]);
    expect(await service.login("admin", "admin-password")).toBeNull();

    const passwordOnly = await createPlayerOneAuthService({
      env: { ...PLATFORM_ENV, PLAYER_ONE_OIDC_CLIENT_SECRET: "" },
      deviceBootstrapBaseDir: baseDir,
    });
    booted.push(passwordOnly);
    expect(passwordOnly.platformSignIn).toBe(false);
    expect(passwordOnly.listUsers().map((user) => user.id)).toEqual(["seed-user"]);

    // A redirect URI list with one unusable entry is the same half-set
    // registration as a missing secret: not configured, so the password form
    // is on again and the seed user signs in. A typo in
    // PLAYER_ONE_OIDC_REDIRECT_URI reopens password login; that is the chosen
    // behavior, the one every half-set registration has, and the alternative
    // (sign-in refused outright) would leave the operator no way in at all.
    const tornEnv = {
      ...PLATFORM_ENV,
      PLAYER_ONE_OIDC_REDIRECT_URI:
        "https://instance.example.test/api/auth/oidc/callback, https://localhost:3248/api/auth/oidc/callback#",
    };
    expect(resolvePlayerOneAuthEnvironment(tornEnv).oidc).toBeNull();
    const torn = await createPlayerOneAuthService({ env: tornEnv, deviceBootstrapBaseDir: baseDir });
    booted.push(torn);
    expect(torn.platformSignIn).toBe(false);
    expect(torn.listUsers().map((user) => user.id)).toEqual(["seed-user"]);
    expect(await torn.login("admin", "admin-password")).not.toBeNull();
  });

  it("keys a platform user on the subject and brings the entry up to date on every sign-in", async () => {
    const service = await boot();
    const first = service.upsertPlatformUser({ sub: "guid-1", email: "ann@example.com", name: "Ann" });
    expect(first).toEqual({
      id: "guid-1",
      username: "ann@example.com",
      role: "admin",
      createdAt: new Date(clock).toISOString(),
      isSeedUser: false,
    });
    expect(service.canVerifyPassword("guid-1")).toBe(false);
    expect(await service.validateCredentials("ann@example.com", "anything")).toBeNull();
    expect(service.getUserByUsername("ANN@example.com")?.id).toBe("guid-1");

    clock += 1_000;
    const renamed = service.upsertPlatformUser({ sub: "guid-1", email: "ann.new@example.com", appRole: "member" });
    expect(renamed).toMatchObject({
      id: "guid-1",
      username: "ann.new@example.com",
      role: "user",
      createdAt: first!.createdAt,
    });
    expect(service.getUserByUsername("ann@example.com")).toBeNull();
    expect(service.getUserByUsername("ann.new@example.com")?.id).toBe("guid-1");
    expect(service.upsertPlatformUser({ sub: "guid-1", appRole: "admin" })).toMatchObject({
      role: "admin",
      username: "guid-1",
    });
    expect(service.upsertPlatformUser({ sub: "guid-2", name: "Only A Name" })?.username).toBe("Only A Name");
    expect(service.listUsers()).toHaveLength(2);
  });

  it("falls back to the subject when the email is already another account's name, and never takes over a password user", async () => {
    const service = await boot({ platformSignIn: false });
    const member = await service.createUser("shared@example.com", "member-password", "user");
    const platform = service.upsertPlatformUser({ sub: "guid-3", email: "SHARED@example.com" });
    expect(platform).toMatchObject({ id: "guid-3", username: "guid-3" });
    expect(service.getUserByUsername("shared@example.com")?.id).toBe(member!.id);
    expect(service.upsertPlatformUser({ sub: member!.id, email: "taken@example.com" })).toBeNull();
    expect(service.getUser(member!.id)?.username).toBe("shared@example.com");
    expect(service.upsertPlatformUser({ sub: "   " })).toBeNull();
  });

  it("keeps a platform session only while the platform confirmed it within the hour", async () => {
    const service = await boot();
    const events: PlatformSessionEndedEvent[] = [];
    service.onPlatformSessionEnded((event) => {
      events.push(event);
    });
    const user = service.upsertPlatformUser({ sub: "guid-1", email: "ann@example.com" })!;
    const token = service.generateToken(user, "browser-1", { platform: tokens() });
    expect(service.getPlatformSession(token)).toEqual(tokens());
    expect(service.getUserByDeviceId("browser-1")?.id).toBe("guid-1");

    clock += PLAYER_ONE_PLATFORM_SESSION_GRACE_MS;
    expect(service.validateToken(token)?.id).toBe("guid-1");
    expect(events).toEqual([]);

    clock += 1;
    expect(service.validateToken(token)).toBeNull();
    expect(service.getUserByDeviceId("browser-1")).toBeNull();
    expect(service.getPlatformSession(token)).toBeNull();
    expect(events).toEqual([{ deviceId: "browser-1", userId: "guid-1", reason: "unconfirmed" }]);
    await service.whenSessionsPersisted();
    expect(readFile("auth-sessions.json")).toEqual({});
    expect(readFile("platform-sessions.json")).toEqual({});
  });

  it("tells the listeners about the 24-hour cap and a deleted user, never about sign-out, revocation or rotation", async () => {
    const service = await boot();
    const events: PlatformSessionEndedEvent[] = [];
    const unsubscribe = service.onPlatformSessionEnded((event) => {
      events.push(event);
    });
    service.onPlatformSessionEnded(() => {
      throw new Error("a listener that throws");
    });
    service.onPlatformSessionEnded(async () => {
      throw new Error("a listener that rejects");
    });
    const user = service.upsertPlatformUser({ sub: "guid-1", email: "ann@example.com" })!;

    const signedOut = service.generateToken(user, "browser-1", { platform: tokens() });
    expect(service.revokeToken(signedOut)).toBe(true);
    const revoked = service.generateToken(user, "browser-2", { platform: tokens() });
    expect(service.revokeDevice("browser-2")).toBe(true);
    const rotated = service.generateToken(user, "browser-3", { platform: tokens({ refreshToken: "rt-3" }) });
    const refreshed = service.refreshToken(rotated);
    expect(refreshed).not.toBeNull();
    expect(service.validateToken(rotated)).toBeNull();
    // The platform half rides the rotation.
    expect(service.getPlatformSession(refreshed!.token)?.refreshToken).toBe("rt-3");
    expect(service.validateToken(revoked)).toBeNull();
    expect(events).toEqual([]);

    // Past the cap, the cap is the reason, whatever the hour says.
    clock += PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS + 1;
    expect(service.validateToken(refreshed!.token)).toBeNull();
    expect(events).toEqual([{ deviceId: "browser-3", userId: "guid-1", reason: "expired" }]);
    expect(logWarnSpy.mock.calls.filter(([message]) => String(message).includes("listener failed"))).toHaveLength(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(logWarnSpy.mock.calls.filter(([message]) => String(message).includes("listener failed"))).toHaveLength(2);

    const deleted = service.generateToken(user, "browser-4", { platform: tokens() });
    expect(service.deleteUser("guid-1")).toBe(true);
    expect(service.validateToken(deleted)).toBeNull();
    expect(events.at(-1)).toEqual({ deviceId: "browser-4", userId: "guid-1", reason: "user_deleted" });

    unsubscribe();
    const another = service.upsertPlatformUser({ sub: "guid-2" })!;
    service.generateToken(another, "browser-5", { platform: tokens() });
    clock += PLAYER_ONE_PLATFORM_SESSION_GRACE_MS + 1;
    expect(service.getUserByDeviceId("browser-5")).toBeNull();
    expect(events).toHaveLength(2);
  });

  it("confirms a session ahead of its access token's lapse, rolling the refresh token", async () => {
    const service = await boot();
    const calls: string[] = [];
    let answer: PlatformRefreshOutcome = {
      ok: true,
      tokens: { refreshToken: "rt-2", idToken: "id-token-2", accessTokenExpiresAtMs: 0 },
    };
    const loop = service.startPlatformSessionRefresh({
      refresh: async (refreshToken) => {
        calls.push(refreshToken);
        if (answer.ok) {
          return { ...answer, tokens: { ...answer.tokens, accessTokenExpiresAtMs: clock + 300_000 } };
        }
        return answer;
      },
      intervalMs: 60 * 60 * 1000,
    });
    try {
      const user = service.upsertPlatformUser({ sub: "guid-1", email: "ann@example.com" })!;
      const token = service.generateToken(user, "browser-1", { platform: tokens() });
      const signedInAt = clock;

      await loop.tick();
      expect(calls).toEqual([]);

      // Due: the access token lapses within 90 seconds.
      clock = signedInAt + 300_000 - 90_000;
      await loop.tick();
      expect(calls).toEqual(["rt-1"]);
      const confirmedAt = clock;
      expect(service.getPlatformSession(token)).toEqual({
        refreshToken: "rt-2",
        idToken: "id-token-2",
        accessTokenExpiresAtMs: confirmedAt + 300_000,
      });
      await service.whenSessionsPersisted();
      const stored = readFile("platform-sessions.json")[digestOf(token)];
      expect(stored.platform).toMatchObject({ refreshToken: "rt-2", confirmedAtMs: confirmedAt, refusedAtMs: null });

      // The hour now counts from the confirmation, not from the sign-in.
      clock = signedInAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS + 1;
      expect(service.validateToken(token)?.id).toBe("guid-1");

      // The rolled token is what the next refresh presents.
      clock = confirmedAt + 300_000 - 1;
      await loop.tick();
      expect(calls).toEqual(["rt-1", "rt-2"]);
      // The platform rolled the token; a refresh answered without a new one keeps the current.
      answer = { ok: true, tokens: { refreshToken: null, idToken: null, accessTokenExpiresAtMs: 0 } };
      clock += 300_000;
      await loop.tick();
      expect(calls).toEqual(["rt-1", "rt-2", "rt-2"]);
      expect(service.getPlatformSession(token)?.idToken).toBe("id-token-2");
    } finally {
      loop.stop();
    }
  });

  it("confirms a session before the hour runs out even when its access token lives longer", async () => {
    const service = await boot();
    const events: PlatformSessionEndedEvent[] = [];
    service.onPlatformSessionEnded((event) => {
      events.push(event);
    });
    const calls: number[] = [];
    const twoHours = 2 * 60 * 60 * 1000;
    const loop = service.startPlatformSessionRefresh({
      refresh: async () => {
        calls.push(clock);
        return { ok: true, tokens: { refreshToken: "rt-2", idToken: null, accessTokenExpiresAtMs: clock + twoHours } };
      },
      intervalMs: 60 * 60 * 1000,
    });
    try {
      const user = service.upsertPlatformUser({ sub: "guid-1" })!;
      const signedInAt = clock;
      const token = service.generateToken(user, "browser-1", {
        platform: tokens({ accessTokenExpiresAtMs: clock + twoHours }),
      });

      clock = signedInAt + 30 * 60 * 1000;
      await loop.tick();
      expect(calls).toEqual([]);

      // Due: the hour since the sign-in runs out within 90 seconds, whatever
      // the access token says. Without this the loop's own validity pass would
      // end a healthy session while the platform was up.
      clock = signedInAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS - 90_000;
      await loop.tick();
      expect(calls).toEqual([clock]);
      const confirmedAt = clock;
      clock = signedInAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS + 1;
      expect(service.validateToken(token)?.id).toBe("guid-1");

      // The next one counts from that confirmation, not from the access token.
      clock = confirmedAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS - 90_001;
      await loop.tick();
      expect(calls).toEqual([confirmedAt]);
      clock += 1;
      await loop.tick();
      expect(calls).toEqual([confirmedAt, clock]);
      expect(events).toEqual([]);
    } finally {
      loop.stop();
    }
  });

  it("stops refreshing a session the platform refused, and it ends within the hour", async () => {
    const service = await boot();
    const calls: string[] = [];
    const events: PlatformSessionEndedEvent[] = [];
    service.onPlatformSessionEnded((event) => {
      events.push(event);
    });
    const loop = service.startPlatformSessionRefresh({
      refresh: async (refreshToken) => {
        calls.push(refreshToken);
        return { ok: false, refused: true, code: "invalid_grant" };
      },
      intervalMs: 60 * 60 * 1000,
    });
    try {
      const user = service.upsertPlatformUser({ sub: "guid-1" })!;
      const token = service.generateToken(user, "browser-1", {
        platform: tokens({ accessTokenExpiresAtMs: clock + 1 }),
      });
      const signedInAt = clock;
      await loop.tick();
      await loop.tick();
      expect(calls).toEqual(["rt-1"]);
      await service.whenSessionsPersisted();
      expect(readFile("platform-sessions.json")[digestOf(token)].platform).toMatchObject({ refusedAtMs: clock });

      clock = signedInAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS;
      expect(service.validateToken(token)?.id).toBe("guid-1");
      clock += 1;
      await loop.tick();
      expect(service.validateToken(token)).toBeNull();
      expect(events).toEqual([{ deviceId: "browser-1", userId: "guid-1", reason: "unconfirmed" }]);
      expect(calls).toEqual(["rt-1"]);
    } finally {
      loop.stop();
    }
  });

  it("leaves a session alone through an outage, says so once, and retries next tick", async () => {
    const service = await boot();
    let calls = 0;
    let down = true;
    const loop = service.startPlatformSessionRefresh({
      refresh: async () => {
        calls += 1;
        if (down) {
          throw new Error("ECONNREFUSED");
        }
        return { ok: true, tokens: { refreshToken: "rt-2", idToken: null, accessTokenExpiresAtMs: clock + 300_000 } };
      },
      intervalMs: 60 * 60 * 1000,
    });
    try {
      const user = service.upsertPlatformUser({ sub: "guid-1" })!;
      const token = service.generateToken(user, "browser-1", {
        platform: tokens({ accessTokenExpiresAtMs: clock + 1 }),
      });
      await loop.tick();
      await loop.tick();
      expect(calls).toBe(2);
      expect(service.getPlatformSession(token)?.refreshToken).toBe("rt-1");
      expect(logWarnSpy.mock.calls.filter(([message]) => String(message).includes("will retry"))).toHaveLength(1);

      down = false;
      await loop.tick();
      expect(service.getPlatformSession(token)?.refreshToken).toBe("rt-2");
      // The next outage is a new one and is said again.
      down = true;
      clock += 300_000;
      await loop.tick();
      expect(logWarnSpy.mock.calls.filter(([message]) => String(message).includes("will retry"))).toHaveLength(2);
    } finally {
      loop.stop();
    }
  });

  it("refreshes at most four sessions at a time, and a session with no refresh token ends within the hour", async () => {
    const service = await boot();
    let inFlight = 0;
    let maxInFlight = 0;
    const seen: string[] = [];
    const loop = service.startPlatformSessionRefresh({
      refresh: async (refreshToken) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        seen.push(refreshToken);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { ok: true, tokens: { refreshToken: null, idToken: null, accessTokenExpiresAtMs: clock + 300_000 } };
      },
      intervalMs: 60 * 60 * 1000,
    });
    try {
      const user = service.upsertPlatformUser({ sub: "guid-1" })!;
      for (let index = 0; index < 10; index += 1) {
        service.generateToken(user, `browser-${index}`, {
          platform: tokens({ refreshToken: `rt-${index}`, accessTokenExpiresAtMs: clock }),
        });
      }
      const bare = service.generateToken(user, "browser-bare", {
        platform: tokens({ refreshToken: null, accessTokenExpiresAtMs: clock }),
      });
      await loop.tick();
      expect(seen.toSorted()).toEqual(Array.from({ length: 10 }, (_, index) => `rt-${index}`).toSorted());
      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(service.validateToken(bare)?.id).toBe("guid-1");
      clock += PLAYER_ONE_PLATFORM_SESSION_GRACE_MS + 1;
      expect(service.validateToken(bare)).toBeNull();
      expect(seen).toHaveLength(10);
    } finally {
      loop.stop();
    }
  });

  it("restores a platform session and its user across a restart, keeping the refresh token out of the digest file", async () => {
    const before = await boot();
    const user = before.upsertPlatformUser({ sub: "guid-1", email: "ann@example.com", appRole: "member" })!;
    const token = before.generateToken(user, "browser-1", { platform: tokens() });
    await before.whenSessionsPersisted();

    const digest = digestOf(token);
    expect(readFile("auth-sessions.json")).toEqual({
      [digest]: { userId: "guid-1", deviceId: "browser-1", expiresAtMs: expect.any(Number) },
    });
    const rawSessions = readFileSync(path.join(baseDir, "devices", "auth-sessions.json"), "utf8");
    expect(rawSessions).not.toContain("rt-1");
    expect(rawSessions).not.toContain("id-token-1");
    expect(readFile("platform-sessions.json")).toEqual({
      [digest]: {
        user: { id: "guid-1", username: "ann@example.com", role: "user", createdAt: user.createdAt },
        platform: {
          refreshToken: "rt-1",
          idToken: "id-token-1",
          accessTokenExpiresAtMs: clock + 300_000,
          confirmedAtMs: clock,
          refusedAtMs: null,
        },
      },
    });
    if (process.platform !== "win32") {
      expect(statSync(path.join(baseDir, "devices", "platform-sessions.json")).mode & 0o777).toBe(0o600);
    }

    const after = await boot();
    expect(after.validateToken(token)).toEqual(user);
    expect(after.getUserByDeviceId("browser-1")?.username).toBe("ann@example.com");
    expect(after.getPlatformSession(token)).toEqual(tokens());
    expect(after.canVerifyPassword("guid-1")).toBe(false);
    expect(await after.validateCredentials("ann@example.com", "anything")).toBeNull();

    // Signed out on the restored process: nothing comes back a third time.
    expect(after.revokeToken(token)).toBe(true);
    await after.whenSessionsPersisted();
    expect(readFile("platform-sessions.json")).toEqual({});
    const third = await boot();
    expect(third.validateToken(token)).toBeNull();
  });

  it("does not bring back a platform session that lapsed while the gateway was down", async () => {
    const before = await boot();
    const user = before.upsertPlatformUser({ sub: "guid-1" })!;
    const token = before.generateToken(user, "browser-1", { platform: tokens() });
    await before.whenSessionsPersisted();

    clock += PLAYER_ONE_PLATFORM_SESSION_GRACE_MS + 1;
    const after = await boot();
    expect(after.validateToken(token)).toBeNull();
    expect(after.getUserByDeviceId("browser-1")).toBeNull();
    await after.whenSessionsPersisted();
    expect(readFile("auth-sessions.json")).toEqual({});
    expect(readFile("platform-sessions.json")).toEqual({});
  });

  it("refuses a platform session whose platform half is missing, malformed or somebody else's", async () => {
    const before = await boot();
    const user = before.upsertPlatformUser({ sub: "guid-1" })!;
    const token = before.generateToken(user, "browser-1", { platform: tokens() });
    const other = before.generateToken(user, "browser-2", { platform: tokens({ refreshToken: "rt-2" }) });
    const leftover = before.generateToken(user, "browser-3", { platform: tokens({ refreshToken: "rt-3" }) });
    await before.whenSessionsPersisted();

    const file = path.join(baseDir, "devices", "platform-sessions.json");
    const stored = readFile("platform-sessions.json") as Record<
      string,
      { user: Record<string, unknown>; platform: Record<string, unknown> }
    >;
    const tampered = {
      // No platform half at all for the first session.
      // A malformed half for the second: no confirmation time.
      [digestOf(other)]: { user: stored[digestOf(other)].user, platform: { refreshToken: "rt-2", idToken: "id" } },
      // The third names another user than its session does.
      [digestOf(leftover)]: {
        ...stored[digestOf(leftover)],
        user: { ...stored[digestOf(leftover)].user, id: "guid-9" },
      },
      // And a record with no session behind it.
      "no-such-digest": stored[digestOf(token)],
    };
    writeFileSync(file, JSON.stringify(tampered));

    const after = await boot();
    expect(after.validateToken(token)).toBeNull();
    expect(after.validateToken(other)).toBeNull();
    expect(after.validateToken(leftover)).toBeNull();
    await after.whenSessionsPersisted();
    expect(readFile("auth-sessions.json")).toEqual({});
    expect(readFile("platform-sessions.json")).toEqual({});
  });

  it("rewrites a platform file holding nothing but malformed records at boot", async () => {
    const file = path.join(baseDir, "devices", "platform-sessions.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        "digest-a": { user: { id: "guid-1" }, platform: { refreshToken: "rt-leftover", idToken: "id-leftover" } }, // secret-scan-ok: inert fixture
        "digest-b": "not a record",
      }),
    );
    const service = await boot();
    await service.whenSessionsPersisted();
    // Nothing was honored, and the token-shaped text does not stay on disk
    // until the next platform sign-in happens to rewrite the file.
    expect(readFile("platform-sessions.json")).toEqual({});
    expect(readFileSync(file, "utf8")).not.toContain("rt-leftover");
  });

  it("past the cap, the client holding the most pending flows loses its oldest, never another person's", async () => {
    const service = await boot();
    const flow = (client: string | null) => ({
      nonce: "n",
      verifier: "v",
      challenge: "c",
      redirectUri: "https://instance.example.test/api/auth/oidc/callback",
      createdAtMs: clock,
      client,
    });
    service.storeOidcFlow("ann", flow("198.51.100.7"));
    service.storeOidcFlow("anonymous", flow(null));
    for (let index = 0; index < PLAYER_ONE_OIDC_PENDING_MAX; index += 1) {
      service.storeOidcFlow(`flood-${index}`, flow("203.0.113.9"));
    }
    // Two over the cap: the flood paid both times.
    expect(service.takeOidcFlow("flood-0")).toBeNull();
    expect(service.takeOidcFlow("flood-1")).toBeNull();
    // A newcomer at the cap is not the biggest holder either.
    service.storeOidcFlow("bob", flow("192.0.2.1"));
    expect(service.takeOidcFlow("flood-2")).toBeNull();
    expect(service.takeOidcFlow("ann")).not.toBeNull();
    expect(service.takeOidcFlow("anonymous")).not.toBeNull();
    expect(service.takeOidcFlow("bob")).not.toBeNull();
    expect(service.takeOidcFlow(`flood-${PLAYER_ONE_OIDC_PENDING_MAX - 1}`)).not.toBeNull();
  });

  it("holds pending sign-ins and completions once each, for a bounded time and number", async () => {
    const service = await boot();
    const flow = {
      nonce: "n",
      verifier: "v",
      challenge: "c",
      redirectUri: "https://instance.example.test/api/auth/oidc/callback",
      createdAtMs: clock,
      client: null,
    };
    service.storeOidcFlow("state-1", flow);
    expect(service.takeOidcFlow("state-1")).toEqual(flow);
    expect(service.takeOidcFlow("state-1")).toBeNull();
    expect(service.takeOidcFlow("never-stored")).toBeNull();

    service.storeOidcFlow("state-2", flow);
    clock += PLAYER_ONE_OIDC_FLOW_TTL_MS + 1;
    expect(service.takeOidcFlow("state-2")).toBeNull();

    for (let index = 0; index <= PLAYER_ONE_OIDC_PENDING_MAX; index += 1) {
      service.storeOidcFlow(`bulk-${index}`, { ...flow, createdAtMs: clock });
    }
    expect(service.takeOidcFlow("bulk-0")).toBeNull();
    expect(service.takeOidcFlow(`bulk-${PLAYER_ONE_OIDC_PENDING_MAX}`)).not.toBeNull();

    const completion = { userId: "guid-1", challenge: "c", platform: tokens(), createdAtMs: clock };
    service.storeOidcCompletion("code-1", completion);
    expect(service.takeOidcCompletion("code-1")).toEqual(completion);
    expect(service.takeOidcCompletion("code-1")).toBeNull();
    service.storeOidcCompletion("code-2", completion);
    clock += PLAYER_ONE_OIDC_COMPLETION_TTL_MS + 1;
    expect(service.takeOidcCompletion("code-2")).toBeNull();
  });
});
