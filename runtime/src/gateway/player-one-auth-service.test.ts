import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_ROLE_MAX_LENGTH, AUTH_USERNAME_MAX_LENGTH, AUTH_USERS_FILE_MAX_BYTES } from "../infra/auth-users.js";
import { DEVICE_CODE_TTL_MS, deriveCodeChallenge } from "../infra/device-code.js";
import { approveDevicePairing, removePairedDevice, requestDevicePairing } from "../infra/device-pairing.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import type { PlatformRefreshOutcome, PlatformSessionTokens } from "../infra/platform-sessions.js";
import { initializeVaultKeyRingFile } from "../vault/key-provider.js";
import { VaultLockedError } from "../vault/store.js";
import {
  __resetMaintenanceRegistrationsForTest,
  registerMaintenanceJob,
  startMaintenanceScheduler,
} from "./maintenance-scheduler.js";
import {
  PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES,
  PLAYER_ONE_AUTH_BOOTSTRAP_ROLES,
  PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES,
  PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS,
  PLAYER_ONE_OIDC_COMPLETION_TTL_MS,
  PLAYER_ONE_OIDC_FLOW_TTL_MS,
  PLAYER_ONE_OIDC_PENDING_MAX,
  PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS,
  PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS,
  PLAYER_ONE_PLATFORM_SESSION_GRACE_MS,
  PLATFORM_SESSION_REFRESH_JOB,
  createPlayerOneAuthService,
  resolvePlayerOneAuthEnvironment,
  resolvePlayerOneOidcConfigWithVault,
  type PlatformSessionEndedEvent,
  type PlayerOneAuthService,
  type PlayerOneAuthServiceOptions,
} from "./player-one-auth-service.js";

