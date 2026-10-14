import { randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { PLAYER_ONE_GATEWAY_LISTEN_URL_ENV } from "../canon/env-names.js";
import {
  hashSessionToken,
  loadAuthSessions,
  saveAuthSessions,
  type AuthSessionStateFile,
} from "../infra/auth-sessions.js";
import {
  issueCompanionKey,
  lookupCompanionKey,
  revokeCompanionKey,
  revokeCompanionKeysForDevice,
} from "../infra/companion-keys.js";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import {
  issueDeviceCode,
  redeemDeviceCode,
  type DeviceCodePlatform,
  type DeviceCodeRedeemResult,
} from "../infra/device-code.js";
import { logWarn } from "../logger.js";
import { PAIRING_SETUP_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import type { GatewayRole } from "./role-policy.js";

export const PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PLAYER_ONE_GATEWAY_URL = "http://localhost:18789";

export const PLAYER_ONE_AUTH_BOOTSTRAP_ROLES = ["operator"] as const;
export const PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES = [
  ADMIN_SCOPE,
  READ_SCOPE,
  WRITE_SCOPE,
  APPROVALS_SCOPE,
  PAIRING_SCOPE,
] as const;

/**
 * The two bootstrap profiles a user login may mint, one per gateway role.
 *
 * A bootstrap token is bound to the exact role/scope profile it was issued for
 * (`verifyDeviceBootstrapToken`), so the profile decides what the device that
 * redeems it becomes. `operator` is the browser profile that has always been
 * issued here. `node` is the desktop companion / browser extension profile: it
 * is the SAME profile a pairing setup code issues, imported rather than
 * restated so login and the setup-code path cannot drift apart, and it carries
 * no operator scopes at all.
 */
export const PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES: Record<
  GatewayRole,
  { readonly roles: readonly string[]; readonly scopes: readonly string[] }
> = {
  operator: { roles: PLAYER_ONE_AUTH_BOOTSTRAP_ROLES, scopes: PLAYER_ONE_AUTH_BOOTSTRAP_SCOPES },
  node: PAIRING_SETUP_BOOTSTRAP_PROFILE,
};

export const DEFAULT_PLAYER_ONE_AUTH_BOOTSTRAP_ROLE: GatewayRole = "operator";

const PASSWORD_SALT_BYTES = 16;
const PASSWORD_KEY_BYTES = 32;
const PASSWORD_SCRYPT_OPTIONS: ScryptOptions = {
  N: 16_384,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
};

type PasswordRecord = {
  salt: Buffer;
  hash: Buffer;
};

type StoredUser = {
  id: string;
  username: string;
  password: PasswordRecord; // secret-scan-ok: type only
  role: string;
  createdAt: string;
  isSeedUser: boolean;
};

type TokenRecord = {
  user: StoredUser;
  expiresAtMs: number;
  deviceId: string | null;
};

export type PlayerOneAuthUser = {
  id: string;
  username: string;
  role: string;
  createdAt: string;
  isSeedUser: boolean;
};

export type PlayerOneAuthSession = {
  token: string;
  user: PlayerOneAuthUser;
};

export type PlayerOneAuthEnvironment = {
  seedUsername: string;
  seedPassword: string;
  gatewayUrl: string;
};

export type PlayerOneAuthBootstrapIssuer = (params: {
  baseDir?: string;
  roles: readonly string[];
  scopes: readonly string[];
}) => Promise<{ token: string; expiresAtMs: number } | string | null | undefined>;

/**
 * What the `/connect-device` page approves: the companion's own PKCE
 * challenge, loopback redirect and state nonce, plus the computer it is
 * naming. The user id is the signed-in session's, never the request's.
 */
export type PlayerOneAuthDeviceCodeRequest = {
  userId: string;
  state: string;
  challenge: string;
  redirectUri: string;
  deviceName: string;
  platform: DeviceCodePlatform;
};

export type PlayerOneAuthServiceOptions = {
  env?: NodeJS.ProcessEnv;
  seedUsername?: string;
  seedPassword?: string;
  gatewayUrl?: string;
  tokenLifetimeMs?: number;
  now?: () => number;
  deviceBootstrapBaseDir?: string;
  bootstrapIssuer?: PlayerOneAuthBootstrapIssuer;
};

export interface PlayerOneAuthService {
  readonly gatewayUrl: string;
  /** How long a session token lives from issue; login and refresh report it. */
  readonly sessionLifetimeMs: number;

  validateCredentials(username: string, password: string): Promise<PlayerOneAuthUser | null>;
  login(username: string, password: string, deviceId?: string | null): Promise<PlayerOneAuthSession | null>;
  generateToken(user: PlayerOneAuthUser, deviceId?: string | null): string;
  refreshToken(token: string): PlayerOneAuthSession | null;
  validateToken(token: string): PlayerOneAuthUser | null;
  revokeToken(token: string): boolean;
  revokeDevice(deviceId: string): boolean;
  revokeByDeviceId(deviceId: string): boolean;
  getDeviceIdForToken(token: string): string | null;
  /**
   * The user whose live session is bound to this device, or null. The browser
   * signs in with the same Ed25519 device id it later presents on the gateway
   * handshake (`SetupForm` passes `loadOrCreateDeviceIdentity().deviceId` to
   * `/api/auth/login`), so a gateway connection's `connect.device.id` is enough
   * to name the operator behind it. Read-only, and expired tokens do not answer.
   */
  getUserByDeviceId(deviceId: string): PlayerOneAuthUser | null;

  listUsers(): PlayerOneAuthUser[];
  getUser(id: string): PlayerOneAuthUser | null;
  getUserByUsername(username: string): PlayerOneAuthUser | null;
  createUser(username: string, password: string, role?: string): Promise<PlayerOneAuthUser | null>;
  updateUser(id: string, changes: { password?: string | null; role?: string | null }): Promise<PlayerOneAuthUser | null>;
  deleteUser(id: string): boolean;

  issueBootstrapToken(role?: GatewayRole): Promise<string | null>;

  issueDeviceCode(request: PlayerOneAuthDeviceCodeRequest): Promise<string | null>;
  redeemDeviceCode(params: { code: string; codeVerifier: string }): Promise<DeviceCodeRedeemResult>;

  /**
   * The standing renewal authority a signed-in companion keeps.
   *
   * A session token above this line outlives the process now, but it still
   * belongs to one browser device and expires a day after it was issued, and a
   * bootstrap token is spent within ten minutes of being minted. Neither can
   * answer "this computer signed in, so it stays signed in" a week later: that
   * answer has to be bound to the device pairing and outlast every session,
   * which is what the persisted companion key store is. Null when the user is
   * unknown.
   */
  issueCompanionKey(params: { userId: string; deviceId: string }): Promise<string | null>;
  /** The user a renewal key belongs to, or null when it is unknown or revoked. */
  redeemCompanionKey(key: string): Promise<PlayerOneAuthUser | null>;
  /** Sign-out from the companion: the key stops being an authority. */
  revokeCompanionKey(key: string): Promise<boolean>;
  /** Every removal path for a device owes the store this call. */
  revokeCompanionKeysForDevice(deviceId: string): Promise<number>;

  /**
   * Resolves once every session change made so far is on disk.
   *
   * Sessions are read synchronously -- `validateToken` and `getUserByDeviceId`
   * answer inside synchronous code -- so the maps stay the authority and the
   * store is written behind them. A caller that must not answer before a
   * removal is durable, which means sign-out and device revocation, awaits
   * this: a restart in that window would otherwise hand back the session the
   * person just ended. It never rejects; a store that cannot be written has
   * already said so in the log.
   */
  whenSessionsPersisted(): Promise<void>;
}

const SEED_USERNAME_ENV_NAMES = [
  "PLAYER_ONE_SEED_USERNAME",
  "Sidecar__SeedUsername",
  "SIDECAR__SEEDUSERNAME",
  "SIDECAR__SEED_USERNAME",
  "SIDECAR_SEED_USERNAME",
  "SIDECAR_SEEDUSERNAME",
] as const;

const SEED_PASSWORD_ENV_NAMES = [
  "PLAYER_ONE_SEED_PASSWORD",
  "Sidecar__SeedPassword",
  "SIDECAR__SEEDPASSWORD",
  "SIDECAR__SEED_PASSWORD",
  "SIDECAR_SEED_PASSWORD",
  "SIDECAR_SEEDPASSWORD",
] as const;

const GATEWAY_URL_ENV_NAMES = [
  "PLAYER_ONE_GATEWAY_URL",
  "Sidecar__GatewayUrl",
  "SIDECAR__GATEWAYURL",
  "SIDECAR__GATEWAY_URL",
  "SIDECAR_GATEWAY_URL",
  "SIDECAR_GATEWAYURL",
] as const;

// The PUBLIC origin. The canon pair's legacy spelling is named through the
// canon rather than as a literal, so the cut removes it in one place; the list
// above it, GATEWAY_URL_ENV_NAMES, is the INTERNAL URL and shares no name with
// this one on purpose.
/**
 * Where this instance says it can be reached from outside, in the order the
 * runtime already looks. Exported because the A2A ingress has to answer the
 * same question -- a peer signs `@authority`, so the origin it addressed has to
 * be compared against the one the operator configured -- and a second list
 * would be a second answer.
 */
export const PUBLIC_GATEWAY_URL_ENV_NAMES = [
  "PLAYER_ONE_GATEWAY_PUBLIC_URL",
  PLAYER_ONE_GATEWAY_LISTEN_URL_ENV.easy,
  PLAYER_ONE_GATEWAY_LISTEN_URL_ENV.legacy,
  "PLAYER_ONE_PUBLIC_URL",
] as const;

function readFirstEnvironmentValue(env: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function hasEnvironmentValue(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  return names.some((name) => typeof env[name] === "string");
}

function derivePublicGatewayWebSocketUrl(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "https:") {
      url.protocol = "wss:";
    } else if (url.protocol === "http:") {
      url.protocol = "ws:";
    } else if (url.protocol !== "wss:" && url.protocol !== "ws:") {
      return undefined;
    }
    if (url.pathname === "/") {
      url.pathname = "/ws";
    }
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function resolvePlayerOneGatewayUrl(env: NodeJS.ProcessEnv): string {
  const configuredUrl = readFirstEnvironmentValue(env, GATEWAY_URL_ENV_NAMES);
  if (configuredUrl) {
    return configuredUrl;
  }

  const publicUrl = readFirstEnvironmentValue(env, PUBLIC_GATEWAY_URL_ENV_NAMES);
  const derivedUrl = publicUrl ? derivePublicGatewayWebSocketUrl(publicUrl) : undefined;
  if (derivedUrl) {
    return derivedUrl;
  }

  // ASP.NET preserved an explicitly empty Sidecar__GatewayUrl. The UI uses
  // that empty value to select its same-origin /ws endpoint.
  return hasEnvironmentValue(env, GATEWAY_URL_ENV_NAMES) ? "" : DEFAULT_PLAYER_ONE_GATEWAY_URL;
}

export function resolvePlayerOneAuthEnvironment(env: NodeJS.ProcessEnv = process.env): PlayerOneAuthEnvironment {
  return {
    seedUsername: readFirstEnvironmentValue(env, SEED_USERNAME_ENV_NAMES) ?? "",
    seedPassword: readFirstEnvironmentValue(env, SEED_PASSWORD_ENV_NAMES) ?? "", // secret-scan-ok: env lookup
    gatewayUrl: resolvePlayerOneGatewayUrl(env),
  };
}

function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, PASSWORD_KEY_BYTES, PASSWORD_SCRYPT_OPTIONS, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

async function createPasswordRecord(password: string): Promise<PasswordRecord> {
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  return {
    salt,
    hash: await derivePassword(password, salt),
  };
}

async function passwordMatches(password: string, expected: PasswordRecord): Promise<boolean> {
  const actual = await derivePassword(password, expected.salt);
  return actual.length === expected.hash.length && timingSafeEqual(actual, expected.hash);
}

function normalizeUsername(username: string): string {
  return username.toLowerCase();
}

function normalizeDeviceId(deviceId: string | null | undefined): string | null {
  if (typeof deviceId !== "string") {
    return null;
  }
  const normalized = deviceId.trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * A store failure in one line. It may name the store path, which is this
 * instance's own disk and not a secret; it can never name a token, because no
 * token is ever handed to the store.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function publicUser(user: StoredUser): PlayerOneAuthUser {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    createdAt: user.createdAt,
    isSeedUser: user.isSeedUser,
  };
}

export class InMemoryPlayerOneAuthService implements PlayerOneAuthService {
  readonly gatewayUrl: string;

  private readonly users = new Map<string, StoredUser>();
  private readonly userIdsByUsername = new Map<string, string>();
  /**
   * Digest of the session token -> the session. Keyed by digest, not by the
   * token, because the persisted mirror holds digests and nothing else: a map
   * keyed by the token could not be rebuilt from it. Nothing is compared here,
   * so nothing needs a constant-time compare -- a presented token is hashed and
   * looked up, and the digest of a wrong guess is one the guesser computed
   * themselves, so its lookup tells them nothing the 401 does not.
   */
  private readonly tokens = new Map<string, TokenRecord>();
  /** Device id -> the digest of its one live session. */
  private readonly deviceTokens = new Map<string, string>();
  private readonly tokenLifetimeMs: number;
  private readonly now: () => number;
  private readonly deviceBootstrapBaseDir: string | undefined;
  private readonly bootstrapIssuer: PlayerOneAuthBootstrapIssuer;
  private readonly dummyPassword: PasswordRecord; // secret-scan-ok: type only
  private sessionWrites: Promise<void> = Promise.resolve();
  private sessionWritePending = false;
  private sessionStoreBroken = false;

  private constructor(params: {
    gatewayUrl: string;
    tokenLifetimeMs: number;
    now: () => number;
    deviceBootstrapBaseDir?: string;
    bootstrapIssuer: PlayerOneAuthBootstrapIssuer;
    dummyPassword: PasswordRecord; // secret-scan-ok: type only
  }) {
    this.gatewayUrl = params.gatewayUrl;
    this.tokenLifetimeMs = params.tokenLifetimeMs;
    this.now = params.now;
    this.deviceBootstrapBaseDir = params.deviceBootstrapBaseDir;
    this.bootstrapIssuer = params.bootstrapIssuer;
    this.dummyPassword = params.dummyPassword; // secret-scan-ok: generated comparison record
  }

  get sessionLifetimeMs(): number {
    return this.tokenLifetimeMs;
  }

  static async create(options: PlayerOneAuthServiceOptions = {}): Promise<InMemoryPlayerOneAuthService> {
    const environment = resolvePlayerOneAuthEnvironment(options.env);
    const gatewayUrl = options.gatewayUrl ?? environment.gatewayUrl;
    const tokenLifetimeMs =
      typeof options.tokenLifetimeMs === "number" && options.tokenLifetimeMs > 0
        ? options.tokenLifetimeMs
        : PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS;
    const service = new InMemoryPlayerOneAuthService({
      gatewayUrl: gatewayUrl.trim(),
      tokenLifetimeMs,
      now: options.now ?? Date.now,
      deviceBootstrapBaseDir: options.deviceBootstrapBaseDir,
      bootstrapIssuer: options.bootstrapIssuer ?? issueDeviceBootstrapToken,
      dummyPassword: {
        salt: randomBytes(PASSWORD_SALT_BYTES), // secret-scan-ok: generated dummy comparison salt
        hash: randomBytes(PASSWORD_KEY_BYTES), // secret-scan-ok: generated dummy comparison hash
      },
    });

    const seedUsername = options.seedUsername ?? environment.seedUsername;
    const seedPassword = options.seedPassword ?? environment.seedPassword; // secret-scan-ok: runtime config
    if (seedUsername.length > 0 && seedPassword.length > 0) {
      const seedUser: StoredUser = {
        id: "seed-user",
        username: seedUsername,
        password: await createPasswordRecord(seedPassword),
        role: "admin",
        createdAt: new Date(service.now()).toISOString(),
        isSeedUser: true,
      };
      service.users.set(seedUser.id, seedUser);
      service.userIdsByUsername.set(normalizeUsername(seedUser.username), seedUser.id);
    }

    // After the roster, never before it: a stored session names a user id, and
    // a session whose user this process does not hold is refused.
    await service.restoreSessions();

    return service;
  }

  async validateCredentials(username: string, password: string): Promise<PlayerOneAuthUser | null> {
    const stored = this.findStoredUserByUsername(username);
    const matches = await passwordMatches(password, stored?.password ?? this.dummyPassword); // secret-scan-ok: runtime comparison
    return stored && matches ? publicUser(stored) : null;
  }

  async login(username: string, password: string, deviceId?: string | null): Promise<PlayerOneAuthSession | null> {
    const user = await this.validateCredentials(username, password);
    if (!user) {
      return null;
    }
    return { token: this.generateToken(user, deviceId), user }; // secret-scan-ok: generated session token
  }

  generateToken(user: PlayerOneAuthUser, deviceId?: string | null): string {
    const stored = this.users.get(user.id);
    if (!stored) {
      throw new Error("Cannot issue a token for an unknown user");
    }

    this.cleanupExpiredTokens();
    let token = randomBytes(32).toString("base64"); // secret-scan-ok: generated session token
    let digest = hashSessionToken(token);
    while (this.tokens.has(digest)) {
      token = randomBytes(32).toString("base64"); // secret-scan-ok: generated session token
      digest = hashSessionToken(token);
    }

    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (normalizedDeviceId) {
      const priorDigest = this.deviceTokens.get(normalizedDeviceId); // secret-scan-ok: in-memory lookup
      if (priorDigest) {
        this.removeTokenDigest(priorDigest); // secret-scan-ok: runtime token revocation
      }
      this.deviceTokens.set(normalizedDeviceId, digest); // secret-scan-ok: in-memory session map
    }

    this.tokens.set(digest, {
      user: stored,
      expiresAtMs: this.now() + this.tokenLifetimeMs,
      deviceId: normalizedDeviceId,
    });
    this.persistSessions();
    return token;
  }

  refreshToken(token: string): PlayerOneAuthSession | null {
    const digest = hashSessionToken(token);
    const record = this.validTokenRecord(digest);
    if (!record) {
      return null;
    }
    const user = publicUser(record.user);
    const deviceId = record.deviceId;
    this.removeTokenDigest(digest); // secret-scan-ok: runtime token revocation
    return { token: this.generateToken(user, deviceId), user }; // secret-scan-ok: generated session token
  }

  validateToken(token: string): PlayerOneAuthUser | null {
    const record = this.validTokenRecord(hashSessionToken(token));
    return record ? publicUser(record.user) : null;
  }

  revokeToken(token: string): boolean {
    return this.removeTokenDigest(hashSessionToken(token)); // secret-scan-ok: runtime token revocation
  }

  revokeDevice(deviceId: string): boolean {
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (!normalizedDeviceId) {
      return false;
    }
    const digest = this.deviceTokens.get(normalizedDeviceId); // secret-scan-ok: in-memory lookup
    if (!digest) {
      return false;
    }
    return this.removeTokenDigest(digest); // secret-scan-ok: runtime token revocation
  }

  revokeByDeviceId(deviceId: string): boolean {
    return this.revokeDevice(deviceId);
  }

  getDeviceIdForToken(token: string): string | null {
    return this.tokens.get(hashSessionToken(token))?.deviceId ?? null;
  }

  getUserByDeviceId(deviceId: string): PlayerOneAuthUser | null {
    const normalized = normalizeDeviceId(deviceId);
    if (!normalized) {
      return null;
    }
    const digest = this.deviceTokens.get(normalized); // secret-scan-ok: in-memory lookup
    // Through validTokenRecord, not the raw map: an expired session must not
    // keep naming its user after the token behind it stopped being valid.
    const record = digest ? this.validTokenRecord(digest) : null;
    return record ? publicUser(record.user) : null;
  }

  whenSessionsPersisted(): Promise<void> {
    return this.sessionWrites;
  }

  listUsers(): PlayerOneAuthUser[] {
    return [...this.users.values()].map(publicUser);
  }

  getUser(id: string): PlayerOneAuthUser | null {
    const user = this.users.get(id);
    return user ? publicUser(user) : null;
  }

  getUserByUsername(username: string): PlayerOneAuthUser | null {
    const user = this.findStoredUserByUsername(username);
    return user ? publicUser(user) : null;
  }

  async createUser(username: string, password: string, role = "user"): Promise<PlayerOneAuthUser | null> {
    const normalizedUsername = normalizeUsername(username);
    if (this.userIdsByUsername.has(normalizedUsername)) {
      return null;
    }
    const passwordRecord = await createPasswordRecord(password); // secret-scan-ok: runtime password hash
    if (this.userIdsByUsername.has(normalizedUsername)) {
      return null;
    }

    const user: StoredUser = {
      id: randomUUID(),
      username,
      password: passwordRecord, // secret-scan-ok: generated password record
      role,
      createdAt: new Date(this.now()).toISOString(),
      isSeedUser: false,
    };
    this.users.set(user.id, user);
    this.userIdsByUsername.set(normalizedUsername, user.id);
    return publicUser(user);
  }

  async updateUser(
    id: string,
    changes: { password?: string | null; role?: string | null },
  ): Promise<PlayerOneAuthUser | null> {
    const user = this.users.get(id);
    if (!user) {
      return null;
    }
    if (typeof changes.password === "string" && changes.password.length > 0) {
      user.password = await createPasswordRecord(changes.password);
    }
    if (typeof changes.role === "string" && changes.role.length > 0) {
      user.role = changes.role;
    }
    return publicUser(user);
  }

  deleteUser(id: string): boolean {
    const user = this.users.get(id);
    if (!user || user.isSeedUser) {
      return false;
    }
    this.users.delete(id);
    this.userIdsByUsername.delete(normalizeUsername(user.username));
    // A session record holds the user it was issued for, so dropping the
    // roster entry alone used to leave the deleted account signed in until its
    // token expired. The store already refuses a session whose user is gone
    // when it loads one, and a restart must not be the only thing that ends an
    // account.
    for (const [digest, record] of this.tokens) {
      if (record.user.id === id) {
        this.removeTokenDigest(digest);
      }
    }
    return true;
  }

  async issueBootstrapToken(role: GatewayRole = DEFAULT_PLAYER_ONE_AUTH_BOOTSTRAP_ROLE): Promise<string | null> {
    const profile = PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES[role];
    if (!profile) {
      return null;
    }
    try {
      const issued = await this.bootstrapIssuer({
        baseDir: this.deviceBootstrapBaseDir,
        roles: profile.roles,
        scopes: profile.scopes,
      });
      const token = typeof issued === "string" ? issued : issued?.token;
      return typeof token === "string" && token.trim().length > 0 ? token : null;
    } catch {
      return null;
    }
  }

  /**
   * Both halves of browser sign-in share the bootstrap store's base directory
   * and this service's clock, so a test drives expiry with the same fake clock
   * it uses for session lifetimes.
   */
  async issueDeviceCode(request: PlayerOneAuthDeviceCodeRequest): Promise<string | null> {
    try {
      const record = await issueDeviceCode({
        baseDir: this.deviceBootstrapBaseDir,
        now: this.now,
        ...request,
      });
      return record.code;
    } catch {
      return null;
    }
  }

  async redeemDeviceCode(params: { code: string; codeVerifier: string }): Promise<DeviceCodeRedeemResult> {
    try {
      return await redeemDeviceCode({
        baseDir: this.deviceBootstrapBaseDir,
        now: this.now,
        code: params.code,
        codeVerifier: params.codeVerifier,
      });
    } catch {
      // A store that cannot be read or written must not hand out tokens.
      return { ok: false, reason: "code_invalid" };
    }
  }

  /**
   * The companion key store shares this service's bootstrap base directory, so
   * a renewal key, the bootstrap tokens it mints and the device codes that
   * started the sign-in all live in the same `devices/` folder and are wiped
   * together when an instance is reset.
   */
  async issueCompanionKey(params: { userId: string; deviceId: string }): Promise<string | null> {
    const user = this.users.get(params.userId);
    const deviceId = normalizeDeviceId(params.deviceId);
    if (!user || !deviceId) {
      return null;
    }
    try {
      return await issueCompanionKey({
        userId: user.id,
        deviceId,
        baseDir: this.deviceBootstrapBaseDir,
        now: this.now,
      });
    } catch {
      // A store that cannot be written hands back no authority at all.
      return null;
    }
  }

  async redeemCompanionKey(key: string): Promise<PlayerOneAuthUser | null> {
    try {
      const found = await lookupCompanionKey(key, this.deviceBootstrapBaseDir, this.now);
      if (!found) {
        return null;
      }
      // A key outlives the user record it names, so the roster decides: a
      // deleted user's companion must not keep renewing itself.
      const user = this.users.get(found.userId);
      return user ? publicUser(user) : null;
    } catch {
      return null;
    }
  }

  async revokeCompanionKey(key: string): Promise<boolean> {
    try {
      return await revokeCompanionKey(key, this.deviceBootstrapBaseDir);
    } catch {
      return false;
    }
  }

  async revokeCompanionKeysForDevice(deviceId: string): Promise<number> {
    try {
      return await revokeCompanionKeysForDevice(deviceId, this.deviceBootstrapBaseDir);
    } catch {
      return 0;
    }
  }

  private findStoredUserByUsername(username: string): StoredUser | null {
    const id = this.userIdsByUsername.get(normalizeUsername(username));
    return id ? (this.users.get(id) ?? null) : null;
  }

  private validTokenRecord(digest: string): TokenRecord | null {
    const record = this.tokens.get(digest);
    if (!record) {
      return null;
    }
    if (this.now() > record.expiresAtMs) {
      this.removeTokenDigest(digest);
      return null;
    }
    return record;
  }

  private cleanupExpiredTokens(): void {
    const now = this.now();
    for (const [digest, record] of this.tokens) {
      if (now > record.expiresAtMs) {
        this.removeTokenDigest(digest);
      }
    }
  }

  private removeTokenDigest(digest: string): boolean {
    const record = this.tokens.get(digest);
    if (!record) {
      return false;
    }
    this.tokens.delete(digest);
    if (record.deviceId && this.deviceTokens.get(record.deviceId) === digest) {
      this.deviceTokens.delete(record.deviceId);
    }
    this.persistSessions();
    return true;
  }

  /**
   * Bring back the sessions the last process left, minus the ones nobody may
   * have: expired records are dropped by the load, and a record naming a user
   * this process does not hold is dropped here. The second case is not
   * hypothetical -- only the seed user is rebuilt at boot, so a session
   * belonging to a user created through `/api/users` has no roster entry to
   * come back to, and the fail-closed answer is the only safe one.
   */
  private async restoreSessions(): Promise<void> {
    const nowMs = this.now();
    let loaded: { sessions: AuthSessionStateFile; dropped: boolean };
    try {
      loaded = await loadAuthSessions(this.deviceBootstrapBaseDir, nowMs);
    } catch (error) {
      // A store that cannot be read starts this process with no sessions,
      // which is what every restart did before it existed. It must never stop
      // the gateway coming up.
      logWarn(`player-one-auth: session store could not be read, every browser starts signed out: ${describeError(error)}`);
      return;
    }

    let refused = loaded.dropped;
    for (const [digest, record] of Object.entries(loaded.sessions)) {
      const user = this.users.get(record.userId);
      if (!user) {
        refused = true;
        continue;
      }
      if (record.deviceId) {
        const heldDigest = this.deviceTokens.get(record.deviceId);
        const held = heldDigest ? this.tokens.get(heldDigest) : undefined;
        // One live session per device is what generateToken guarantees, so a
        // file holding two for one device has been tampered with or hand
        // edited. Keep the later expiry and drop the other outright, rather
        // than leave a token valid that the device map no longer names.
        if (held && held.expiresAtMs >= record.expiresAtMs) {
          refused = true;
          continue;
        }
        if (heldDigest) {
          this.tokens.delete(heldDigest);
          refused = true;
        }
        this.deviceTokens.set(record.deviceId, digest);
      }
      this.tokens.set(digest, {
        user,
        expiresAtMs: record.expiresAtMs,
        deviceId: record.deviceId,
      });
    }

    // Only when this process honours less than the file holds. A boot that
    // agrees with the store leaves it alone; one that refused something writes
    // back what it kept, so the refusal is durable rather than repeated at
    // every start.
    if (refused) {
      this.persistSessions();
    }
  }

  /**
   * Queue the durable mirror of the session maps.
   *
   * The maps are the authority and this follows them, because the reads are
   * synchronous and cannot await a file. Every change calls this. The snapshot
   * is taken inside the queued write, so several changes in one tick cost one
   * write and a queued write always persists the newest state -- a removal can
   * never be undone by an older write landing after it.
   */
  private persistSessions(): void {
    if (this.sessionWritePending) {
      return;
    }
    this.sessionWritePending = true;
    this.sessionWrites = this.sessionWrites
      .then(async () => {
        // Cleared immediately before the snapshot, with no await between them,
        // so a change made after this state was read queues its own write.
        this.sessionWritePending = false;
        const snapshot = this.sessionSnapshot();
        await saveAuthSessions(snapshot, this.deviceBootstrapBaseDir);
        this.sessionStoreBroken = false;
      })
      .catch((error: unknown) => {
        // A login the store cannot record still works: the person is signed in
        // for as long as this process lives, and loses the session on the next
        // restart exactly as they did before the store existed. Said once per
        // outage, because the alternative is a line per request.
        if (!this.sessionStoreBroken) {
          this.sessionStoreBroken = true;
          logWarn(
            `player-one-auth: session store write failed, sessions will not survive a restart: ${describeError(error)}`,
          );
        }
      });
  }

  /** The maps as the file holds them: digests, user ids, expiries, nothing else. */
  private sessionSnapshot(): AuthSessionStateFile {
    const snapshot: AuthSessionStateFile = {};
    for (const [digest, record] of this.tokens) {
      snapshot[digest] = {
        userId: record.user.id,
        deviceId: record.deviceId,
        expiresAtMs: record.expiresAtMs,
      };
    }
    return snapshot;
  }
}

export async function createPlayerOneAuthService(options: PlayerOneAuthServiceOptions = {}): Promise<PlayerOneAuthService> {
  return await InMemoryPlayerOneAuthService.create(options);
}
