import { randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { EASY_GATEWAY_LISTEN_URL_ENV } from "../canon/env-names.js";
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
import { PAIRING_SETUP_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import type { GatewayRole } from "./role-policy.js";

export const EASY_AUTH_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_EASY_GATEWAY_URL = "http://localhost:18789";

export const EASY_AUTH_BOOTSTRAP_ROLES = ["operator"] as const;
export const EASY_AUTH_BOOTSTRAP_SCOPES = [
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
export const EASY_AUTH_BOOTSTRAP_PROFILES: Record<
  GatewayRole,
  { readonly roles: readonly string[]; readonly scopes: readonly string[] }
> = {
  operator: { roles: EASY_AUTH_BOOTSTRAP_ROLES, scopes: EASY_AUTH_BOOTSTRAP_SCOPES },
  node: PAIRING_SETUP_BOOTSTRAP_PROFILE,
};

export const DEFAULT_EASY_AUTH_BOOTSTRAP_ROLE: GatewayRole = "operator";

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

export type EasyAuthUser = {
  id: string;
  username: string;
  role: string;
  createdAt: string;
  isSeedUser: boolean;
};

export type EasyAuthSession = {
  token: string;
  user: EasyAuthUser;
};

export type EasyAuthEnvironment = {
  seedUsername: string;
  seedPassword: string;
  gatewayUrl: string;
};

export type EasyAuthBootstrapIssuer = (params: {
  baseDir?: string;
  roles: readonly string[];
  scopes: readonly string[];
}) => Promise<{ token: string; expiresAtMs: number } | string | null | undefined>;

/**
 * What the `/connect-device` page approves: the companion's own PKCE
 * challenge, loopback redirect and state nonce, plus the computer it is
 * naming. The user id is the signed-in session's, never the request's.
 */
export type EasyAuthDeviceCodeRequest = {
  userId: string;
  state: string;
  challenge: string;
  redirectUri: string;
  deviceName: string;
  platform: DeviceCodePlatform;
};

export type EasyAuthServiceOptions = {
  env?: NodeJS.ProcessEnv;
  seedUsername?: string;
  seedPassword?: string;
  gatewayUrl?: string;
  tokenLifetimeMs?: number;
  now?: () => number;
  deviceBootstrapBaseDir?: string;
  bootstrapIssuer?: EasyAuthBootstrapIssuer;
};

export interface EasyAuthService {
  readonly gatewayUrl: string;

  validateCredentials(username: string, password: string): Promise<EasyAuthUser | null>;
  login(username: string, password: string, deviceId?: string | null): Promise<EasyAuthSession | null>;
  generateToken(user: EasyAuthUser, deviceId?: string | null): string;
  refreshToken(token: string): EasyAuthSession | null;
  validateToken(token: string): EasyAuthUser | null;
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
  getUserByDeviceId(deviceId: string): EasyAuthUser | null;

  listUsers(): EasyAuthUser[];
  getUser(id: string): EasyAuthUser | null;
  getUserByUsername(username: string): EasyAuthUser | null;
  createUser(username: string, password: string, role?: string): Promise<EasyAuthUser | null>;
  updateUser(id: string, changes: { password?: string | null; role?: string | null }): Promise<EasyAuthUser | null>;
  deleteUser(id: string): boolean;

  issueBootstrapToken(role?: GatewayRole): Promise<string | null>;

  issueDeviceCode(request: EasyAuthDeviceCodeRequest): Promise<string | null>;
  redeemDeviceCode(params: { code: string; codeVerifier: string }): Promise<DeviceCodeRedeemResult>;

  /**
   * The standing renewal authority a signed-in companion keeps.
   *
   * Session tokens above this line are in memory and die with the process, and
   * a bootstrap token is spent within ten minutes of being minted. Neither can
   * answer "this connection signed in, so it stays signed in": that answer has
   * to survive a restart and be bound to the device pairing, which is what the
   * persisted companion key store is. Null when the user is unknown.
   */
  issueCompanionKey(params: { userId: string; deviceId: string }): Promise<string | null>;
  /** The user a renewal key belongs to, or null when it is unknown or revoked. */
  redeemCompanionKey(key: string): Promise<EasyAuthUser | null>;
  /** Sign-out from the companion: the key stops being an authority. */
  revokeCompanionKey(key: string): Promise<boolean>;
  /** Every removal path for a device owes the store this call. */
  revokeCompanionKeysForDevice(deviceId: string): Promise<number>;
}

const SEED_USERNAME_ENV_NAMES = [
  "EASY_SEED_USERNAME",
  "Sidecar__SeedUsername",
  "SIDECAR__SEEDUSERNAME",
  "SIDECAR__SEED_USERNAME",
  "SIDECAR_SEED_USERNAME",
  "SIDECAR_SEEDUSERNAME",
] as const;

const SEED_PASSWORD_ENV_NAMES = [
  "EASY_SEED_PASSWORD",
  "Sidecar__SeedPassword",
  "SIDECAR__SEEDPASSWORD",
  "SIDECAR__SEED_PASSWORD",
  "SIDECAR_SEED_PASSWORD",
  "SIDECAR_SEEDPASSWORD",
] as const;

const GATEWAY_URL_ENV_NAMES = [
  "EASY_GATEWAY_URL",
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
  "EASY_GATEWAY_PUBLIC_URL",
  EASY_GATEWAY_LISTEN_URL_ENV.easy,
  EASY_GATEWAY_LISTEN_URL_ENV.legacy,
  "EASY_PUBLIC_URL",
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

function resolveEasyGatewayUrl(env: NodeJS.ProcessEnv): string {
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
  return hasEnvironmentValue(env, GATEWAY_URL_ENV_NAMES) ? "" : DEFAULT_EASY_GATEWAY_URL;
}

export function resolveEasyAuthEnvironment(env: NodeJS.ProcessEnv = process.env): EasyAuthEnvironment {
  return {
    seedUsername: readFirstEnvironmentValue(env, SEED_USERNAME_ENV_NAMES) ?? "",
    seedPassword: readFirstEnvironmentValue(env, SEED_PASSWORD_ENV_NAMES) ?? "", // secret-scan-ok: env lookup
    gatewayUrl: resolveEasyGatewayUrl(env),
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

function publicUser(user: StoredUser): EasyAuthUser {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    createdAt: user.createdAt,
    isSeedUser: user.isSeedUser,
  };
}

export class InMemoryEasyAuthService implements EasyAuthService {
  readonly gatewayUrl: string;

  private readonly users = new Map<string, StoredUser>();
  private readonly userIdsByUsername = new Map<string, string>();
  private readonly tokens = new Map<string, TokenRecord>();
  private readonly deviceTokens = new Map<string, string>();
  private readonly tokenLifetimeMs: number;
  private readonly now: () => number;
  private readonly deviceBootstrapBaseDir: string | undefined;
  private readonly bootstrapIssuer: EasyAuthBootstrapIssuer;
  private readonly dummyPassword: PasswordRecord; // secret-scan-ok: type only

  private constructor(params: {
    gatewayUrl: string;
    tokenLifetimeMs: number;
    now: () => number;
    deviceBootstrapBaseDir?: string;
    bootstrapIssuer: EasyAuthBootstrapIssuer;
    dummyPassword: PasswordRecord; // secret-scan-ok: type only
  }) {
    this.gatewayUrl = params.gatewayUrl;
    this.tokenLifetimeMs = params.tokenLifetimeMs;
    this.now = params.now;
    this.deviceBootstrapBaseDir = params.deviceBootstrapBaseDir;
    this.bootstrapIssuer = params.bootstrapIssuer;
    this.dummyPassword = params.dummyPassword; // secret-scan-ok: generated comparison record
  }

  static async create(options: EasyAuthServiceOptions = {}): Promise<InMemoryEasyAuthService> {
    const environment = resolveEasyAuthEnvironment(options.env);
    const gatewayUrl = options.gatewayUrl ?? environment.gatewayUrl;
    const tokenLifetimeMs =
      typeof options.tokenLifetimeMs === "number" && options.tokenLifetimeMs > 0
        ? options.tokenLifetimeMs
        : EASY_AUTH_TOKEN_LIFETIME_MS;
    const service = new InMemoryEasyAuthService({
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

    return service;
  }

  async validateCredentials(username: string, password: string): Promise<EasyAuthUser | null> {
    const stored = this.findStoredUserByUsername(username);
    const matches = await passwordMatches(password, stored?.password ?? this.dummyPassword); // secret-scan-ok: runtime comparison
    return stored && matches ? publicUser(stored) : null;
  }

  async login(username: string, password: string, deviceId?: string | null): Promise<EasyAuthSession | null> {
    const user = await this.validateCredentials(username, password);
    if (!user) {
      return null;
    }
    return { token: this.generateToken(user, deviceId), user }; // secret-scan-ok: generated session token
  }

  generateToken(user: EasyAuthUser, deviceId?: string | null): string {
    const stored = this.users.get(user.id);
    if (!stored) {
      throw new Error("Cannot issue a token for an unknown user");
    }

    this.cleanupExpiredTokens();
    let token = randomBytes(32).toString("base64"); // secret-scan-ok: generated session token
    while (this.tokens.has(token)) {
      token = randomBytes(32).toString("base64"); // secret-scan-ok: generated session token
    }

    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (normalizedDeviceId) {
      const priorToken = this.deviceTokens.get(normalizedDeviceId); // secret-scan-ok: in-memory lookup
      if (priorToken) {
        this.removeToken(priorToken); // secret-scan-ok: runtime token revocation
      }
      this.deviceTokens.set(normalizedDeviceId, token); // secret-scan-ok: in-memory session map
    }

    this.tokens.set(token, {
      user: stored,
      expiresAtMs: this.now() + this.tokenLifetimeMs,
      deviceId: normalizedDeviceId,
    });
    return token;
  }

  refreshToken(token: string): EasyAuthSession | null {
    const record = this.validTokenRecord(token);
    if (!record) {
      return null;
    }
    const user = publicUser(record.user);
    const deviceId = record.deviceId;
    this.removeToken(token); // secret-scan-ok: runtime token revocation
    return { token: this.generateToken(user, deviceId), user }; // secret-scan-ok: generated session token
  }

  validateToken(token: string): EasyAuthUser | null {
    const record = this.validTokenRecord(token);
    return record ? publicUser(record.user) : null;
  }

  revokeToken(token: string): boolean {
    return this.removeToken(token); // secret-scan-ok: runtime token revocation
  }

  revokeDevice(deviceId: string): boolean {
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (!normalizedDeviceId) {
      return false;
    }
    const token = this.deviceTokens.get(normalizedDeviceId); // secret-scan-ok: in-memory lookup
    if (!token) {
      return false;
    }
    return this.removeToken(token); // secret-scan-ok: runtime token revocation
  }

  revokeByDeviceId(deviceId: string): boolean {
    return this.revokeDevice(deviceId);
  }

  getDeviceIdForToken(token: string): string | null {
    return this.tokens.get(token)?.deviceId ?? null;
  }

  getUserByDeviceId(deviceId: string): EasyAuthUser | null {
    const normalized = normalizeDeviceId(deviceId);
    if (!normalized) {
      return null;
    }
    const token = this.deviceTokens.get(normalized); // secret-scan-ok: in-memory lookup
    // Through validTokenRecord, not the raw map: an expired session must not
    // keep naming its user after the token behind it stopped being valid.
    const record = token ? this.validTokenRecord(token) : null;
    return record ? publicUser(record.user) : null;
  }

  listUsers(): EasyAuthUser[] {
    return [...this.users.values()].map(publicUser);
  }

  getUser(id: string): EasyAuthUser | null {
    const user = this.users.get(id);
    return user ? publicUser(user) : null;
  }

  getUserByUsername(username: string): EasyAuthUser | null {
    const user = this.findStoredUserByUsername(username);
    return user ? publicUser(user) : null;
  }

  async createUser(username: string, password: string, role = "user"): Promise<EasyAuthUser | null> {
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
  ): Promise<EasyAuthUser | null> {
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
    return true;
  }

  async issueBootstrapToken(role: GatewayRole = DEFAULT_EASY_AUTH_BOOTSTRAP_ROLE): Promise<string | null> {
    const profile = EASY_AUTH_BOOTSTRAP_PROFILES[role];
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
  async issueDeviceCode(request: EasyAuthDeviceCodeRequest): Promise<string | null> {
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

  async redeemCompanionKey(key: string): Promise<EasyAuthUser | null> {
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

  private validTokenRecord(token: string): TokenRecord | null {
    const record = this.tokens.get(token);
    if (!record) {
      return null;
    }
    if (this.now() > record.expiresAtMs) {
      this.removeToken(token);
      return null;
    }
    return record;
  }

  private cleanupExpiredTokens(): void {
    const now = this.now();
    for (const [token, record] of this.tokens) {
      if (now > record.expiresAtMs) {
        this.removeToken(token);
      }
    }
  }

  private removeToken(token: string): boolean {
    const record = this.tokens.get(token);
    if (!record) {
      return false;
    }
    this.tokens.delete(token);
    if (record.deviceId && this.deviceTokens.get(record.deviceId) === token) {
      this.deviceTokens.delete(record.deviceId);
    }
    return true;
  }
}

export async function createEasyAuthService(options: EasyAuthServiceOptions = {}): Promise<EasyAuthService> {
  return await InMemoryEasyAuthService.create(options);
}