const logWarnSpy = vi.hoisted(() => vi.fn());
const logInfoSpy = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: logWarnSpy,
  logInfo: logInfoSpy,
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
        ownOrigin: null,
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
        ownOrigin: null,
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
    /**
     * Start a gateway over this store. Called twice, the second is the
     * restart. `overrides` changes what the environment says at that boot.
     */
    boot: (
      now?: () => number,
      overrides?: Pick<PlayerOneAuthServiceOptions, "seedUsername" | "seedPassword" | "platformSignIn">,
    ) => Promise<PlayerOneAuthService>;
  };

  function rosterPath(baseDir: string): string {
    return path.join(baseDir, "devices", "auth-users.json");
  }

  type RosterRecord = {
    id: string;
    username: string;
    role: string;
    createdAt: string;
    password: { scheme: string; N: number; r: number; p: number; salt: string; hash: string };
  };

  function readRoster(baseDir: string): { version: number; users: RosterRecord[] } {
    return JSON.parse(readFileSync(rosterPath(baseDir), "utf8")) as { version: number; users: RosterRecord[] };
  }

  function writeRoster(baseDir: string, users: unknown[]): void {
    writeFileSync(rosterPath(baseDir), JSON.stringify({ version: 1, users }));
  }

  function warnings(fragment: string): unknown[][] {
    return logWarnSpy.mock.calls.filter(([message]) => String(message).includes(fragment));
  }

  function notices(fragment: string): unknown[][] {
    return logInfoSpy.mock.calls.filter(([message]) => String(message).includes(fragment));
  }

  async function withStore(run: (store: Store) => Promise<void>): Promise<void> {
    const baseDir = mkdtempSync(path.join(tmpdir(), "player-one-auth-restart-"));
    const booted: PlayerOneAuthService[] = [];
    try {
      await run({
        baseDir,
        boot: async (now, overrides) => {
          const service = await createPlayerOneAuthService({
            ...SEED,
            deviceBootstrapBaseDir: baseDir,
            ...(now ? { now } : {}),
            ...overrides,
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
    logInfoSpy.mockClear();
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

  it("drops a stored session at boot when its bound device is on the pairing denylist", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const pending = await requestDevicePairing(
        { deviceId: "denylisted-browser", publicKey: "pub-deny", role: "operator", scopes: ["operator.admin"] },
        baseDir,
      );
      await approveDevicePairing(pending.request.requestId, baseDir);

      const before = await boot();
      const session = await before.login("admin", "admin-password", "denylisted-browser");
      await before.whenSessionsPersisted();

      // Revoke only in the pairing store while the session file still holds the digest.
      await removePairedDevice("denylisted-browser", baseDir, { revoke: true });

      const after = await boot();
      expect(after.validateToken(session!.token)).toBeNull();
      expect(after.getUserByDeviceId("denylisted-browser")).toBeNull();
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

  it("refuses a restored session whose user the roster no longer holds", async () => {
    await withStore(async ({ baseDir, boot }) => {
      // The roster file gone between the two boots: the session names a user
      // this process does not hold, and the store fails closed rather than
      // trusting the id.
      const before = await boot();
      expect(await before.createUser("alice", "alice-password", "user")).not.toBeNull();
      const session = await before.login("alice", "alice-password", "alice-device");
      await before.whenSessionsPersisted();
      expect(Object.keys(readSessions(baseDir))).toHaveLength(1);
      rmSync(rosterPath(baseDir));

      const after = await boot();
      expect(after.validateToken(session!.token)).toBeNull();
      await after.whenSessionsPersisted();
      expect(readSessions(baseDir)).toEqual({});
    });
  });

  // #1: a user created or changed through /api/users was lost at every
  // restart, and their sessions refused with it.
  it("brings back a user created through the API, and their session, after a restart", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const alice = await before.createUser("alice", "alice-password", "user");
      // On disk by the time createUser resolves, not at some later write.
      expect(readRoster(baseDir).users.map((user) => user.id)).toEqual([alice!.id]);
      const session = await before.login("alice", "alice-password", "alice-device");
      await before.whenSessionsPersisted();

      const after = await boot();
      expect(after.getUser(alice!.id)).toEqual(alice);
      expect(after.validateToken(session!.token)?.id).toBe(alice!.id);
      expect(after.getUserByDeviceId("alice-device")?.username).toBe("alice");
      expect((await after.login("ALICE", "alice-password"))?.user.id).toBe(alice!.id);
      expect(
        after
          .listUsers()
          .map((user) => user.id)
          .toSorted(),
      ).toEqual([alice!.id, "seed-user"].toSorted());
      expect(await after.createUser("Alice", "another-password")).toBeNull();
    });
  });

  it("keeps a changed password across a restart and refuses the old one", async () => {
    await withStore(async ({ boot }) => {
      const before = await boot();
      const alice = await before.createUser("alice", "first-password", "user");
      await before.updateUser(alice!.id, { password: "second-password" });

      const after = await boot();
      expect(await after.validateCredentials("alice", "first-password")).toBeNull();
      expect((await after.validateCredentials("alice", "second-password"))?.id).toBe(alice!.id);
    });
  });

  it("keeps a role change across a restart", async () => {
    await withStore(async ({ boot }) => {
      const before = await boot();
      const alice = await before.createUser("alice", "alice-password", "user");
      expect((await before.updateUser(alice!.id, { role: "admin" }))?.role).toBe("admin");

      const after = await boot();
      expect(after.getUser(alice!.id)?.role).toBe("admin");
      expect((await after.validateCredentials("alice", "alice-password"))?.role).toBe("admin");
    });
  });

  it("keeps a deleted user deleted, with their session, through every later restart", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const alice = await before.createUser("alice", "alice-password", "user");
      const bob = await before.createUser("bob", "bob-password", "user");
      const session = await before.login("alice", "alice-password", "alice-device");
      expect(before.deleteUser(alice!.id)).toBe(true);
      await before.whenSessionsPersisted();
      expect(readRoster(baseDir).users.map((user) => user.id)).toEqual([bob!.id]);

      for (let restart = 0; restart < 2; restart += 1) {
        const after = await boot();
        expect(after.getUser(alice!.id)).toBeNull();
        expect(after.validateToken(session!.token)).toBeNull();
        expect(await after.login("alice", "alice-password")).toBeNull();
        expect(after.getUser(bob!.id)?.username).toBe("bob");
      }
    });
  });

  it("seeds the seed user from the environment until it is changed, and the saved record wins from then on", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const first = await boot(undefined, { seedPassword: "env-password-1" });
      // Writing the roster for somebody else saves nothing for the seed user.
      await first.createUser("alice", "alice-password");
      expect(readRoster(baseDir).users.map((user) => user.id)).not.toContain("seed-user");

      // An install that never changed the seed password follows the
      // environment, so an operator rotating it there gets the new one.
      const rotated = await boot(undefined, { seedPassword: "env-password-2" });
      expect(await rotated.validateCredentials("admin", "env-password-1")).toBeNull();
      expect((await rotated.validateCredentials("admin", "env-password-2"))?.id).toBe("seed-user");

      await rotated.updateUser("seed-user", { password: "changed-in-the-app" });
      expect(readRoster(baseDir).users.find((user) => user.id === "seed-user")).toMatchObject({
        username: "admin",
        role: "admin",
      });

      // Changed through the API: the saved record wins over the environment.
      const after = await boot(undefined, { seedPassword: "env-password-2" });
      expect(await after.validateCredentials("admin", "env-password-2")).toBeNull();
      expect(await after.validateCredentials("admin", "changed-in-the-app")).toMatchObject({
        id: "seed-user",
        isSeedUser: true,
      });
      expect(after.deleteUser("seed-user")).toBe(false);
      // And it needs no environment password at all any more.
      const bare = await boot(undefined, { seedPassword: "" });
      expect((await bare.validateCredentials("admin", "changed-in-the-app"))?.id).toBe("seed-user");
    });
  });

  // Password login is off when the platform signs people in. A password user
  // signed in from the file there would keep the session they had under
  // passwords, and refresh it for as long as they liked, though the platform
  // never admitted them.
  it("keeps the password users through a stint of platform sign-in, without signing any of them in there", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      await before.updateUser("seed-user", { password: "changed-in-the-app" });
      const ann = await before.createUser("ann@example.com", "ann-password", "admin");
      const annSession = await before.login("ann@example.com", "ann-password", "ann-device");
      const seedSession = await before.login("admin", "changed-in-the-app", "admin-device");
      await before.whenSessionsPersisted();
      const savedAnn = readRoster(baseDir).users.find((user) => user.id === ann!.id);

      const platform = await boot(undefined, { platformSignIn: true });
      expect(platform.listUsers()).toEqual([]);
      expect(platform.getUser("seed-user")).toBeNull();
      expect(platform.getUser(ann!.id)).toBeNull();
      expect(platform.validateToken(annSession!.token)).toBeNull();
      expect(platform.refreshToken(annSession!.token)).toBeNull();
      expect(platform.validateToken(seedSession!.token)).toBeNull();
      expect(platform.getUserByDeviceId("ann-device")).toBeNull();
      expect(notices("2 password users in the user roster stay in the file")).toHaveLength(1);
      // The same person signing in through the platform gets their email as
      // their username: the saved password account does not hold it here.
      expect(platform.upsertPlatformUser({ sub: randomUUID(), email: "ann@example.com" })?.username).toBe(
        "ann@example.com",
      );
      // A change there writes the roster, and the saved records ride along as they were read.
      const member = await platform.createUser("member", "member-password");
      const roster = readRoster(baseDir).users;
      expect(roster.map((user) => user.id).toSorted()).toEqual([member!.id, ann!.id, "seed-user"].toSorted());
      expect(roster.find((user) => user.id === ann!.id)).toEqual(savedAnn);

      const back = await boot();
      expect(await back.validateCredentials("admin", "admin-password")).toBeNull();
      expect((await back.validateCredentials("admin", "changed-in-the-app"))?.id).toBe("seed-user");
      expect(back.getUser(ann!.id)).toEqual(ann);
      expect((await back.validateCredentials("ann@example.com", "ann-password"))?.id).toBe(ann!.id);
      // The platform boot refused their sessions and wrote the mirror without
      // them, so they sign in afresh.
      expect(back.validateToken(annSession!.token)).toBeNull();
      expect(back.validateToken(seedSession!.token)).toBeNull();
    });
  });

  // The seed user is the operator's way back in. Saved, a demotion would
  // outlive every restart, with no administrator left to undo it.
  it("keeps the seed user an administrator: the API cannot demote it, and a saved record that says otherwise boots as admin", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      expect(await before.updateUser("seed-user", { role: "user" })).toBeNull();
      // Refused whole: the password beside the demotion is not taken either.
      expect(await before.updateUser("seed-user", { password: "changed-in-the-app", role: "user" })).toBeNull();
      expect(await before.validateCredentials("admin", "admin-password")).toMatchObject({ role: "admin" });
      // Admin is no change for the seed user, so it saves nothing on its own
      // and does not stand in the way of a password change.
      expect(await before.updateUser("seed-user", { role: "admin" })).toMatchObject({ role: "admin" });
      expect(existsSync(rosterPath(baseDir))).toBe(false);
      expect(await before.updateUser("seed-user", { password: "changed-in-the-app", role: "admin" })).toMatchObject({
        role: "admin",
      });

      writeRoster(
        baseDir,
        readRoster(baseDir).users.map((user) => (user.id === "seed-user" ? { ...user, role: "user" } : user)),
      );
      const after = await boot();
      expect(after.getUser("seed-user")?.role).toBe("admin");
      expect(await after.validateCredentials("admin", "changed-in-the-app")).toMatchObject({
        id: "seed-user",
        role: "admin",
      });
    });
  });

  it("keeps a user whose name a renamed seed user takes, and brings them back once the name is free", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const frank = await before.createUser("frank", "frank-password");
      const saved = readRoster(baseDir).users.find((user) => user.id === frank!.id);

      // The environment names the seed user frank: the seed keeps the name,
      // and the saved frank waits in the file rather than being dropped.
      const renamed = await boot(undefined, { seedUsername: "frank" });
      expect(renamed.getUser(frank!.id)).toBeNull();
      expect((await renamed.validateCredentials("frank", "admin-password"))?.id).toBe("seed-user");
      expect(await renamed.validateCredentials("frank", "frank-password")).toBeNull();
      expect(warnings("kept 1 records")).toHaveLength(1);
      // A roster change in that process writes him back as he was read.
      const bob = await renamed.createUser("bob", "bob-password");
      expect(readRoster(baseDir).users).toEqual([expect.objectContaining({ id: bob!.id }), saved]);

      const reverted = await boot();
      expect(reverted.getUser(frank!.id)).toEqual(frank);
      expect((await reverted.validateCredentials("frank", "frank-password"))?.id).toBe(frank!.id);
      expect(reverted.getUser(bob!.id)?.username).toBe("bob");
    });
  });

  // The Grafana convention at both of its edges: once saved, the seed record
  // fixes the username as well as the password, and the environment seeds
  // the seed user only while the file holds no seed record this build can use.
  it("keeps a saved seed user's name over the environment's and says so, and seeds from the environment while the saved seed record is one this build cannot use", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      await before.updateUser("seed-user", { password: "changed-in-the-app" });

      const renamed = await boot(undefined, { seedUsername: "renamed-seed-name" });
      expect(renamed.getUser("seed-user")?.username).toBe("admin");
      expect(await renamed.validateCredentials("renamed-seed-name", "changed-in-the-app")).toBeNull();
      expect((await renamed.validateCredentials("admin", "changed-in-the-app"))?.id).toBe("seed-user");
      expect(notices("saved seed user keeps the username it was saved with")).toHaveLength(1);
      expect(notices("renamed-seed-name")).toHaveLength(0);
      // The same name in another case is no rename, and the boot says nothing of it.
      logInfoSpy.mockClear();
      await boot(undefined, { seedUsername: "ADMIN" });
      expect(notices("saved seed user keeps")).toHaveLength(0);

      // A saved seed record whose hash this build does not derive, as after a
      // rollback from a build that raised the cost: the environment's seed
      // user signs in, and the saved record waits in the file.
      const stronger = readRoster(baseDir).users.map((user) =>
        user.id === "seed-user" ? { ...user, password: { ...user.password, N: 32_768 } } : user,
      );
      writeRoster(baseDir, stronger);
      const rolledBack = await boot();
      expect((await rolledBack.validateCredentials("admin", "admin-password"))?.id).toBe("seed-user");
      expect(await rolledBack.validateCredentials("admin", "changed-in-the-app")).toBeNull();
      expect(warnings("kept 1 records")).toHaveLength(1);
      const carol = await rolledBack.createUser("carol", "carol-password");
      expect(readRoster(baseDir).users).toEqual([expect.objectContaining({ id: carol!.id }), ...stronger]);
    });
  });

  it("writes scrypt records and never a password, mode 0600", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const service = await boot();
      await service.createUser("alice", "alice-plaintext-password", "user");
      await service.updateUser("seed-user", { password: "seed-plaintext-password" });

      const raw = readFileSync(rosterPath(baseDir), "utf8");
      for (const plaintext of ["alice-plaintext-password", "seed-plaintext-password", "admin-password"]) {
        expect(raw).not.toContain(plaintext);
      }
      const roster = readRoster(baseDir);
      expect(roster.version).toBe(1);
      expect(roster.users).toHaveLength(2);
      for (const user of roster.users) {
        expect(Object.keys(user).toSorted()).toEqual(["createdAt", "id", "password", "role", "username"]);
        expect(Object.keys(user.password).toSorted()).toEqual(["N", "hash", "p", "r", "salt", "scheme"]);
        expect(user.password).toMatchObject({ scheme: "scrypt", N: 16_384, r: 8, p: 1 });
        expect(Buffer.from(user.password.salt, "base64")).toHaveLength(16);
        expect(Buffer.from(user.password.hash, "base64")).toHaveLength(32);
      }
      if (process.platform !== "win32") {
        expect(statSync(rosterPath(baseDir)).mode & 0o777).toBe(0o600);
      }
    });
  });

  it("comes up with the environment's seed user when the roster cannot be read, and never writes over it", async () => {
    const valid = JSON.stringify({ version: 1, users: [] });
    const unreadable: Array<[string, (file: string) => void]> = [
      ["cut short", (file) => writeFileSync(file, '{"version":1,"users":[{"id":')],
      ["not JSON", (file) => writeFileSync(file, "not json at all")],
      ["another version", (file) => writeFileSync(file, JSON.stringify({ version: 2, users: [] }))],
      ["not a roster", (file) => writeFileSync(file, JSON.stringify([{ id: "seed-user" }]))],
      // Valid JSON, refused for its size alone.
      ["past the size bound", (file) => writeFileSync(file, valid + " ".repeat(AUTH_USERS_FILE_MAX_BYTES))],
      ["a folder", (file) => mkdirSync(file)],
    ];
    if (process.platform !== "win32") {
      unreadable.push([
        "a link to somewhere else",
        (file) => {
          const elsewhere = `${file}.elsewhere`;
          writeFileSync(elsewhere, valid);
          symlinkSync(elsewhere, file);
        },
      ]);
    }
    for (const [label, spoil] of unreadable) {
      logWarnSpy.mockClear();
      await withStore(async ({ baseDir, boot }) => {
        const before = await boot();
        const alice = await before.createUser("alice", "alice-password");
        await before.updateUser("seed-user", { password: "changed-in-the-app" });
        rmSync(rosterPath(baseDir));
        spoil(rosterPath(baseDir));
        const spoiled = statSync(rosterPath(baseDir), { throwIfNoEntry: false })?.isFile()
          ? readFileSync(rosterPath(baseDir), "utf8")
          : null;

        const after = await boot();
        expect((await after.validateCredentials("admin", "admin-password"))?.id, label).toBe("seed-user");
        expect(after.getUser(alice!.id), label).toBeNull();
        expect(warnings("user roster could not be read"), label).toHaveLength(1);
        expect(await after.whenUsersPersisted(), label).toBe(true);

        // A change in this process lasts for this process, the caller is told
        // so, and the file is left exactly as it was found.
        const bob = await after.createUser("bob", "bob-password");
        expect(after.getUser(bob!.id)?.username, label).toBe("bob");
        expect(await after.whenUsersPersisted(), label).toBe(false);
        expect(after.deleteUser(bob!.id), label).toBe(true);
        await after.whenSessionsPersisted();
        if (spoiled !== null) {
          expect(readFileSync(rosterPath(baseDir), "utf8"), label).toBe(spoiled);
        } else {
          expect(statSync(rosterPath(baseDir), { throwIfNoEntry: false })?.isFile() ?? false, label).toBe(false);
        }
        expect(warnings("user changes last only until the next restart"), label).toHaveLength(1);
      });
    }
  });

  it("leaves out malformed, oversized and path-shaped records, carries the ones it cannot sign in, and signs in the rest", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const alice = await before.createUser("alice", "alice-password", "user");
      const [template] = readRoster(baseDir).users;
      // Well formed, but not for this process to sign in: a hash derived with
      // other parameters (as a build that raised the cost would write), and a
      // name the roster already holds, including the seed user's name. These
      // stay in the file, so a rollback or a renamed seed deletes nobody.
      const carried: RosterRecord[] = [
        { ...template, id: randomUUID(), username: "stronger", password: { ...template.password, N: 32_768 } },
        { ...template, id: randomUUID(), username: "weak", password: { ...template.password, N: 2 } },
        { ...template, id: randomUUID(), username: "short", password: { ...template.password, hash: "AAAA" } },
        { ...template, id: randomUUID(), username: "ALICE" },
        { ...template, id: randomUUID(), username: "admin" },
      ];
      const hostile: unknown[] = [
        template,
        // Each with a field a newer build might add, which this one does not keep.
        ...carried.map((record) => ({ ...record, addedByANewerBuild: true })),
        // A path traversal, a path, and an id of no shape the service mints:
        // an id is the seed user's or a UUID, so nothing that names it can be
        // walked out of a folder.
        { ...template, id: "../../../etc/passwd", username: "traversal" },
        { ...template, id: "seed-user/../../x", username: "traversal-2" },
        { ...template, id: path.join(tmpdir(), "elsewhere"), username: "absolute" },
        { ...template, id: "not-a-uuid", username: "unshaped" },
        // Oversized fields.
        { ...template, id: randomUUID(), username: "a".repeat(AUTH_USERNAME_MAX_LENGTH + 1) },
        { ...template, id: randomUUID(), username: "big-role", role: "r".repeat(AUTH_ROLE_MAX_LENGTH + 1) },
        { ...template, id: randomUUID(), username: "big-date", createdAt: "2".repeat(10_000) },
        {
          ...template,
          id: randomUUID(),
          username: "big-salt",
          password: { ...template.password, salt: "A".repeat(4096) },
        },
        // Base64 with something riding along, and records with no password or another scheme.
        {
          ...template,
          id: randomUUID(),
          username: "padded",
          password: { ...template.password, salt: `${template.password.salt}\n` },
        },
        { ...template, id: randomUUID(), username: "no-password", password: null },
        { ...template, id: randomUUID(), username: "md5", password: { ...template.password, scheme: "md5" } },
        { ...template, id: randomUUID(), username: "blank-role", role: "  " },
        { ...template, id: randomUUID(), username: "no-date", createdAt: "not a date" },
        // A second record for an id the file already named.
        { ...template, username: "repeated-id" },
        "not a record",
        null,
        42,
        [template],
      ];
      writeRoster(baseDir, hostile);

      const after = await boot();
      expect(
        after
          .listUsers()
          .map((user) => user.id)
          .toSorted(),
      ).toEqual([alice!.id, "seed-user"].toSorted());
      expect((await after.validateCredentials("alice", "alice-password"))?.id).toBe(alice!.id);
      expect((await after.validateCredentials("admin", "admin-password"))?.isSeedUser).toBe(true);
      expect(await after.validateCredentials("stronger", "alice-password")).toBeNull();
      expect(warnings(`refused ${hostile.length - 1 - carried.length} records`)).toHaveLength(1);
      expect(warnings(`kept ${carried.length} records`)).toHaveLength(1);
      // Nothing the file named reaches the log.
      expect(warnings("etc/passwd")).toHaveLength(0);

      // The next change writes the roster without the refused records and
      // with the carried ones as they were read, minus the field this build
      // does not know, after the live users so those keep their names at the
      // next boot. The store has only ever written its own files in its own
      // folder.
      const carol = await after.createUser("carol", "carol-password");
      const written = readRoster(baseDir).users;
      expect(written.slice(0, 2).map((user) => user.id)).toEqual([alice!.id, carol!.id]);
      expect(written.slice(2)).toEqual(carried);
      expect(readdirSync(baseDir)).toEqual(["devices"]);
      expect(readdirSync(path.join(baseDir, "devices")).toSorted()).toEqual(["auth-sessions.json", "auth-users.json"]);
    });
  });

  // Whether a user is the seed user follows from the id. A flag in the file
  // that says otherwise is a field this build does not read: it neither makes
  // another user undeletable and an administrator, nor unmakes the seed user.
  it("makes the seed user from the id alone, whatever a seed flag in the file says", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const alice = await before.createUser("alice", "alice-password", "user");
      await before.updateUser("seed-user", { password: "changed-in-the-app" });
      writeRoster(
        baseDir,
        readRoster(baseDir).users.map((user) => ({ ...user, isSeedUser: user.id !== "seed-user" })),
      );

      const after = await boot();
      expect(warnings("refused")).toHaveLength(0);
      expect(after.getUser(alice!.id)).toMatchObject({ isSeedUser: false, role: "user" });
      expect(after.getUser("seed-user")).toMatchObject({ isSeedUser: true, role: "admin" });
      expect((await after.validateCredentials("admin", "changed-in-the-app"))?.id).toBe("seed-user");
      expect(after.deleteUser("seed-user")).toBe(false);
      expect(after.deleteUser(alice!.id)).toBe(true);
      expect(await after.whenUsersPersisted()).toBe(true);
      // The write that followed the delete carries no flag.
      expect(readRoster(baseDir).users.map((user) => Object.keys(user).toSorted())).toEqual([
        ["createdAt", "id", "password", "role", "username"],
      ]);
    });
  });

  it("refuses a platform session that a password account in the roster claims the user id of", async () => {
    await withStore(async ({ baseDir, boot }) => {
      // A store that can be written can already sign anybody in. What a boot
      // owes is not to merge two files' claims on one id: the password account
      // keeps its id, as upsertPlatformUser has always ruled, and the platform
      // half does not stand on an account the platform did not make.
      const sub = randomUUID();
      const before = await boot();
      const ann = before.upsertPlatformUser({ sub, email: "ann@example.com" })!;
      const token = before.generateToken(ann, "browser-1", {
        platform: { refreshToken: "rt-1", idToken: "id-1", accessTokenExpiresAtMs: Date.now() + 300_000 }, // secret-scan-ok: inert fixture
      });
      await before.createUser("mallory", "mallory-password");
      await before.whenSessionsPersisted();
      const roster = readRoster(baseDir);
      writeRoster(
        baseDir,
        roster.users.map((user) => (user.username === "mallory" ? { ...user, id: sub } : user)),
      );

      const after = await boot();
      expect(after.validateToken(token)).toBeNull();
      expect(after.getUserByDeviceId("browser-1")).toBeNull();
      expect(after.getUser(sub)?.username).toBe("mallory");
      expect(after.canVerifyPassword(sub)).toBe(true);
      expect(after.upsertPlatformUser({ sub, email: "ann@example.com" })).toBeNull();
      expect(warnings("password account holds its user id")).toHaveLength(1);
      await after.whenSessionsPersisted();
      expect(readSessions(baseDir)).toEqual({});
      expect(JSON.parse(readFileSync(path.join(baseDir, "devices", "platform-sessions.json"), "utf8"))).toEqual({});
    });
  });

  it("says once when the roster cannot be written, reports it to the caller, and retries with the next write", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const service = await boot();
      expect(await service.whenUsersPersisted()).toBe(true);
      // A folder where the roster wants a file: the atomic rename onto it fails.
      mkdirSync(rosterPath(baseDir), { recursive: true });
      writeFileSync(path.join(rosterPath(baseDir), "keep"), "");
      const alice = await service.createUser("alice", "alice-password");
      expect(alice).not.toBeNull();
      // The user is there for this process, and the caller learns it is not on disk.
      expect(await service.whenUsersPersisted()).toBe(false);
      expect((await service.login("alice", "alice-password", "alice-device"))?.user.id).toBe(alice!.id);
      await service.updateUser(alice!.id, { role: "admin" });
      expect(await service.whenUsersPersisted()).toBe(false);
      expect(warnings("user roster write failed")).toHaveLength(1);
      // The session mirror is written all the same.
      expect(Object.values(readSessions(baseDir)).map((record) => record.userId)).toEqual([alice!.id]);

      // Once the disk takes it again, any write retries the whole roster: a
      // sign-in is enough, with no user change of its own.
      rmSync(rosterPath(baseDir), { recursive: true });
      await service.login("alice", "alice-password", "alice-device-2");
      expect(await service.whenUsersPersisted()).toBe(true);
      expect(readRoster(baseDir).users).toEqual([expect.objectContaining({ id: alice!.id, role: "admin" })]);
    });
  });

  it("writes the roster before the session mirror, so a crash between them cannot bring back a deleted user's session", async () => {
    await withStore(async ({ baseDir, boot }) => {
      const before = await boot();
      const alice = await before.createUser("alice", "alice-password");
      const session = await before.login("alice", "alice-password", "alice-device");
      await before.whenSessionsPersisted();
      const mirror = readFileSync(sessionsPath(baseDir), "utf8");
      // The mirror cannot be written for the delete: a folder stands where it wants a file.
      rmSync(sessionsPath(baseDir));
      mkdirSync(sessionsPath(baseDir));
      writeFileSync(path.join(sessionsPath(baseDir), "keep"), "");
      expect(before.deleteUser(alice!.id)).toBe(true);
      expect(await before.whenUsersPersisted()).toBe(true);
      expect(warnings("session store write failed")).toHaveLength(1);
      expect(readRoster(baseDir).users.map((user) => user.id)).not.toContain(alice!.id);

      // The process stops there, with the mirror from before the delete on disk.
      rmSync(sessionsPath(baseDir), { recursive: true });
      writeFileSync(sessionsPath(baseDir), mirror);
      const after = await boot();
      expect(after.validateToken(session!.token)).toBeNull();
      expect(after.getUserByDeviceId("alice-device")).toBeNull();
      expect(await after.login("alice", "alice-password")).toBeNull();
    });
  });

  it("refuses a username or role the roster could not bring back", async () => {
    await withStore(async ({ boot }) => {
      const service = await boot();
      expect(await service.createUser("   ", "password")).toBeNull();
      expect(await service.createUser("a".repeat(AUTH_USERNAME_MAX_LENGTH + 1), "password")).toBeNull();
      expect(await service.createUser("ok", "password", "r".repeat(AUTH_ROLE_MAX_LENGTH + 1))).toBeNull();
      const ok = await service.createUser("a".repeat(AUTH_USERNAME_MAX_LENGTH), "password");
      expect(ok).not.toBeNull();
      expect(await service.updateUser(ok!.id, { role: "r".repeat(AUTH_ROLE_MAX_LENGTH + 1) })).toBeNull();
      expect(service.getUser(ok!.id)?.role).toBe("user");

      const after = await boot();
      expect(after.getUser(ok!.id)?.username).toHaveLength(AUTH_USERNAME_MAX_LENGTH);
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
      expect(stored.platform).toMatchObject({
        tokenVaultRef: { source: "vault", provider: "player-one", id: expect.any(String) },
        confirmedAtMs: confirmedAt,
        refusedAtMs: null,
      });
      const rawPlatform = readFileSync(path.join(baseDir, "devices", "platform-sessions.json"), "utf8");
      expect(rawPlatform).not.toContain("rt-2");
      expect(rawPlatform).not.toContain("id-token-2");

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

      // Due: the hour since the sign-in runs out within the confirmation
      // window, whatever the access token says. Without this the loop's own
      // validity pass would end a healthy session while the platform was up.
      clock = signedInAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS - PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS - 1;
      await loop.tick();
      expect(calls).toEqual([]);
      clock += 1;
      await loop.tick();
      expect(calls).toEqual([clock]);
      const confirmedAt = clock;
      clock = signedInAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS + 1;
      expect(service.validateToken(token)?.id).toBe("guid-1");

      // The next one counts from that confirmation, not from the access token.
      clock = confirmedAt + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS - PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS - 1;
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
          tokenVaultRef: { source: "vault", provider: "player-one", id: expect.any(String) },
          accessTokenExpiresAtMs: clock + 300_000,
          confirmedAtMs: clock,
          refusedAtMs: null,
        },
      },
    });
    const rawPlatformSessions = readFileSync(path.join(baseDir, "devices", "platform-sessions.json"), "utf8");
    expect(rawPlatformSessions).not.toContain("rt-1");
    expect(rawPlatformSessions).not.toContain("id-token-1");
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

  it("migrates legacy plaintext platform sessions into Vault custody on boot without signing active users out", async () => {
    const token = "legacy-session-token"; // secret-scan-ok: inert fixture
    const digest = digestOf(token);
    const devicesDir = path.join(baseDir, "devices");
    mkdirSync(devicesDir, { recursive: true });
    writeFileSync(
      path.join(devicesDir, "auth-sessions.json"),
      JSON.stringify({
        [digest]: {
          userId: "guid-1",
          deviceId: "browser-legacy",
          expiresAtMs: clock + PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS,
        },
      }),
    );
    writeFileSync(
      path.join(devicesDir, "platform-sessions.json"),
      JSON.stringify({
        [digest]: {
          user: { id: "guid-1", username: "ann@example.com", role: "admin", createdAt: new Date(clock).toISOString() },
          platform: {
            refreshToken: "legacy-rt-1", // secret-scan-ok: inert fixture
            idToken: "legacy-id-1", // secret-scan-ok: inert fixture
            accessTokenExpiresAtMs: clock + 300_000,
            confirmedAtMs: clock,
            refusedAtMs: null,
          },
        },
      }),
    );

    const upgraded = await boot();
    expect(upgraded.validateToken(token)).toMatchObject({ id: "guid-1", username: "ann@example.com", role: "admin" });
    expect(upgraded.getPlatformSession(token)).toEqual({
      refreshToken: "legacy-rt-1",
      idToken: "legacy-id-1",
      accessTokenExpiresAtMs: clock + 300_000,
    });
    const rawAfterUpgrade = readFileSync(path.join(devicesDir, "platform-sessions.json"), "utf8");
    expect(rawAfterUpgrade).not.toContain("legacy-rt-1");
    expect(rawAfterUpgrade).not.toContain("legacy-id-1");
    expect(readFile("platform-sessions.json")[digest]?.platform).toMatchObject({
      tokenVaultRef: { source: "vault", provider: "player-one", id: expect.any(String) },
      confirmedAtMs: clock,
    });

    const restarted = await boot();
    expect(restarted.validateToken(token)).toMatchObject({ id: "guid-1", username: "ann@example.com" });
    expect(restarted.getPlatformSession(token)).toEqual({
      refreshToken: "legacy-rt-1",
      idToken: "legacy-id-1",
      accessTokenExpiresAtMs: clock + 300_000,
    });
  });

  it("resolves OIDC configuration from Vault when the client secret is absent from the environment", async () => {
    const envWithoutSecret = {
      PLAYER_ONE_OIDC_ISSUER: PLATFORM_ENV.PLAYER_ONE_OIDC_ISSUER,
      PLAYER_ONE_OIDC_CLIENT_ID: PLATFORM_ENV.PLAYER_ONE_OIDC_CLIENT_ID,
      PLAYER_ONE_GATEWAY_PUBLIC_URL: PLATFORM_ENV.PLAYER_ONE_GATEWAY_PUBLIC_URL,
    };
    const resolved = await resolvePlayerOneOidcConfigWithVault(envWithoutSecret, {
      useVault: true,
      readClientSecret: async () => "vault-held-secret", // secret-scan-ok: inert fixture
    });
    expect(resolved).toMatchObject({
      issuer: PLATFORM_ENV.PLAYER_ONE_OIDC_ISSUER,
      clientId: PLATFORM_ENV.PLAYER_ONE_OIDC_CLIENT_ID,
      clientSecret: "vault-held-secret",
    });
  });

  // The platform mints every subject with Guid.NewGuid(), the very shape
  // createUser gives a password user, so the id cannot be what keeps a
  // platform user out of the roster file. Given a password, the user would be
  // written as a password account, and from the next boot the platform could
  // no longer sign that person in.
  it("never gives a platform user a password, so a UUID subject is still the platform's after a restart", async () => {
    const sub = randomUUID();
    const before = await boot();
    const user = before.upsertPlatformUser({ sub, email: "ann@example.com" })!;
    const token = before.generateToken(user, "browser-1", { platform: tokens() });
    expect(await before.updateUser(sub, { password: "a-password-for-ann" })).toBeNull(); // secret-scan-ok: inert fixture
    expect(before.canVerifyPassword(sub)).toBe(false);
    // A change that does write the roster leaves the platform user out of it.
    expect((await before.updateUser(sub, { role: "user" }))?.role).toBe("user");
    expect(await before.whenUsersPersisted()).toBe(true);
    expect(readFile("auth-users.json")).toEqual({ version: 1, users: [] });

    const after = await boot();
    expect(after.validateToken(token)?.id).toBe(sub);
    expect(after.canVerifyPassword(sub)).toBe(false);
    expect(await after.validateCredentials("ann@example.com", "a-password-for-ann")).toBeNull(); // secret-scan-ok: inert fixture
    expect(after.upsertPlatformUser({ sub, email: "ann@example.com" })?.id).toBe(sub);
    expect(logWarnSpy.mock.calls.filter(([message]) => String(message).includes("password account holds"))).toEqual([]);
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

  // The refresh is a job on the gateway's maintenance scheduler (#13), with
  // the minute it had on its own setInterval.
  it("refreshes from the maintenance scheduler once a minute, cannot be paused there, and stop takes it off", async () => {
    const service = await boot();
    const calls: string[] = [];
    vi.useFakeTimers();
    __resetMaintenanceRegistrationsForTest();
    const gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const intervals = vi.spyOn(globalThis, "setInterval");
    const loop = service.startPlatformSessionRefresh({
      refresh: async (refreshToken) => {
        calls.push(refreshToken);
        return { ok: true, tokens: { refreshToken: "rt-2", idToken: null, accessTokenExpiresAtMs: clock + 300_000 } };
      },
    });
    try {
      const user = service.upsertPlatformUser({ sub: "guid-1" })!;
      service.generateToken(user, "browser-1", { platform: tokens({ accessTokenExpiresAtMs: clock + 1 }) });
      expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        [PLATFORM_SESSION_REFRESH_JOB, PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS],
      ]);
      expect(gateway.tasks.listTasks().tasks).toEqual([
        expect.objectContaining({
          name: PLATFORM_SESSION_REFRESH_JOB,
          label: "Sign-in session refresh",
          pausable: false,
        }),
      ]);
      expect(gateway.tasks.pause(PLATFORM_SESSION_REFRESH_JOB)).toMatchObject({ ok: false });
      // No interval of its own.
      expect(intervals).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS - 1_000);
      expect(calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual(["rt-1"]);

      loop.stop();
      expect(gateway.snapshot().jobs).toEqual([]);
      clock += 300_000;
      await vi.advanceTimersByTimeAsync(5 * PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS);
      expect(calls).toEqual(["rt-1"]);
    } finally {
      intervals.mockRestore();
      loop.stop();
      void gateway.stop({ timeoutMs: 0 });
      __resetMaintenanceRegistrationsForTest();
      __resetPeriodicTasksForTest();
      vi.useRealTimers();
    }
  });

  // The pass waits its turn on the maintenance queue, so the hour's window has
  // to outlast the longest hold a job ahead of it can give.
  it("confirms a session before its hour runs out when the pass waits behind a job holding the queue to its ceiling", async () => {
    const service = await createPlayerOneAuthService({
      env: {},
      platformSignIn: true,
      deviceBootstrapBaseDir: baseDir,
      now: () => Date.now(),
      bootstrapIssuer: async () => null,
    });
    booted.push(service);
    const events: PlatformSessionEndedEvent[] = [];
    service.onPlatformSessionEnded((event) => {
      events.push(event);
    });
    const confirmations: number[] = [];
    const twoHours = 2 * 60 * 60 * 1000;
    // The longest ceiling a maintenance job has today: the channel restart check's.
    const queueHoldMs = 90_000;
    vi.useFakeTimers();
    __resetMaintenanceRegistrationsForTest();
    const gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const loop = service.startPlatformSessionRefresh({
      refresh: async () => {
        confirmations.push(Date.now());
        return {
          ok: true,
          tokens: { refreshToken: "rt-2", idToken: null, accessTokenExpiresAtMs: Date.now() + twoHours },
        };
      },
    });
    const start = Date.now();
    const hold: { release?: () => void; unregister?: () => void } = {};
    try {
      // Passes run a whole number of intervals after the start. Sign in at the
      // worst phase: one pass lands a millisecond before the hour's window
      // opens, so the next one, which the held queue delays, is the first due.
      await vi.advanceTimersByTimeAsync(
        (PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS + 1) % PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS,
      );
      const user = service.upsertPlatformUser({ sub: "guid-1" })!;
      const token = service.generateToken(user, "browser-1", {
        platform: tokens({ accessTokenExpiresAtMs: Date.now() + twoHours }),
      });
      const lapseAt = Date.now() + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS;
      const lastPassBefore = lapseAt - PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS - 1;
      expect((lastPassBefore - start) % PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS).toBe(0);
      await vi.advanceTimersByTimeAsync(lastPassBefore - Date.now());
      expect(confirmations).toEqual([]);

      // A job falls due just ahead of the next pass and holds the queue to its ceiling.
      hold.unregister = registerMaintenanceJob({
        name: "slow-sweep",
        label: "Slow sweep",
        description: "Holds the queue.",
        intervalMs: twoHours,
        initialDelayMs: PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS - 1,
        ceilingMs: queueHoldMs,
        run: () =>
          new Promise<void>((resolve) => {
            hold.release = resolve;
          }),
      });
      await vi.advanceTimersByTimeAsync(lapseAt + 1 - Date.now());

      expect(confirmations).toHaveLength(1);
      expect(confirmations[0]).toBeGreaterThanOrEqual(
        lastPassBefore + PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS - 1 + queueHoldMs,
      );
      expect(confirmations[0]).toBeLessThan(lapseAt);
      expect(service.validateToken(token)?.id).toBe("guid-1");
      expect(events).toEqual([]);
    } finally {
      hold.release?.();
      hold.unregister?.();
      loop.stop();
      void gateway.stop({ timeoutMs: 0 });
      __resetMaintenanceRegistrationsForTest();
      __resetPeriodicTasksForTest();
      vi.useRealTimers();
    }
  });

  it("replaces a registration a previous start left behind, rather than refusing the name", async () => {
    const service = await boot();
    __resetMaintenanceRegistrationsForTest();
    const gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const refresh = async (): Promise<PlatformRefreshOutcome> => ({ ok: false, refused: true, code: "invalid_grant" });
    const left = service.startPlatformSessionRefresh({ refresh });
    const next = service.startPlatformSessionRefresh({ refresh });
    try {
      expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual([PLATFORM_SESSION_REFRESH_JOB]);
      // The stale loop's stop does not take the new loop's job with it.
      left.stop();
      expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual([PLATFORM_SESSION_REFRESH_JOB]);
      next.stop();
      expect(gateway.snapshot().jobs).toEqual([]);
    } finally {
      next.stop();
      await gateway.stop({ timeoutMs: 0 });
      __resetMaintenanceRegistrationsForTest();
    }
  });

  it("keeps OIDC configured when Vault is temporarily unavailable, and preserves persisted sessions across Vault-locked boots", async () => {
    const envWithoutSecret = {
      PLAYER_ONE_OIDC_ISSUER: PLATFORM_ENV.PLAYER_ONE_OIDC_ISSUER,
      PLAYER_ONE_OIDC_CLIENT_ID: PLATFORM_ENV.PLAYER_ONE_OIDC_CLIENT_ID,
      PLAYER_ONE_GATEWAY_PUBLIC_URL: PLATFORM_ENV.PLAYER_ONE_GATEWAY_PUBLIC_URL,
    };
    const degraded = await resolvePlayerOneOidcConfigWithVault(envWithoutSecret, {
      useVault: true,
      readClientSecret: async () => {
        throw new VaultLockedError("locked");
      },
    });
    expect(degraded).not.toBeNull();
    expect(degraded?.issuer).toBe(PLATFORM_ENV.PLAYER_ONE_OIDC_ISSUER);
    expect(degraded?.clientId).toBe(PLATFORM_ENV.PLAYER_ONE_OIDC_CLIENT_ID);

    // Absent item in an unlocked Vault remains unconfigured (null).
    expect(
      await resolvePlayerOneOidcConfigWithVault(envWithoutSecret, {
        useVault: true,
        readClientSecret: async () => null,
      }),
    ).toBeNull();

    // Create a live migrated platform session in baseDir.
    const first = await boot();
    const user = first.upsertPlatformUser({ sub: "vault-hold-user", email: "hold@example.com" })!;
    const token = first.generateToken(user, "browser-hold", { platform: tokens() });
    await first.whenSessionsPersisted();
    const digest = digestOf(token);
    expect(readFile("auth-sessions.json")[digest]).toBeDefined();
    expect(readFile("platform-sessions.json")[digest]).toBeDefined();

    // Simulate a boot while Vault is locked by setting PLAYER_ONE_VAULT_AUTO_INIT=0
    // and removing the local keyring file so vault.db stays locked.
    const keyringPath = path.join(baseDir, "vault-keys", "keyring.json");
    const savedKeyring = readFileSync(keyringPath, "utf8");
    rmSync(keyringPath, { force: true });
    const prevAutoInit = process.env.PLAYER_ONE_VAULT_AUTO_INIT;
    process.env.PLAYER_ONE_VAULT_AUTO_INIT = "0";
    try {
      const lockedBoot = await boot();
      // Fail closed while Vault is locked, without wiping auth-sessions.json or platform-sessions.json.
      expect(lockedBoot.validateToken(token)).toBeNull();
      expect(readFile("auth-sessions.json")[digest]).toBeDefined();
      expect(readFile("platform-sessions.json")[digest]).toBeDefined();

      // Restore keyring and run unlock recovery: active session returns without signing out.
      writeFileSync(keyringPath, savedKeyring, { mode: 0o600 });
      await lockedBoot.retryPlatformSessionCustodyOnVaultUnlock();
      expect(lockedBoot.validateToken(token)?.id).toBe("vault-hold-user");
    } finally {
      if (prevAutoInit === undefined) {
        delete process.env.PLAYER_ONE_VAULT_AUTO_INIT;
      } else {
        process.env.PLAYER_ONE_VAULT_AUTO_INIT = prevAutoInit;
      }
    }
  });

  it("migrates legacy plaintext platform sessions after Vault unlocks when upgrade boots with Vault locked", async () => {
    const digest = digestOf("legacy-locked-token");
    const devicesDir = path.join(baseDir, "devices");
    mkdirSync(devicesDir, { recursive: true });
    writeFileSync(
      path.join(devicesDir, "auth-sessions.json"),
      JSON.stringify({
        [digest]: { userId: "legacy-user", expiresAtMs: clock + 3_600_000, deviceId: "browser-legacy" },
      }),
    );
    writeFileSync(
      path.join(devicesDir, "platform-sessions.json"),
      JSON.stringify({
        [digest]: {
          user: {
            id: "legacy-user",
            username: "legacy@example.com",
            role: "admin",
            createdAt: new Date(clock).toISOString(),
          },
          platform: {
            refreshToken: "legacy-rt-locked", // secret-scan-ok: inert fixture
            idToken: "legacy-id-locked", // secret-scan-ok: inert fixture
            accessTokenExpiresAtMs: clock + 300_000,
            confirmedAtMs: clock,
            refusedAtMs: null,
          },
        },
      }),
    );

    const keyringPath = path.join(baseDir, "vault-keys", "keyring.json");
    const prevAutoInit = process.env.PLAYER_ONE_VAULT_AUTO_INIT;
    process.env.PLAYER_ONE_VAULT_AUTO_INIT = "0";
    try {
      const upgraded = await boot();
      // Active user remains signed in even while Vault is locked.
      expect(upgraded.validateToken("legacy-locked-token")?.id).toBe("legacy-user");

      // Once Vault keyring is mounted/unlocked, retryPlatformSessionCustodyOnVaultUnlock migrates tokens into Vault custody.
      initializeVaultKeyRingFile(keyringPath);
      await upgraded.retryPlatformSessionCustodyOnVaultUnlock();
      const persisted = readFile("platform-sessions.json")[digest] as { platform: Record<string, unknown> };
      expect(persisted.platform.tokenVaultRef).toMatchObject({ source: "vault", provider: "player-one" });
      expect(persisted.platform.refreshToken).toBeUndefined();
      expect(persisted.platform.idToken).toBeUndefined();
    } finally {
      if (prevAutoInit === undefined) {
        delete process.env.PLAYER_ONE_VAULT_AUTO_INIT;
      } else {
        process.env.PLAYER_ONE_VAULT_AUTO_INIT = prevAutoInit;
      }
    }
  });

  it("prunes orphaned Vault session items after Vault unlocks when the last session ends while Vault is locked", async () => {
    const first = await boot();
    const user = first.upsertPlatformUser({ sub: "prune-user", email: "prune@example.com" })!;
    const token = first.generateToken(user, "browser-prune", { platform: tokens() });
    await first.whenSessionsPersisted();
    const digest = digestOf(token);
    expect(readFile("platform-sessions.json")[digest]).toBeDefined();

    // Lock Vault while the process is running by removing keyring and disabling auto-init.
    const keyringPath = path.join(baseDir, "vault-keys", "keyring.json");
    const savedKeyring = readFileSync(keyringPath, "utf8");
    rmSync(keyringPath, { force: true });
    const prevAutoInit = process.env.PLAYER_ONE_VAULT_AUTO_INIT;
    process.env.PLAYER_ONE_VAULT_AUTO_INIT = "0";
    try {
      // Logout ends the last session: platform-sessions.json is cleared immediately, Vault prune defers.
      first.revokeToken(token);
      await first.whenSessionsPersisted();
      expect(readFile("platform-sessions.json")).toEqual({});

      // Unlock Vault and run unlock recovery: deferred pruning runs and removes the obsolete Vault item.
      writeFileSync(keyringPath, savedKeyring, { mode: 0o600 });
      await first.retryPlatformSessionCustodyOnVaultUnlock();

      // Re-opening the Vault store confirms zero platform-sign-in-session items remain.
      const second = await boot();
      expect(second.validateToken(token)).toBeNull();
    } finally {
      if (prevAutoInit === undefined) {
        delete process.env.PLAYER_ONE_VAULT_AUTO_INIT;
      } else {
        process.env.PLAYER_ONE_VAULT_AUTO_INIT = prevAutoInit;
      }
    }
  });

  it("reports incomplete from signOutOtherDevices while platform sessions are held and skips ended pre-boot sessions on unlock", async () => {
    const first = await boot();
    const user = first.upsertPlatformUser({ sub: "held-other-user", email: "held-other@example.com" })!;
    const preBootToken = first.generateToken(user, "browser-old", { platform: tokens() });
    await first.whenSessionsPersisted();

    const keyringPath = path.join(baseDir, "vault-keys", "keyring.json");
    const savedKeyring = readFileSync(keyringPath, "utf8");
    rmSync(keyringPath, { force: true });
    const prevAutoInit = process.env.PLAYER_ONE_VAULT_AUTO_INIT;
    process.env.PLAYER_ONE_VAULT_AUTO_INIT = "0";
    try {
      const lockedBoot = await boot();
      const liveUser = lockedBoot.upsertPlatformUser({ sub: "held-other-user", email: "held-other@example.com" })!;
      const keepToken = lockedBoot.generateToken(liveUser, "browser-current", { platform: tokens() });
      expect(await lockedBoot.signOutOtherDevices(keepToken)).toBe("incomplete");

      writeFileSync(keyringPath, savedKeyring, { mode: 0o600 });
      await lockedBoot.retryPlatformSessionCustodyOnVaultUnlock();
      expect(lockedBoot.validateToken(keepToken)?.id).toBe("held-other-user");
      expect(lockedBoot.validateToken(preBootToken)).toBeNull();
      expect(readFile("platform-sessions.json")[digestOf(preBootToken)]).toBeUndefined();
      expect(readFile("platform-sessions.json")[digestOf(keepToken)]).toBeDefined();
    } finally {
      if (prevAutoInit === undefined) {
        delete process.env.PLAYER_ONE_VAULT_AUTO_INIT;
      } else {
        process.env.PLAYER_ONE_VAULT_AUTO_INIT = prevAutoInit;
      }
    }
  });

  it.each(["EMFILE", "EACCES"] as const)("propagates a lasting %s read error from isDeviceRevoked", async (code) => {
    const service = await boot();
    const revokedPath = path.join(baseDir, "devices", "revoked.json");
    const originalReadFile = fsPromises.readFile.bind(fsPromises);
    const readSpy = vi.spyOn(fsPromises, "readFile").mockImplementation(((
      filePath: Parameters<typeof fsPromises.readFile>[0],
      options?: Parameters<typeof fsPromises.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === revokedPath) {
        const err = new Error(`${code}: ${revokedPath}`) as NodeJS.ErrnoException;
        err.code = code;
        err.path = revokedPath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fsPromises.readFile);

    try {
      await expect(service.isDeviceRevoked!("browser-1")).rejects.toMatchObject({ code });
    } finally {
      readSpy.mockRestore();
    }
  });

  it("refuses device-bound sessions on an unreadable revocation list at boot without holding later sign-ins or sign-outs", async () => {
    const first = await boot();
    const user1 = first.upsertPlatformUser({ sub: "rev-boot-u1", email: "rev-boot-u1@example.com" })!;
    const user2 = first.upsertPlatformUser({ sub: "rev-boot-u2", email: "rev-boot-u2@example.com" })!;
    const endedUser = first.upsertPlatformUser({ sub: "rev-boot-ended", email: "rev-boot-ended@example.com" })!;
    const devToken1 = first.generateToken(user1, "browser-boot-1", { platform: tokens() });
    const devToken2 = first.generateToken(user2, "browser-boot-2", { platform: tokens() });
    const endedToken = first.generateToken(endedUser, undefined, { platform: tokens() });
    await first.whenSessionsPersisted();

    const revokedPath = path.join(baseDir, "devices", "revoked.json");
    const originalReadFile = fsPromises.readFile.bind(fsPromises);
    let revokedReads = 0;
    const readSpy = vi.spyOn(fsPromises, "readFile").mockImplementation(((
      filePath: Parameters<typeof fsPromises.readFile>[0],
      options?: Parameters<typeof fsPromises.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === revokedPath) {
        revokedReads += 1;
        const err = new Error(`EACCES: ${revokedPath}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        err.path = revokedPath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fsPromises.readFile);

    let keepToken = "";
    logWarnSpy.mockClear();
    try {
      const degraded = await boot();
      await degraded.whenSessionsPersisted();
      expect(degraded.validateToken(devToken1)).toBeNull();
      expect(degraded.validateToken(devToken2)).toBeNull();
      expect(degraded.validateToken(endedToken)?.id).toBe("rev-boot-ended");
      expect(revokedReads).toBe(2);
      expect(
        logWarnSpy.mock.calls.filter(([message]) => String(message).includes("devices/revoked.json")),
      ).toHaveLength(1);

      const keepUser = degraded.upsertPlatformUser({ sub: "rev-boot-keep", email: "rev-boot-keep@example.com" })!;
      keepToken = degraded.generateToken(keepUser, "browser-boot-keep", { platform: tokens() });
      expect(degraded.revokeToken(endedToken)).toBe(true);
      await degraded.whenSessionsPersisted();
    } finally {
      readSpy.mockRestore();
    }

    const restarted = await boot();
    expect(restarted.validateToken(keepToken)?.id).toBe("rev-boot-keep");
    expect(restarted.validateToken(endedToken)).toBeNull();
    expect(restarted.validateToken(devToken1)).toBeNull();
    expect(restarted.validateToken(devToken2)).toBeNull();
  });

  it("refuses device-bound sessions on an unreadable revocation list after Vault unlocks without holding later sign-ins or sign-outs", async () => {
    const first = await boot();
    const user1 = first.upsertPlatformUser({ sub: "rev-unlock-u1", email: "rev-unlock-u1@example.com" })!;
    const user2 = first.upsertPlatformUser({ sub: "rev-unlock-u2", email: "rev-unlock-u2@example.com" })!;
    const endedUser = first.upsertPlatformUser({ sub: "rev-unlock-ended", email: "rev-unlock-ended@example.com" })!;
    const devToken1 = first.generateToken(user1, "browser-unlock-1", { platform: tokens() });
    const devToken2 = first.generateToken(user2, "browser-unlock-2", { platform: tokens() });
    const endedToken = first.generateToken(endedUser, undefined, { platform: tokens() });
    await first.whenSessionsPersisted();

    const revokedPath = path.join(baseDir, "devices", "revoked.json");
    const keyringPath = path.join(baseDir, "vault-keys", "keyring.json");
    const savedKeyring = readFileSync(keyringPath, "utf8");
    rmSync(keyringPath, { force: true });
    const prevAutoInit = process.env.PLAYER_ONE_VAULT_AUTO_INIT;
    process.env.PLAYER_ONE_VAULT_AUTO_INIT = "0";
    let keepToken = "";
    try {
      const lockedBoot = await boot();
      expect(lockedBoot.validateToken(devToken1)).toBeNull();
      expect(lockedBoot.validateToken(devToken2)).toBeNull();
      expect(lockedBoot.validateToken(endedToken)).toBeNull();

      writeFileSync(keyringPath, savedKeyring, { mode: 0o600 });
      const originalReadFile = fsPromises.readFile.bind(fsPromises);
      let revokedReads = 0;
      const readSpy = vi.spyOn(fsPromises, "readFile").mockImplementation(((
        filePath: Parameters<typeof fsPromises.readFile>[0],
        options?: Parameters<typeof fsPromises.readFile>[1],
      ) => {
        if (typeof filePath === "string" && filePath === revokedPath) {
          revokedReads += 1;
          const err = new Error(`EACCES: ${revokedPath}`) as NodeJS.ErrnoException;
          err.code = "EACCES";
          err.path = revokedPath;
          return Promise.reject(err);
        }
        return originalReadFile(filePath, options);
      }) as typeof fsPromises.readFile);

      logWarnSpy.mockClear();
      try {
        await lockedBoot.retryPlatformSessionCustodyOnVaultUnlock();
        expect(lockedBoot.validateToken(devToken1)).toBeNull();
        expect(lockedBoot.validateToken(devToken2)).toBeNull();
        expect(lockedBoot.validateToken(endedToken)?.id).toBe("rev-unlock-ended");
        expect(revokedReads).toBe(2);
        expect(
          logWarnSpy.mock.calls.filter(([message]) => String(message).includes("devices/revoked.json")),
        ).toHaveLength(1);

        const keepUser = lockedBoot.upsertPlatformUser({
          sub: "rev-unlock-keep",
          email: "rev-unlock-keep@example.com",
        })!;
        keepToken = lockedBoot.generateToken(keepUser, "browser-unlock-keep", { platform: tokens() });
        expect(lockedBoot.revokeToken(endedToken)).toBe(true);
        await lockedBoot.whenSessionsPersisted();
      } finally {
        readSpy.mockRestore();
      }
    } finally {
      if (prevAutoInit === undefined) {
        delete process.env.PLAYER_ONE_VAULT_AUTO_INIT;
      } else {
        process.env.PLAYER_ONE_VAULT_AUTO_INIT = prevAutoInit;
      }
    }

    const restarted = await boot();
    expect(restarted.validateToken(keepToken)?.id).toBe("rev-unlock-keep");
    expect(restarted.validateToken(endedToken)).toBeNull();
    expect(restarted.validateToken(devToken1)).toBeNull();
    expect(restarted.validateToken(devToken2)).toBeNull();
  });

  it("persists ended and new password sessions when devices/platform-sessions.json cannot be read while Vault is open", async () => {
    const first = await boot({ platformSignIn: false });
    const alice = await first.createUser("alice", "alice-password", "user");
    expect(alice).not.toBeNull();
    const ended = await first.login("alice", "alice-password", "alice-device-1");
    expect(ended).not.toBeNull();
    await first.whenSessionsPersisted();

    const platformPath = path.join(baseDir, "devices", "platform-sessions.json");
    writeFileSync(platformPath, "{}");

    const originalReadFile = fsPromises.readFile.bind(fsPromises);
    const readSpy = vi.spyOn(fsPromises, "readFile").mockImplementation(((
      filePath: Parameters<typeof fsPromises.readFile>[0],
      options?: Parameters<typeof fsPromises.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === platformPath) {
        const err = new Error(`EACCES: ${platformPath}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        err.path = platformPath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fsPromises.readFile);

    let keptToken = "";
    try {
      const degraded = await boot({ platformSignIn: false });
      expect(degraded.validateToken(ended!.token)?.id).toBe(alice!.id);
      expect(degraded.revokeToken(ended!.token)).toBe(true);
      const kept = await degraded.login("alice", "alice-password", "alice-device-2");
      expect(kept).not.toBeNull();
      keptToken = kept!.token;
      await degraded.whenSessionsPersisted();
    } finally {
      readSpy.mockRestore();
    }

    const restarted = await boot({ platformSignIn: false });
    expect(restarted.validateToken(ended!.token)).toBeNull();
    expect(restarted.validateToken(keptToken)?.id).toBe(alice!.id);
  });
});
