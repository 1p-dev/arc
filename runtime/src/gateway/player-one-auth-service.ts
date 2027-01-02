import { randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { hasVaultManagedOidcClientSecretFor } from "../canon/platform-oidc-custody-state.js";
import {
  hashSessionToken,
  loadAuthSessions,
  saveAuthSessions,
  type AuthSessionStateFile,
} from "../infra/auth-sessions.js";
import {
  SEED_USER_ID,
  isAcceptableAuthRole,
  isAcceptableAuthUsername,
  loadAuthUsers,
  saveAuthUsers,
  type AuthUserRecord,
  type LoadedAuthUsers,
  type StoredPasswordHash,
} from "../infra/auth-users.js";
import {
  issueCompanionKey,
  lookupCompanionKey,
  revokeCompanionKey,
  revokeCompanionKeysForDevice,
  revokeCompanionKeysForUser,
} from "../infra/companion-keys.js";
import { issueDeviceBootstrapToken, revokeDeviceBootstrapTokensForUser } from "../infra/device-bootstrap.js";
import {
  decideDeviceCode,
  deviceCodeStatus,
  withdrawDeviceCode,
  issueDeviceCode,
  redeemDeviceCode,
  removeDeviceCodesForUser,
  type DeviceCodeClaim,
  type DeviceCodeStatus,
  type DeviceCodePlatform,
  type DeviceCodeRedeemResult,
} from "../infra/device-code.js";
import { isDeviceRevoked } from "../infra/device-pairing.js";
import type { DeviceSignInMethod } from "../infra/device-sign-in-method.js";
import {
  loadPlatformSessions,
  savePlatformSessions,
  type LoadedPlatformSessions,
  type PlatformRefreshOutcome,
  type PlatformSessionState,
  type PlatformSessionStateFile,
  type PlatformSessionTokens,
  type PlatformSessionUser,
} from "../infra/platform-sessions.js";
import { markStartupDegraded } from "../infra/startup-degraded.js";
import { logInfo, logWarn } from "../logger.js";
import { PAIRING_SETUP_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readManagedOidcClientSecretStatus } from "../vault/platform-sign-in-custody.js";
import { registerMaintenanceJob } from "./maintenance-scheduler.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { PUBLIC_GATEWAY_URL_ENV_NAMES, PUBLIC_URL_ENV_NAMES, readConfiguredPublicUrl } from "./public-url.js";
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

/**
 * How long a platform-backed session stands after the platform last confirmed
 * it. The refresh loop confirms a session every few minutes while the platform
 * keeps answering; once it refuses, or cannot be reached, the session ends by
 * this rule rather than at the 24-hour cap (operator decision 2, 2026-10-15:
 * at most one hour).
 */
export const PLAYER_ONE_PLATFORM_SESSION_GRACE_MS = 60 * 60 * 1000;
/** How often the refresh loop ticks. */
export const PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS = 60 * 1000;
/**
 * How far ahead of the access token's lapse a session is refreshed. Nothing
 * ends when the access token lapses, so this only sets how often a healthy
 * session is confirmed, and each refresh is a call to the platform.
 */
export const PLAYER_ONE_PLATFORM_REFRESH_AHEAD_MS = 90 * 1000;
/**
 * How far ahead of the hour's lapse (`PLAYER_ONE_PLATFORM_SESSION_GRACE_MS`) a
 * session is refreshed, whatever its access token says. The lapse ends the
 * session, and the loop is a job on the maintenance queue, so a pass can wait
 * behind another job holding the queue up to its ceiling (the longest today
 * is the channel restart check's 90 s). This window holds several passes, so
 * a pass held up that long, or one the platform failed to answer, still
 * leaves another before the lapse.
 */
export const PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS = 5 * 60 * 1000;

/** The platform session refresh's job on the gateway's maintenance scheduler (#13). */
export const PLATFORM_SESSION_REFRESH_JOB = "platform-session-refresh";

// One registration per process, on globalThis so a second module graph shares
// it: a start that finds one already registered (a gateway state whose
// listener never closed, before an in-process restart) replaces it rather
// than being refused for a duplicate name.
const PLATFORM_SESSION_REFRESH_SLOT = Symbol.for("player-one.gateway.platform-session-refresh");

function platformSessionRefreshSlot(): { unregister: (() => void) | null } {
  return resolveGlobalSingleton(PLATFORM_SESSION_REFRESH_SLOT, () => ({ unregister: null }));
}
export const PLAYER_ONE_PLATFORM_REFRESH_CONCURRENCY = 4;
/** A sign-in flow waits this long for the auth server to send the browser back. */
export const PLAYER_ONE_OIDC_FLOW_TTL_MS = 10 * 60 * 1000;
/** A completion code waits this long for the page to spend it. */
export const PLAYER_ONE_OIDC_COMPLETION_TTL_MS = 2 * 60 * 1000;
/** Pending flows and completions each hold at most this many records; the oldest go first. */
export const PLAYER_ONE_OIDC_PENDING_MAX = 1000;

const PASSWORD_SALT_BYTES = 16;
const PASSWORD_KEY_BYTES = 32;
const PASSWORD_SCRYPT_N = 16_384;
const PASSWORD_SCRYPT_R = 8;
const PASSWORD_SCRYPT_P = 1;
const PASSWORD_SCRYPT_OPTIONS: ScryptOptions = {
  N: PASSWORD_SCRYPT_N,
  r: PASSWORD_SCRYPT_R,
  p: PASSWORD_SCRYPT_P,
  maxmem: 64 * 1024 * 1024,
};

type PasswordRecord = {
  salt: Buffer;
  hash: Buffer;
};

/** The seed user's role, fixed: it is the operator's way back in, so no change through the API demotes it. */
const SEED_USER_ROLE = "admin";

type StoredUser = {
  id: string;
  username: string;
  /**
   * Null for a user the platform signs in: there is no password to check, and
   * `validateCredentials` says so. This is what tells a platform user from a
   * password user, never the shape of the id (a platform subject is a UUID
   * too), so a user created without one never gets one (`updateUser`).
   */
  password: PasswordRecord | null; // secret-scan-ok: type only
  role: string;
  createdAt: string;
  isSeedUser: boolean;
};

type TokenRecord = {
  user: StoredUser;
  expiresAtMs: number;
  deviceId: string | null;
  /**
   * The platform half of a session signed in through Player One, or null for
   * a password session. One object per sign-in, shared by reference with the
   * record a refresh replaces this one with, so a platform refresh landing
   * while the browser rotates its session token still updates the live record.
   */
  platform: PlatformSessionState | null;
};

export type PlayerOneAuthUser = {
  id: string;
  username: string;
  role: string;
  createdAt: string;
  isSeedUser: boolean;
};

/** Who a renewal key belongs to, the device it renews, and the one device all of its bootstrap tokens pair when device-bound. */
export type PlayerOneAuthCompanionKeyHolder = {
  user: PlayerOneAuthUser;
  deviceId: string;
  boundDeviceId?: string;
  /** How the sign-in behind this renewal key took place (`"unknown"` for keys issued before provenance was recorded). */
  signInMethod: DeviceSignInMethod;
  /** When the key was presented, for the token minted on it (`issueBootstrapToken`). */
  presentedAtMs: number;
};

export type PlayerOneAuthSession = {
  token: string;
  user: PlayerOneAuthUser;
};

export type PlayerOneAuthEnvironment = {
  seedUsername: string;
  seedPassword: string;
  gatewayUrl: string;
  /** Sign in with Player One, when the environment configures it; null keeps the password form. */
  oidc: PlayerOneOidcConfig | null;
};

/**
 * The platform auth server registration this instance signs people in with.
 * Resolved once from the environment by `resolvePlayerOneOidcConfig`; the
 * OIDC client module (`player-one-oidc.ts`) consumes it.
 */
export type PlayerOneOidcConfig = {
  /** The issuer exactly as the auth server states it, trailing slash included. */
  issuer: string;
  clientId: string;
  clientSecret: string; // secret-scan-ok: type only
  /**
   * Where the auth server may send the browser back, every one registered
   * there: `<public origin>/api/auth/oidc/callback` by default, or the list
   * `PLAYER_ONE_OIDC_REDIRECT_URI` holds. Never empty, and the type says so,
   * because the first is the default; a flow takes the one whose origin is
   * the page's own (`selectPlayerOneOidcRedirectUri`), so a sign-in started
   * from the Vite dev server lands back on the dev server and not on the
   * instance's own host.
   */
  redirectUris: readonly [string, ...string[]];
  /** The space-separated scopes the authorize request asks for. */
  scopes: string;
};

/** What the sign-in callback learned about the person, from the validated ID token. */
export type PlayerOnePlatformClaims = {
  sub: string;
  email?: string | null;
  name?: string | null;
  appRole?: string | null;
  /** When the person last entered their credentials at the auth server (`auth_time`), epoch seconds; null when the token carries none. */
  authTime?: number | null;
};

/** A sign-in the browser started and the auth server has not answered yet. */
export type PlayerOneOidcFlow = {
  nonce: string;
  verifier: string;
  /** The page's own S256 challenge, which binds completion to the browser that started the flow. */
  challenge: string;
  /**
   * The configured redirect URI this flow was started with: the one the
   * authorize request named, the one the code exchange names again, and the
   * origin the browser is sent to afterwards. Chosen at start from the
   * configured list and never from the callback request.
   */
  redirectUri: string;
  createdAtMs: number;
  /**
   * The address the start request came from, when it can be believed: the
   * socket's peer, or the visitor a trusted proxy named. Null from loopback or
   * behind a proxy that is not trusted, where every visitor shares one
   * address. Past the cap, the client holding the most pending flows loses its
   * oldest, so a flood from one address evicts its own flows and not the
   * flow of a person mid sign-in behind another.
   */
  client: string | null;
  /**
   * `reauth` for a fresh sign-in that proves an administrator is present
   * before a backup with secrets, a move code or a restore: the callback
   * records it (`PlayerOneOidcReauth`) and signs nobody in. Absent for an
   * ordinary sign-in.
   */
  purpose?: "reauth";
};

/**
 * A fresh platform sign-in the auth server answered, waiting for the backup
 * request that spends it (`verifyReauthProof`). It names who signed in and
 * when, and nothing more: no platform token is kept, and the roster is not
 * touched.
 */
export type PlayerOneOidcReauth = {
  /** The platform subject that signed in, which is the platform user's id here. */
  sub: string;
  /** The role the fresh ID token gives, as a sign-in would read it. */
  role: string;
  /** The page's own S256 challenge, which binds the proof to the page that started it. */
  challenge: string;
  createdAtMs: number;
};

/** A sign-in the auth server answered, waiting for the page to spend its code. */
export type PlayerOneOidcCompletion = {
  userId: string;
  challenge: string;
  platform: PlatformSessionTokens;
  createdAtMs: number;
};

/** Why a platform-backed session ended without the person signing out. */
export type PlatformSessionEndReason = "expired" | "unconfirmed" | "user_deleted";

export type PlatformSessionEndedEvent = {
  deviceId: string | null;
  userId: string;
  reason: PlatformSessionEndReason;
};

export type PlatformSessionEndedListener = (event: PlatformSessionEndedEvent) => void | Promise<void>;

/** A sign-in ended on purpose: the person signed out, signed out other devices, changed their password, or their account was removed. */
export type DeviceAccessEndedEvent = {
  userId: string;
  reason: "signed_out" | "signed_out_other_devices" | "password_changed" | "user_deleted";
  /** The devices the ended sessions and renewal keys named. A pairing record may name more (`signedInUserId`). */
  deviceIds: string[];
  /** The browser the person kept signed in (password change or signing out other devices). */
  keptDeviceId: string | null;
  /**
   * True when a password instance has at most one user with no held or carried
   * roster records, so unnamed pairings cannot belong to another user.
   */
  singleUser?: boolean;
};

export type SignOutOtherDevicesResult = "ok" | "invalid_session" | "incomplete";

export type DeviceAccessEndedListener = (event: DeviceAccessEndedEvent) => void | Promise<void>;

/** One refresh grant against the platform, injected so the service never talks to it directly. */
export type PlatformSessionRefresher = (refreshToken: string) => Promise<PlatformRefreshOutcome>;

export type PlatformSessionRefreshLoop = {
  /** Takes the job off the maintenance scheduler; a tick in flight finishes. */
  stop: () => void;
  /** One pass, now, for tests and for callers that cannot wait for the timer. */
  tick: () => Promise<void>;
};

export type PlayerOneAuthBootstrapIssuer = (params: {
  baseDir?: string;
  roles: readonly string[];
  scopes: readonly string[];
  /** The only device the token may pair (`issueDeviceBootstrapToken`). */
  deviceId?: string;
  /** The person signing in. */
  userId?: string;
  /** How the sign-in that minted this bootstrap token took place. */
  signInMethod?: DeviceSignInMethod;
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
  /** The origin of the request that carries the approval: what tells this instance's own page from a companion's listener. */
  ownOrigin: string | null;
  /** A QR code for a phone: it signs in only after the person approves the phone that scanned it. */
  approveAfterClaim?: boolean;
  /** True when the browser extension takes the code in the approval page via `postMessage`. */
  takenInPage?: boolean;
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
  /**
   * Sign in with Player One instead of a password. Defaults to whether the
   * environment configures the platform auth server. When true the seed user
   * is not created, because password login is off.
   */
  platformSignIn?: boolean;
};

export interface PlayerOneAuthService {
  readonly gatewayUrl: string;
  /** How long a session token lives from issue; login and refresh report it. */
  readonly sessionLifetimeMs: number;
  /** True when people sign in through the platform; the password route is then refused and no seed user exists. */
  readonly platformSignIn: boolean;

  validateCredentials(username: string, password: string): Promise<PlayerOneAuthUser | null>;
  /** False for a user with no password record, which is every platform user; the backup re-check refuses them. */
  canVerifyPassword(userId: string): boolean;
  login(username: string, password: string, deviceId?: string | null): Promise<PlayerOneAuthSession | null>;
  /**
   * Mints a session for a user already in the roster. With `platform`, the
   * session is platform-backed: it carries the tokens the sign-in yielded,
   * counts as confirmed now, and stands only while the platform keeps
   * confirming it (`PLAYER_ONE_PLATFORM_SESSION_GRACE_MS`).
   */
  generateToken(
    user: PlayerOneAuthUser,
    deviceId?: string | null,
    options?: { platform?: PlatformSessionTokens },
  ): string;
  refreshToken(token: string): PlayerOneAuthSession | null;
  /** The platform tokens behind a live session, for sign-out; null for a password session or an unknown token. */
  getPlatformSession(token: string): PlatformSessionTokens | null;
  /**
   * The person the platform just signed in, keyed on `sub`, which is the
   * platform's stable user id and also what the sidecar upgrade request takes
   * as `userId`. Re-run on every callback, because the email and the role can
   * change. Null when the subject collides with a password user, which is a
   * sign-in refused rather than an account taken over.
   */
  upsertPlatformUser(claims: PlayerOnePlatformClaims): PlayerOneAuthUser | null;
  /**
   * Called when a platform-backed session ends for any reason other than the
   * person signing out: the validity rule, the 24-hour cap, the user deleted.
   * The gateway uses it to cut the browser's device authority so the tab
   * really is signed out. Returns the unsubscribe.
   */
  onPlatformSessionEnded(listener: PlatformSessionEndedListener): () => void;
  /** Ends this session and the access of the browser it belongs to; resolves once the listeners below are done. */
  signOut(token: string): Promise<void>;
  /**
   * Ends every other session, all companion renewal keys, all pending device
   * codes and bootstrap tokens, and rotates device tokens for every other
   * device belonging to this session's user while keeping this session and its
   * bound device signed in. Returns `"invalid_session"` if the token is no
   * longer valid, `"incomplete"` if session persistence or any device access
   * ending failed, and `"ok"` otherwise.
   */
  signOutOtherDevices(token: string): Promise<SignOutOtherDevicesResult>;
  /**
   * Called when a sign-in ends on purpose: sign-out, a changed password, a removed user. Never for a session that ran
   * out its 24 hours. The gateway ends the devices' own access (`device-access-endings.ts`). Returns the unsubscribe.
   */
  onDeviceAccessEnded(listener: DeviceAccessEndedListener): () => void;
  /**
   * Resolves once everything a changed password or a removal ends for this user has ended, with false when some of it
   * could not be written, which a caller telling an admin the change was made must say.
   */
  whenAccessEnded(userId: string): Promise<boolean>;
  /**
   * The loop that keeps platform-backed sessions confirmed: every tick it
   * refreshes each live session whose access token is about to lapse, or
   * whose hour since the last confirmation is about to run out, with bounded
   * concurrency. Started once by the gateway, stopped at shutdown.
   */
  startPlatformSessionRefresh(params: {
    refresh: PlatformSessionRefresher;
    intervalMs?: number;
    concurrency?: number;
    refreshAheadMs?: number;
  }): PlatformSessionRefreshLoop;
  /**
   * A sign-in the browser started, keyed by its `state`; single use, ten
   * minutes. Past the cap the client holding the most pending flows loses its
   * oldest (`PlayerOneOidcFlow.client`).
   */
  storeOidcFlow(state: string, flow: PlayerOneOidcFlow): void;
  takeOidcFlow(state: string): PlayerOneOidcFlow | null;
  /** A sign-in the auth server answered, keyed by the one-time completion code; single use, two minutes. */
  storeOidcCompletion(code: string, completion: PlayerOneOidcCompletion): void;
  takeOidcCompletion(code: string): PlayerOneOidcCompletion | null;
  /** A fresh platform sign-in for a backup re-check, keyed by its one-time code; single use, two minutes, never a session. */
  storeOidcReauth(code: string, reauth: PlayerOneOidcReauth): void;
  takeOidcReauth(code: string): PlayerOneOidcReauth | null;
  validateToken(token: string): PlayerOneAuthUser | null;
  revokeToken(token: string): boolean;
  revokeDevice(deviceId: string): boolean;
  revokeByDeviceId(deviceId: string): boolean;
  isDeviceRevoked?(deviceId: string): Promise<boolean>;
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
  /**
   * A password user, written to `devices/auth-users.json` by the time this
   * resolves; `whenUsersPersisted` says whether the write landed. Null when the
   * name is taken, or when the username or role is outside what the roster
   * file can hold (`isAcceptableAuthUsername`, `isAcceptableAuthRole`).
   */
  createUser(username: string, password: string, role?: string): Promise<PlayerOneAuthUser | null>;
  /**
   * A password or role change, written when this resolves, as `createUser`.
   * Changing the seed user's password saves it, and from then on the saved
   * record wins over the environment's seed password at every boot. Null, with
   * nothing changed, when the user is unknown, the role is not one the roster
   * can hold, the change is a role other than admin for the seed user (the
   * operator's way back in), or it is a password for a user the platform signs
   * in (who would otherwise become a password account at the next boot).
   * A new password ends the user's sign-ins on every device, but for the
   * browser whose session token is `keepSession`: the one it was changed in.
   */
  updateUser(
    id: string,
    changes: { password?: string | null; role?: string | null },
    options?: { keepSession?: string },
  ): Promise<PlayerOneAuthUser | null>;
  /**
   * Removes the user and ends their sign-ins on every device; `whenUsersPersisted` says when the removal is on disk,
   * `whenAccessEnded` when the devices are signed out.
   */
  deleteUser(id: string): boolean;
  /**
   * Resolves, like `whenSessionsPersisted`, once every change made so far has
   * been written, with whether the user roster on disk now holds every user
   * change this process made. False when the last roster write failed, or the
   * file could not be read at boot and is being left alone: the changes are in
   * effect but not on disk, and a restart before a roster write lands loses
   * them, which a caller telling an admin that a user was created, changed or
   * removed must say. A failed write is retried with the next write of the
   * sessions or the roster, so a later sign-in can still save them; a held
   * file is never written.
   */
  whenUsersPersisted(): Promise<boolean>;

  /**
   * Retry platform session store restoration or legacy plaintext migration
   * after the Vault unlocks. Safe to call repeatedly; no-op when nothing is
   * held or pending.
   */
  retryPlatformSessionCustodyOnVaultUnlock(): Promise<void>;

  /**
   * `deviceId` binds the token to that device: no other device identity can pair with it. `person` is who signs in with
   * it, and null comes back when they are gone or their sign-ins ended at or after `grantedAtMs`, the moment the
   * authority behind this token (a sign-in code, a renewal key) was given or shown.
   */
  issueBootstrapToken(
    role?: GatewayRole,
    deviceId?: string,
    person?: { userId: string; grantedAtMs?: number; signInMethod?: DeviceSignInMethod },
  ): Promise<string | null>;

  issueDeviceCode(request: PlayerOneAuthDeviceCodeRequest): Promise<string | null>;
  redeemDeviceCode(params: {
    code: string;
    codeVerifier: string;
    deviceId?: string | null;
    deviceName?: string | null;
  }): Promise<DeviceCodeRedeemResult>;
  /** What the page that showed a phone's QR code sees of it. */
  deviceCodeStatus(params: { code: string; userId: string }): Promise<DeviceCodeStatus>;
  /** The person's answer about the phone that scanned their QR code: the claim decided, or null when there was none. */
  decideDeviceCode(params: { code: string; userId: string; approve: boolean }): Promise<DeviceCodeClaim | null>;
  /** The page takes back its QR code before a phone was approved: true when there was one of this user's to take back. */
  withdrawDeviceCode(params: { code: string; userId: string }): Promise<boolean>;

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
  issueCompanionKey(params: {
    userId: string;
    deviceId: string;
    deviceBound?: boolean;
    /** How the sign-in that minted this renewal key took place. */
    signInMethod?: DeviceSignInMethod;
    /** As for `issueBootstrapToken`. */
    grantedAtMs?: number;
  }): Promise<string | null>;
  /** The user a renewal key belongs to, or null when it is unknown, revoked, or ineligible. */
  redeemCompanionKey(key: string): Promise<PlayerOneAuthCompanionKeyHolder | null>;
  /** Sign-out from the companion: the key stops being an authority. */
  revokeCompanionKey(key: string): Promise<boolean>;
  /** Every removal path for a device owes the store this call. */
  revokeCompanionKeysForDevice(deviceId: string): Promise<number>;

  /**
   * Resolves once every session and user roster change made so far is on disk.
   *
   * Sessions are read synchronously -- `validateToken` and `getUserByDeviceId`
   * answer inside synchronous code -- so the maps stay the authority and the
   * store is written behind them. A caller that must not answer before a
   * removal is durable, which means sign-out and device revocation, awaits
   * this: a restart in that window would otherwise hand back the session the
   * person just ended. It never rejects; a store that cannot be written has
   * already said so in the log. User changes have `whenUsersPersisted`, which
   * also says whether the roster write landed.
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

// The PUBLIC address names are `public-url.ts`'s (PUBLIC_GATEWAY_URL_ENV_NAMES,
// PUBLIC_URL_ENV_NAMES). GATEWAY_URL_ENV_NAMES above is the INTERNAL URL and
// shares no name with them on purpose.

/** Hosts a process binds to and no browser can dial, as `URL.hostname` spells them (`[::]` covers every long form). */
const UNROUTABLE_BIND_HOSTS = new Set(["0.0.0.0", "[::]"]);

/**
 * Sign in with Player One. Canonical names only: this is new work, so no
 * legacy spelling is read (canon rule, `runtime/src/canon/legacy-names.ts`).
 */
export const PLAYER_ONE_OIDC_ISSUER_ENV = "PLAYER_ONE_OIDC_ISSUER";
export const PLAYER_ONE_OIDC_CLIENT_ID_ENV = "PLAYER_ONE_OIDC_CLIENT_ID";
export const PLAYER_ONE_OIDC_CLIENT_SECRET_ENV = "PLAYER_ONE_OIDC_CLIENT_SECRET"; // secret-scan-ok: the variable's name, not its value
export const PLAYER_ONE_OIDC_REDIRECT_URI_ENV = "PLAYER_ONE_OIDC_REDIRECT_URI";
export const PLAYER_ONE_OIDC_SCOPES_ENV = "PLAYER_ONE_OIDC_SCOPES";
export const DEFAULT_PLAYER_ONE_OIDC_SCOPES = "openid email profile offline_access";
/** The callback the auth server registration names, under the public origin. */
export const PLAYER_ONE_OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";
/** The page the browser is sent to after the callback and after sign-out. */
export const PLAYER_ONE_OIDC_LOGIN_PATH = "/login";

function parseHttpUrl(value: string | undefined): URL | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** An http(s) URL a browser can be sent to: parsed, and not on a bind address. Loopback is fine, a developer's machine is one. */
function parseRoutableHttpUrl(value: string | undefined): URL | null {
  const url = parseHttpUrl(value);
  return url && !UNROUTABLE_BIND_HOSTS.has(url.hostname) ? url : null;
}

/**
 * The public origin the sign-in callback is built under, by the A2A rule: the
 * first of `PUBLIC_URL_ENV_NAMES` that parses and is not a bind
 * address, else `gateway.publicUrl` from the config. A name holding something
 * unusable is skipped, not taken, so the next name can still answer.
 */
function resolvePublicOriginForSignIn(env: NodeJS.ProcessEnv): URL | null {
  for (const name of PUBLIC_URL_ENV_NAMES) {
    const origin = parseRoutableHttpUrl(env[name]?.trim());
    if (origin) {
      return origin;
    }
  }
  return parseRoutableHttpUrl(readConfiguredPublicUrl());
}

/** The configured list's entries, split on commas and whitespace; empty when the value holds only separators. */
function splitRedirectUriList(value: string): string[] {
  return value.split(/[\s,]+/).filter((entry) => entry.length > 0);
}

/**
 * One entry as a registered callback: an http(s) URL a browser can be sent
 * to, so never a bind address (the auth server would send the browser there,
 * and nobody is listening at 0.0.0.0), and with no query or fragment. A
 * fragment is forbidden there (RFC 6749, 3.1.2), and a query could never
 * match: the code exchange names the redirect URI stripped of its query, the
 * token endpoint compares that with the one the authorize request named, and
 * refuses. Refused here it is one log line at start-up; refused there it is
 * a sign-in that fails every time, from one host only.
 */
function parseRedirectUriEntry(entry: string): URL | null {
  if (/[?#]/.test(entry)) {
    return null;
  }
  return parseRoutableHttpUrl(entry);
}

/**
 * The explicit redirect URI list, each entry parsed and normalized,
 * duplicates dropped, order kept. One entry `parseRedirectUriEntry` refuses
 * refuses the whole list (null), because a list with a hole in it is a
 * registration the operator meant to be different: half of it working would
 * hide the mistake behind a sign-in that fails only from one host. An empty
 * list (the variable holds only separators) is no list, and the caller falls
 * back to the public origin.
 */
function parseRedirectUriList(value: string): string[] | null {
  const redirectUris: string[] = [];
  for (const entry of splitRedirectUriList(value)) {
    const redirect = parseRedirectUriEntry(entry);
    if (!redirect) {
      return null;
    }
    const normalized = redirect.toString();
    if (!redirectUris.includes(normalized)) {
      redirectUris.push(normalized);
    }
  }
  return redirectUris;
}

/**
 * The first entry of `PLAYER_ONE_OIDC_REDIRECT_URI` that is not a usable
 * redirect URI, or null when every entry is, or there is no list. For the
 * half-set warning, which could not otherwise say which entry cost the
 * operator sign-in. The list splits on commas, so a comma inside a URI leaves
 * fragments here the operator never wrote; the warning says to write `%2C`.
 */
export function findRefusedPlayerOneOidcRedirectUri(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = readFirstEnvironmentValue(env, [PLAYER_ONE_OIDC_REDIRECT_URI_ENV])?.trim();
  if (!value) {
    return null;
  }
  return splitRedirectUriList(value).find((entry) => parseRedirectUriEntry(entry) === null) ?? null;
}

/** Narrows a list to the never-empty tuple the configuration carries. */
function isNonEmptyList<T>(list: T[]): list is [T, ...T[]] {
  return list.length > 0;
}

/**
 * The configured redirect URI a flow takes: the one whose origin is exactly
 * `origin` (the page's own, as `window.location.origin` spells it), else the
 * default, which is the first. `origin` is compared and nothing more, so a
 * value that matches no configured entry, a malformed one, or none at all
 * costs nothing but the default: the browser is only ever sent to an address
 * the operator configured and the auth server registered.
 */
export function selectPlayerOneOidcRedirectUri(
  redirectUris: readonly [string, ...string[]],
  origin: string | null | undefined,
): string {
  if (typeof origin === "string" && origin.length > 0) {
    for (const candidate of redirectUris) {
      if (new URL(candidate).origin === origin) {
        return candidate;
      }
    }
  }
  return redirectUris[0];
}

/** The page the browser lands on after a callback and after sign-out: `/login` under the redirect URI's origin, never a request's. */
export function playerOneOidcLoginUrl(redirectUri: string): string {
  return new URL(PLAYER_ONE_OIDC_LOGIN_PATH, new URL(redirectUri).origin).toString();
}

/**
 * Configured means issuer, client id and client secret are all set and at
 * least one redirect URI can be resolved: the explicit list, or the callback
 * path under the public origin the A2A rule resolves
 * (`resolvePublicOriginForSignIn`). Anything less is not configured, and the
 * password form stays; so is an explicit list with one unusable entry
 * (`parseRedirectUriList`). The issuer is kept exactly as given, trailing
 * slash included, because discovery is `<issuer>.well-known/...` and the auth
 * server compares the string.
 */
function resolvePlayerOneOidcBaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): Omit<PlayerOneOidcConfig, "clientSecret"> | null {
  const issuer = readFirstEnvironmentValue(env, [PLAYER_ONE_OIDC_ISSUER_ENV])?.trim();
  const clientId = readFirstEnvironmentValue(env, [PLAYER_ONE_OIDC_CLIENT_ID_ENV])?.trim();
  if (!issuer || !clientId || !parseHttpUrl(issuer)) {
    return null;
  }
  const explicitRedirects = readFirstEnvironmentValue(env, [PLAYER_ONE_OIDC_REDIRECT_URI_ENV])?.trim();
  const explicit = explicitRedirects ? parseRedirectUriList(explicitRedirects) : [];
  if (!explicit) {
    return null;
  }
  let redirectUris: readonly [string, ...string[]];
  if (isNonEmptyList(explicit)) {
    redirectUris = explicit;
  } else {
    const publicOrigin = resolvePublicOriginForSignIn(env);
    if (!publicOrigin) {
      return null;
    }
    redirectUris = [new URL(PLAYER_ONE_OIDC_CALLBACK_PATH, publicOrigin.origin).toString()];
  }
  const scopes = readFirstEnvironmentValue(env, [PLAYER_ONE_OIDC_SCOPES_ENV])?.trim() || DEFAULT_PLAYER_ONE_OIDC_SCOPES;
  return {
    issuer,
    clientId,
    redirectUris,
    scopes,
  };
}

export function resolvePlayerOneOidcConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: { clientSecret?: string | null },
): PlayerOneOidcConfig | null {
  const clientSecret =
    options?.clientSecret !== undefined
      ? (options.clientSecret ?? undefined)
      : readFirstEnvironmentValue(env, [PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]); // secret-scan-ok: env lookup
  if (!clientSecret?.trim()) {
    return null;
  }
  const base = resolvePlayerOneOidcBaseConfig(env);
  if (!base) {
    return null;
  }
  return {
    ...base,
    clientSecret, // secret-scan-ok: runtime config
  };
}

/**
 * Resolve Sign in with Player One configuration using the environment first
 * and falling back to the Vault-managed client secret when `PLAYER_ONE_OIDC_ISSUER`
 * and `PLAYER_ONE_OIDC_CLIENT_ID` are set.
 *
 * When the non-secret OIDC configuration is valid and the Vault is locked or
 * unreadable, returns a configured entry with an empty `clientSecret` so
 * platform sign-in stays enabled and degraded rather than falling back to
 * local password login.
 */
export async function resolvePlayerOneOidcConfigWithVault(
  env: NodeJS.ProcessEnv = process.env,
  options?: { useVault?: boolean; readClientSecret?: () => Promise<string | null> },
): Promise<PlayerOneOidcConfig | null> {
  const fromEnv = resolvePlayerOneOidcConfig(env);
  if (fromEnv) {
    return fromEnv;
  }
  const base = resolvePlayerOneOidcBaseConfig(env);
  if (!base) {
    return null;
  }
  const rawSecret = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]; // secret-scan-ok: env lookup
  const secretExplicitlyUnset = rawSecret !== undefined && rawSecret.trim().length === 0;
  const useVault =
    options?.useVault ??
    (!secretExplicitlyUnset && (env === process.env || hasVaultManagedOidcClientSecretFor(base.issuer, base.clientId)));
  if (!useVault) {
    return null;
  }
  if (options?.readClientSecret) {
    try {
      const vaultSecret = (await options.readClientSecret())?.trim();
      if (!vaultSecret) {
        return null;
      }
      return {
        ...base,
        clientSecret: vaultSecret, // secret-scan-ok: runtime config
      };
    } catch {
      return {
        ...base,
        clientSecret: "", // secret-scan-ok: deferred until vault unlocks
      };
    }
  }
  const lookup = await readManagedOidcClientSecretStatus(undefined, { issuer: base.issuer, clientId: base.clientId });
  if (lookup.status === "available") {
    return {
      ...base,
      clientSecret: lookup.secret, // secret-scan-ok: runtime config
    };
  }
  if (lookup.status === "vault-unavailable") {
    return {
      ...base,
      clientSecret: "", // secret-scan-ok: deferred until vault unlocks
    };
  }
  return null;
}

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
    oidc: resolvePlayerOneOidcConfig(env),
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

/** A password record as the roster file holds it: base64, with the parameters it was derived with. */
function storedPasswordHash(record: PasswordRecord): StoredPasswordHash {
  return {
    scheme: "scrypt",
    N: PASSWORD_SCRYPT_N,
    r: PASSWORD_SCRYPT_R,
    p: PASSWORD_SCRYPT_P,
    salt: record.salt.toString("base64"),
    hash: record.hash.toString("base64"), // secret-scan-ok: a derived key, never a password
  };
}

/**
 * The record back from the file, or null when it was not derived the way this
 * build derives one. Only the current parameters are honoured: a record with
 * weaker ones would be a cheaper hash than the one the API wrote, and stronger
 * ones could ask scrypt for more memory than a login may spend. A null here
 * does not drop the record: `restoreRoster` carries it and writes it back as
 * it was read (minus any field this build does not know), so a rollback from
 * a build that derives differently loses nobody.
 */
function passwordRecordFromStored(stored: StoredPasswordHash): PasswordRecord | null {
  if (stored.N !== PASSWORD_SCRYPT_N || stored.r !== PASSWORD_SCRYPT_R || stored.p !== PASSWORD_SCRYPT_P) {
    return null;
  }
  const salt = Buffer.from(stored.salt, "base64");
  const hash = Buffer.from(stored.hash, "base64");
  return salt.length === PASSWORD_SALT_BYTES && hash.length === PASSWORD_KEY_BYTES ? { salt, hash } : null;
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

/**
 * `app_role` as the platform states it. Absent means admin: the platform has
 * already admitted the person to this instance, and an instance with no role
 * set has nobody else to run it (open point in the plan, to be confirmed when
 * instances become applications at provisioning). Any role other than `admin`
 * is an ordinary user here, whatever the platform called it.
 */
export function platformRole(appRole: string | null | undefined): string {
  const role = appRole?.trim();
  if (!role) {
    return "admin";
  }
  return role === "admin" ? "admin" : "user";
}

/**
 * Pending sign-in records, oldest first, bounded in both time and number.
 *
 * Insertion order is the eviction order: a map keeps it, so capping the size
 * means dropping from the front. Expired records go first, so a cap is only
 * ever reached by live ones. Past it, when the records have owners, the owner
 * holding the most loses its oldest: a flood of starts from one address then
 * evicts that address's own flows, and the one flow of a person mid sign-in
 * behind another address stays. Without owners it is the oldest overall.
 * Expiry is checked on take as well as on put, because a record nobody
 * touches for ten minutes must not answer later.
 */
function createExpiringStore<T extends { createdAtMs: number }>(params: {
  ttlMs: number;
  max: number;
  now: () => number;
  /** Who a record belongs to, for the eviction order past the cap; null is one shared owner. */
  owner?: (record: T) => string | null;
}) {
  const records = new Map<string, T>();
  const ownerOf = (record: T): string | null => params.owner?.(record) ?? null;
  const evictOne = () => {
    // The owner with the most records; ties go to whoever reached that count
    // first in insertion order. One pass over at most `max` records, and only
    // past the cap.
    const counts = new Map<string | null, number>();
    let biggest: string | null = null;
    let biggestCount = 0;
    for (const record of records.values()) {
      const owner = ownerOf(record);
      const count = (counts.get(owner) ?? 0) + 1;
      counts.set(owner, count);
      if (count > biggestCount) {
        biggest = owner;
        biggestCount = count;
      }
    }
    for (const [key, record] of records) {
      if (ownerOf(record) === biggest) {
        records.delete(key);
        return;
      }
    }
  };
  const sweep = (nowMs: number) => {
    for (const [key, record] of records) {
      if (nowMs - record.createdAtMs > params.ttlMs) {
        records.delete(key);
      }
    }
    while (records.size > params.max) {
      evictOne();
    }
  };
  return {
    put(key: string, record: T): void {
      records.delete(key);
      records.set(key, record);
      sweep(params.now());
    },
    take(key: string): T | null {
      const record = records.get(key);
      records.delete(key);
      if (!record || params.now() - record.createdAtMs > params.ttlMs) {
        return null;
      }
      return record;
    },
    get size(): number {
      return records.size;
    },
  };
}

export class InMemoryPlayerOneAuthService implements PlayerOneAuthService {
  readonly gatewayUrl: string;
  readonly platformSignIn: boolean;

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
  /** The next queued write also writes the user roster. */
  private rosterWritePending = false;
  private rosterStoreBroken = false;
  /**
   * The roster file was there at boot and could not be read. It is never
   * written over: it may hold every user of the installation, and replacing it
   * with what this process knows would delete them. Changes then last until
   * the next restart, and the log says so.
   */
  private rosterStoreHeld = false;
  /** A user change was made while the file is held, so the file is behind this process. */
  private rosterHeldChanged = false;
  /**
   * Whether the seed user is in the roster file: loaded from it at boot, or
   * changed through the API since. Until then the environment's seed password
   * seeds it at every boot and nothing is written for it.
   */
  private seedUserSaved = false;
  /**
   * Saved users this process does not sign in, written back as they were read,
   * minus any field this build does not know (`loadAuthUsers` rebuilds each
   * record field by field). Every saved user when the platform signs people in
   * here (password login is off, and an instance that returns to passwords
   * should find its users and the seed password its operator set); a user
   * whose name the environment's seed user or an earlier record took (a
   * renamed seed must not delete the account it collides with); and a user
   * whose hash was derived with parameters this build does not use (a rollback
   * from a build that raised the cost must not delete every account). A boot
   * that clears the conflict brings the account back, but not its sessions:
   * this process does not hold the user, so `restoreSessions` refuses them.
   */
  private carriedRecords: AuthUserRecord[] = [];
  /**
   * Whether the platform file is written beside the session mirror. Off until
   * a platform-backed session exists or the file held one at boot, so a
   * password-only installation never grows an empty file.
   */
  private platformStoreInUse = false;
  /**
   * The platform session store (or Vault backing it) could not be read at boot.
   * Persisted session stores and Vault items are held intact instead of being
   * overwritten until recovery succeeds after Vault unlocks.
   */
  private platformSessionStoreHeld = false;
  private platformSessionStoreHeldWarned = false;
  /** Legacy plaintext platform session tokens still need to be written into Vault custody. */
  private platformSessionMigrationPending = false;
  /** Platform session Vault sync/pruning failed (for example while Vault was locked) and should retry on unlock. */
  private platformSessionPrunePending = false;
  private platformOutageLogged = false;
  private readonly platformSessionEndedListeners = new Set<PlatformSessionEndedListener>();
  private readonly deviceAccessEndedListeners = new Set<DeviceAccessEndedListener>();
  /** When a user's sign-ins last ended on purpose in this process, and the ending itself (`whenAccessEnded`). */
  private readonly userSignInEndings = new Map<string, { atMs: number; done: Promise<boolean> }>();
  private readonly oidcFlows;
  private readonly oidcCompletions;
  private readonly oidcReauths;

  private constructor(params: {
    gatewayUrl: string;
    tokenLifetimeMs: number;
    now: () => number;
    deviceBootstrapBaseDir?: string;
    bootstrapIssuer: PlayerOneAuthBootstrapIssuer;
    dummyPassword: PasswordRecord; // secret-scan-ok: type only
    platformSignIn: boolean;
  }) {
    this.gatewayUrl = params.gatewayUrl;
    this.tokenLifetimeMs = params.tokenLifetimeMs;
    this.now = params.now;
    this.deviceBootstrapBaseDir = params.deviceBootstrapBaseDir;
    this.bootstrapIssuer = params.bootstrapIssuer;
    this.dummyPassword = params.dummyPassword; // secret-scan-ok: generated comparison record
    this.platformSignIn = params.platformSignIn;
    this.oidcFlows = createExpiringStore<PlayerOneOidcFlow>({
      ttlMs: PLAYER_ONE_OIDC_FLOW_TTL_MS,
      max: PLAYER_ONE_OIDC_PENDING_MAX,
      now: params.now,
      owner: (flow) => flow.client,
    });
    this.oidcCompletions = createExpiringStore<PlayerOneOidcCompletion>({
      ttlMs: PLAYER_ONE_OIDC_COMPLETION_TTL_MS,
      max: PLAYER_ONE_OIDC_PENDING_MAX,
      now: params.now,
    });
    this.oidcReauths = createExpiringStore<PlayerOneOidcReauth>({
      ttlMs: PLAYER_ONE_OIDC_COMPLETION_TTL_MS,
      max: PLAYER_ONE_OIDC_PENDING_MAX,
      now: params.now,
    });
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
    const platformSignIn =
      options.platformSignIn ??
      (environment.oidc !== null ||
        (options.env === undefined && (await resolvePlayerOneOidcConfigWithVault(process.env)) !== null));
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
      platformSignIn,
    });

    await service.restoreRoster({
      username: options.seedUsername ?? environment.seedUsername,
      password: options.seedPassword ?? environment.seedPassword, // secret-scan-ok: runtime config
    });

    // After the roster, never before it: a stored session names a user id, and
    // a session whose user this process does not hold is refused.
    await service.restoreSessions();

    return service;
  }

  async validateCredentials(username: string, password: string): Promise<PlayerOneAuthUser | null> {
    const stored = this.findStoredUserByUsername(username);
    const checked = stored?.password ?? null; // secret-scan-ok: runtime comparison
    // A platform user has no record to compare against and is answered null,
    // after the same dummy comparison an unknown name gets: the timing says
    // nothing about which of the two it was.
    const matches = await passwordMatches(password, checked ?? this.dummyPassword); // secret-scan-ok: runtime comparison
    // The hash takes a moment, and the account may have changed in it: the answer is about the account as it is now.
    const stands = stored !== null && checked !== null && stored.password === checked && this.users.has(stored.id);
    return stands && matches ? publicUser(stored) : null;
  }

  canVerifyPassword(userId: string): boolean {
    return this.users.get(userId)?.password != null;
  }

  upsertPlatformUser(claims: PlayerOnePlatformClaims): PlayerOneAuthUser | null {
    const id = typeof claims.sub === "string" ? claims.sub.trim() : "";
    if (!id) {
      return null;
    }
    const existing = this.users.get(id);
    if (existing?.password) {
      // The subject names a password account. The platform is trusted, but
      // the roster is not rewritten under an account it did not create.
      return null;
    }
    return publicUser(
      this.rosterPlatformUser({
        id,
        username: claims.email?.trim() || claims.name?.trim() || id,
        role: platformRole(claims.appRole),
        createdAt: existing?.createdAt ?? new Date(this.now()).toISOString(),
      }),
    );
  }

  /**
   * Put a platform user in the roster, or bring an entry up to date. The
   * username is the person's email when the platform gave one; a name another
   * account already holds falls back to the subject rather than taking the
   * other account's name away.
   */
  private rosterPlatformUser(user: PlatformSessionUser): StoredUser {
    const existing = this.users.get(user.id);
    let username = user.username;
    const holder = this.userIdsByUsername.get(normalizeUsername(username));
    if (holder && holder !== user.id) {
      username = user.id;
    }
    if (existing) {
      this.userIdsByUsername.delete(normalizeUsername(existing.username));
      existing.username = username;
      existing.role = user.role;
      this.userIdsByUsername.set(normalizeUsername(username), existing.id);
      return existing;
    }
    const stored: StoredUser = {
      id: user.id,
      username,
      password: null,
      role: user.role,
      createdAt: user.createdAt,
      isSeedUser: false,
    };
    this.users.set(stored.id, stored);
    this.userIdsByUsername.set(normalizeUsername(username), stored.id);
    return stored;
  }

  async login(username: string, password: string, deviceId?: string | null): Promise<PlayerOneAuthSession | null> {
    const user = await this.validateCredentials(username, password);
    if (!user) {
      return null;
    }
    return { token: this.generateToken(user, deviceId), user }; // secret-scan-ok: generated session token
  }

  generateToken(
    user: PlayerOneAuthUser,
    deviceId?: string | null,
    options?: { platform?: PlatformSessionTokens },
  ): string {
    const stored = this.users.get(user.id);
    if (!stored) {
      throw new Error("Cannot issue a token for an unknown user");
    }
    const platform: PlatformSessionState | null = options?.platform
      ? {
          refreshToken: options.platform.refreshToken, // secret-scan-ok: platform credential carried onto the session record
          idToken: options.platform.idToken, // secret-scan-ok: platform credential carried onto the session record
          accessTokenExpiresAtMs: options.platform.accessTokenExpiresAtMs,
          confirmedAtMs: this.now(),
          refusedAtMs: null,
        }
      : null;
    return this.mintToken(stored, deviceId, platform);
  }

  private mintToken(
    stored: StoredUser,
    deviceId: string | null | undefined,
    platform: PlatformSessionState | null,
  ): string {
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

    if (platform) {
      this.platformStoreInUse = true;
    }
    this.tokens.set(digest, {
      user: stored,
      expiresAtMs: this.now() + this.tokenLifetimeMs,
      deviceId: normalizedDeviceId,
      platform,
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
    this.removeTokenDigest(digest); // secret-scan-ok: runtime token revocation
    // The same platform object, not a copy: see TokenRecord.platform.
    return { token: this.mintToken(record.user, record.deviceId, record.platform), user }; // secret-scan-ok: generated session token
  }

  validateToken(token: string): PlayerOneAuthUser | null {
    const record = this.validTokenRecord(hashSessionToken(token));
    return record ? publicUser(record.user) : null;
  }

  getPlatformSession(token: string): PlatformSessionTokens | null {
    const record = this.validTokenRecord(hashSessionToken(token));
    if (!record?.platform) {
      return null;
    }
    return {
      refreshToken: record.platform.refreshToken, // secret-scan-ok: platform credential handed to sign-out
      idToken: record.platform.idToken, // secret-scan-ok: platform credential handed to sign-out
      accessTokenExpiresAtMs: record.platform.accessTokenExpiresAtMs,
    };
  }

  onPlatformSessionEnded(listener: PlatformSessionEndedListener): () => void {
    this.platformSessionEndedListeners.add(listener);
    return () => {
      this.platformSessionEndedListeners.delete(listener);
    };
  }

  onDeviceAccessEnded(listener: DeviceAccessEndedListener): () => void {
    this.deviceAccessEndedListeners.add(listener);
    return () => {
      this.deviceAccessEndedListeners.delete(listener);
    };
  }

  async signOut(token: string): Promise<void> {
    const digest = hashSessionToken(token);
    const record = this.tokens.get(digest);
    this.removeTokenDigest(digest); // secret-scan-ok: runtime token revocation
    if (record?.deviceId) {
      await this.tellDeviceAccessEnded({
        userId: record.user.id,
        reason: "signed_out",
        deviceIds: [record.deviceId],
        keptDeviceId: null,
      });
    }
  }

  async signOutOtherDevices(token: string): Promise<SignOutOtherDevicesResult> {
    const record = this.validTokenRecord(hashSessionToken(token));
    if (!record) {
      return "invalid_session";
    }
    this.endUserSignIns(record.user.id, "signed_out_other_devices", token);
    if (this.sessionStoreBroken) {
      this.persistSessions();
    }
    await this.whenSessionsPersisted();
    const ended = await this.whenAccessEnded(record.user.id);
    if (this.sessionStoreBroken || this.platformSessionStoreHeld || !ended) {
      return "incomplete";
    }
    return "ok";
  }

  async whenAccessEnded(userId: string): Promise<boolean> {
    return (await this.userSignInEndings.get(userId)?.done) ?? true;
  }

  /**
   * End everything a user is signed in with. The moment is noted and each sweep takes its place in its store's queue
   * before anything is awaited, so a token asked for on an earlier authority is either swept or refused.
   */
  private endUserSignIns(
    userId: string,
    reason: "signed_out_other_devices" | "password_changed" | "user_deleted",
    keepSession?: string,
  ): void {
    const keptDigest = keepSession ? hashSessionToken(keepSession) : null;
    const keptRecord = keptDigest ? this.tokens.get(keptDigest) : undefined;
    const kept = keptRecord?.user.id === userId ? keptRecord : undefined;
    const keptDeviceId = kept?.deviceId ?? null;
    const deviceIds = new Set<string>();
    for (const [digest, record] of this.tokens) {
      if (record.user.id !== userId || record === kept) {
        continue;
      }
      if (record.deviceId) {
        deviceIds.add(record.deviceId);
      }
      if (reason === "user_deleted") {
        this.endSession(digest, record, reason);
      } else {
        this.removeTokenDigest(digest);
      }
    }
    const baseDir = this.deviceBootstrapBaseDir;
    const renewalKeepDeviceId = reason === "signed_out_other_devices" ? null : keptDeviceId;
    const sweeps = Promise.allSettled([
      removeDeviceCodesForUser({ userId, baseDir, now: this.now }),
      revokeDeviceBootstrapTokensForUser(userId, baseDir),
      revokeCompanionKeysForUser({ userId, keepDeviceId: renewalKeepDeviceId, baseDir }).then((held) => {
        for (const deviceId of held) {
          deviceIds.add(deviceId);
        }
      }),
    ]);
    const finish = async (): Promise<boolean> => {
      const failed = (await sweeps).filter((result) => result.status === "rejected");
      for (const result of failed) {
        logWarn(`player-one-auth: ending user ${userId}'s sign-ins failed: ${describeError(result.reason)}`);
      }
      const told = await this.tellDeviceAccessEnded({
        userId,
        reason,
        deviceIds: [...deviceIds],
        keptDeviceId,
        singleUser:
          !this.platformSignIn && this.users.size <= 1 && !this.rosterStoreHeld && this.carriedRecords.length === 0,
      });
      return told && failed.length === 0;
    };
    this.userSignInEndings.set(userId, { atMs: this.now(), done: finish() });
  }

  /** Every listener hears it, whatever another one does; false when one of them failed. */
  private async tellDeviceAccessEnded(event: DeviceAccessEndedEvent): Promise<boolean> {
    let ok = true;
    for (const listener of this.deviceAccessEndedListeners) {
      try {
        await listener(event);
      } catch (error) {
        ok = false;
        logWarn(`player-one-auth: ending device access failed (${event.reason}): ${describeError(error)}`);
      }
    }
    return ok;
  }

  /** Whether this user is here and nothing ended their sign-ins since the given moment. */
  private signInStands(userId: string, grantedAtMs: number | undefined): boolean {
    const endedAtMs = this.userSignInEndings.get(userId)?.atMs;
    return this.users.has(userId) && (grantedAtMs === undefined || endedAtMs === undefined || endedAtMs < grantedAtMs);
  }

  startPlatformSessionRefresh(params: {
    refresh: PlatformSessionRefresher;
    intervalMs?: number;
    concurrency?: number;
    refreshAheadMs?: number;
  }): PlatformSessionRefreshLoop {
    const concurrency = Math.max(1, Math.floor(params.concurrency ?? PLAYER_ONE_PLATFORM_REFRESH_CONCURRENCY));
    const refreshAheadMs = params.refreshAheadMs ?? PLAYER_ONE_PLATFORM_REFRESH_AHEAD_MS;
    let inFlight: Promise<void> | null = null;
    // One pass at a time: a tick that outlives the interval, because the
    // platform is slow, must not be joined by the next one refreshing the
    // same sessions with the same refresh tokens.
    const tick = (): Promise<void> => {
      if (!inFlight) {
        inFlight = this.refreshPlatformSessions({ refresh: params.refresh, concurrency, refreshAheadMs })
          .catch((error: unknown) => {
            logWarn(`player-one-auth: platform session refresh pass failed: ${describeError(error)}`);
          })
          .finally(() => {
            inFlight = null;
          });
      }
      return inFlight;
    };
    // A job on the gateway's maintenance scheduler (#13), never in the same
    // tick as another maintenance job. It cannot be paused: a paused refresh
    // would end every platform session at its hour's grace. A pass can wait
    // behind another job, which `PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS` allows for.
    const slot = platformSessionRefreshSlot();
    slot.unregister?.();
    const unregister = registerMaintenanceJob({
      name: PLATFORM_SESSION_REFRESH_JOB,
      label: "Sign-in session refresh",
      description:
        "Renews each Player One sign-in with the platform before it lapses, so people who signed in stay signed in.",
      pausable: false,
      intervalMs: params.intervalMs ?? PLAYER_ONE_PLATFORM_REFRESH_INTERVAL_MS,
      run: () => tick(),
    });
    slot.unregister = unregister;
    return {
      stop: () => {
        unregister();
        if (slot.unregister === unregister) {
          slot.unregister = null;
        }
      },
      tick,
    };
  }

  storeOidcFlow(state: string, flow: PlayerOneOidcFlow): void {
    this.oidcFlows.put(state, flow);
  }

  takeOidcFlow(state: string): PlayerOneOidcFlow | null {
    return this.oidcFlows.take(state);
  }

  storeOidcCompletion(code: string, completion: PlayerOneOidcCompletion): void {
    this.oidcCompletions.put(code, completion);
  }

  takeOidcCompletion(code: string): PlayerOneOidcCompletion | null {
    return this.oidcCompletions.take(code);
  }

  storeOidcReauth(code: string, reauth: PlayerOneOidcReauth): void {
    this.oidcReauths.put(code, reauth);
  }

  takeOidcReauth(code: string): PlayerOneOidcReauth | null {
    return this.oidcReauths.take(code);
  }

  /**
   * One pass of the refresh loop. Every platform-backed session is first put
   * through the validity rule, so a lapsed one ends now rather than when the
   * browser next asks; the survivors that the platform has not refused are
   * refreshed when due. Due is either the access token lapsing within
   * `refreshAheadMs`, or the hour since the last confirmation running out
   * within `PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS`: the platform decides how
   * long its access tokens live, and a healthy session must not end by the
   * hour rule for want of a refresh nobody asked for while an access token
   * that outlives the hour still stood.
   */
  private async refreshPlatformSessions(params: {
    refresh: PlatformSessionRefresher;
    concurrency: number;
    refreshAheadMs: number;
  }): Promise<void> {
    const now = this.now();
    const due: Array<{ digest: string; record: TokenRecord }> = [];
    // Deleting a lapsed entry mid-iteration is safe on a Map: entries not yet
    // visited are still visited, and the deleted one is simply gone.
    for (const [digest, record] of this.tokens) {
      if (!record.platform || !this.validTokenRecord(digest)) {
        continue;
      }
      if (record.platform.refusedAtMs !== null) {
        continue;
      }
      const accessTokenDue = record.platform.accessTokenExpiresAtMs - now <= params.refreshAheadMs;
      const confirmationDue =
        record.platform.confirmedAtMs + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS - now <=
        PLAYER_ONE_PLATFORM_CONFIRM_AHEAD_MS;
      if (!accessTokenDue && !confirmationDue) {
        continue;
      }
      due.push({ digest, record });
    }
    if (due.length === 0) {
      return;
    }
    let next = 0;
    const workers = Array.from({ length: Math.min(params.concurrency, due.length) }, async () => {
      while (next < due.length) {
        const item = due[next];
        next += 1;
        await this.refreshPlatformSession(item.record, params.refresh);
      }
    });
    await Promise.all(workers);
  }

  private async refreshPlatformSession(record: TokenRecord, refresh: PlatformSessionRefresher): Promise<void> {
    const platform = record.platform;
    if (!platform) {
      return;
    }
    if (!platform.refreshToken) {
      // Nothing to present: the platform issued no refresh token, so this
      // session cannot be confirmed again and ends by the validity rule.
      platform.refusedAtMs = this.now();
      logWarn(
        `player-one-auth: platform session for user ${record.user.id} has no refresh token, it ends within the hour`,
      );
      this.persistSessions();
      return;
    }
    let outcome: PlatformRefreshOutcome;
    try {
      outcome = await refresh(platform.refreshToken);
    } catch (error) {
      outcome = { ok: false, refused: false, message: describeError(error) };
    }
    if (outcome.ok) {
      // Rolled on every refresh: the old token is dead at the platform the
      // moment the new one is issued, so the new one replaces it at once. The
      // record itself may have been rotated or ended meanwhile; the platform
      // object is shared with any successor, and an ended session simply
      // holds tokens nobody will present.
      if (outcome.tokens.refreshToken) {
        platform.refreshToken = outcome.tokens.refreshToken; // secret-scan-ok: rolled platform credential
      }
      if (outcome.tokens.idToken) {
        platform.idToken = outcome.tokens.idToken; // secret-scan-ok: rolled platform credential
      }
      platform.accessTokenExpiresAtMs = outcome.tokens.accessTokenExpiresAtMs;
      platform.confirmedAtMs = this.now();
      this.platformOutageLogged = false;
      this.persistSessions();
      return;
    }
    if (outcome.refused) {
      platform.refusedAtMs = this.now();
      logInfo(
        `player-one-auth: platform refused to confirm the session of user ${record.user.id} (${outcome.code}); it ends within the hour`,
      );
      this.persistSessions();
      return;
    }
    // An outage, not an answer: the record is left as it is and the next tick
    // tries again. Said once per outage, because the loop runs every minute.
    if (!this.platformOutageLogged) {
      this.platformOutageLogged = true;
      logWarn(`player-one-auth: platform session refresh failed, will retry: ${outcome.message}`);
    }
  }

  revokeToken(token: string): boolean {
    return this.removeTokenDigest(hashSessionToken(token)); // secret-scan-ok: runtime token revocation
  }

  revokeDevice(deviceId: string): boolean {
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (!normalizedDeviceId) {
      return false;
    }
    let removed = false;
    const digest = this.deviceTokens.get(normalizedDeviceId); // secret-scan-ok: in-memory lookup
    if (digest) {
      removed = this.removeTokenDigest(digest); // secret-scan-ok: runtime token revocation
    }
    // Sweep the token map too so no session bound to this deviceId can survive
    // even if a map entry was out of sync with deviceTokens.
    for (const [candidateDigest, record] of this.tokens) {
      if (record.deviceId === normalizedDeviceId) {
        removed = this.removeTokenDigest(candidateDigest) || removed;
      }
    }
    return removed;
  }

  revokeByDeviceId(deviceId: string): boolean {
    return this.revokeDevice(deviceId);
  }

  async isDeviceRevoked(deviceId: string): Promise<boolean> {
    return await isDeviceRevoked(deviceId, this.deviceBootstrapBaseDir);
  }

  private bootDeviceRevokedChecker(): (deviceId: string) => Promise<boolean> {
    let failed = false;
    return async (deviceId) => {
      if (failed) {
        return true;
      }
      try {
        return await this.isDeviceRevoked(deviceId);
      } catch (error) {
        failed = true;
        logWarn(`player-one-auth: devices/revoked.json could not be read: ${describeError(error)}`);
        if (!this.deviceBootstrapBaseDir) {
          markStartupDegraded({ code: "CREDENTIAL_UNRESOLVED", message: "devices/revoked.json could not be read" });
        }
        return true;
      }
    };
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

  async whenUsersPersisted(): Promise<boolean> {
    await this.sessionWrites;
    // Read as the write that carried the caller's change settles. A later
    // change has its own write, still in flight, and that write takes the
    // whole roster, so it can only add to what this answer covers.
    return !this.rosterStoreBroken && !this.rosterHeldChanged;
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
    // Refused here as well as at the route: a user the roster file cannot
    // bring back would be lost at the next restart, which is the bug the file
    // exists to end.
    if (!isAcceptableAuthUsername(username) || !isAcceptableAuthRole(role)) {
      return null;
    }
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
    this.persistRoster();
    await this.whenSessionsPersisted();
    return publicUser(user);
  }

  async updateUser(
    id: string,
    changes: { password?: string | null; role?: string | null },
    options: { keepSession?: string } = {},
  ): Promise<PlayerOneAuthUser | null> {
    const user = this.users.get(id);
    if (!user) {
      return null;
    }
    const requestedRole = typeof changes.role === "string" && changes.role.length > 0 ? changes.role : null;
    const password = typeof changes.password === "string" && changes.password.length > 0 ? changes.password : null; // secret-scan-ok: authenticated request input
    if (requestedRole !== null && !isAcceptableAuthRole(requestedRole)) {
      return null;
    }
    // The seed user stays an administrator: it is the operator's way back in,
    // and a demotion saved to the roster would otherwise outlive every
    // restart with nobody left who may undo it.
    if (user.isSeedUser && requestedRole !== null && requestedRole !== SEED_USER_ROLE) {
      return null;
    }
    // A platform user has no password and is never given one. With one it
    // would be written to the roster as a password account, and from the next
    // boot the platform could no longer sign that person in.
    if (user.password === null && password !== null) {
      return null;
    }
    const role = requestedRole !== null && requestedRole !== user.role ? requestedRole : null;
    let changed = false;
    if (password !== null) {
      user.password = await createPasswordRecord(password);
      this.endUserSignIns(user.id, "password_changed", options.keepSession);
      changed = true;
    }
    if (role !== null) {
      user.role = role;
      changed = true;
    }
    if (changed) {
      // The seed user is written from its first change on, and the saved
      // record wins over the environment from then (the convention Grafana
      // uses for its admin password): a password changed through the API no
      // longer reverts at the next restart.
      if (user.isSeedUser) {
        this.seedUserSaved = true;
      }
      this.persistRoster();
      await this.whenSessionsPersisted();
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
    this.persistRoster();
    // A session record holds the user it was issued for, so dropping the
    // roster entry alone used to leave the deleted account signed in until its
    // token expired. The store already refuses a session whose user is gone
    // when it loads one, and a restart must not be the only thing that ends an
    // account.
    this.endUserSignIns(id, "user_deleted");
    return true;
  }

  async issueBootstrapToken(
    role: GatewayRole = DEFAULT_PLAYER_ONE_AUTH_BOOTSTRAP_ROLE,
    deviceId?: string,
    person?: { userId: string; grantedAtMs?: number; signInMethod?: DeviceSignInMethod },
  ): Promise<string | null> {
    const profile = PLAYER_ONE_AUTH_BOOTSTRAP_PROFILES[role];
    if (!profile || (person && !this.signInStands(person.userId, person.grantedAtMs))) {
      return null;
    }
    try {
      const issued = await this.bootstrapIssuer({
        baseDir: this.deviceBootstrapBaseDir,
        roles: profile.roles,
        scopes: profile.scopes,
        ...(deviceId ? { deviceId } : {}),
        ...(person ? { userId: person.userId } : {}),
        ...(person?.signInMethod ? { signInMethod: person.signInMethod } : {}),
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

  async redeemDeviceCode(params: {
    code: string;
    codeVerifier: string;
    deviceId?: string | null;
    deviceName?: string | null;
  }): Promise<DeviceCodeRedeemResult> {
    try {
      return await redeemDeviceCode({
        baseDir: this.deviceBootstrapBaseDir,
        now: this.now,
        code: params.code,
        codeVerifier: params.codeVerifier,
        deviceId: params.deviceId ?? null,
        deviceName: params.deviceName ?? null,
      });
    } catch {
      // A store that cannot be read or written must not hand out tokens.
      return { ok: false, reason: "code_invalid" };
    }
  }

  async deviceCodeStatus(params: { code: string; userId: string }): Promise<DeviceCodeStatus> {
    try {
      return await deviceCodeStatus({ baseDir: this.deviceBootstrapBaseDir, now: this.now, ...params });
    } catch {
      return { state: "gone" };
    }
  }

  async decideDeviceCode(params: { code: string; userId: string; approve: boolean }): Promise<DeviceCodeClaim | null> {
    try {
      return await decideDeviceCode({ baseDir: this.deviceBootstrapBaseDir, now: this.now, ...params });
    } catch {
      return null;
    }
  }

  async withdrawDeviceCode(params: { code: string; userId: string }): Promise<boolean> {
    try {
      return await withdrawDeviceCode({ baseDir: this.deviceBootstrapBaseDir, now: this.now, ...params });
    } catch {
      return false;
    }
  }

  /**
   * The companion key store shares this service's bootstrap base directory, so
   * a renewal key, the bootstrap tokens it mints and the device codes that
   * started the sign-in all live in the same `devices/` folder and are wiped
   * together when an instance is reset.
   */
  async issueCompanionKey(params: {
    userId: string;
    deviceId: string;
    deviceBound?: boolean;
    signInMethod?: DeviceSignInMethod;
    grantedAtMs?: number;
  }): Promise<string | null> {
    const user = this.users.get(params.userId);
    const deviceId = normalizeDeviceId(params.deviceId);
    if (!user || !deviceId || !this.signInStands(user.id, params.grantedAtMs)) {
      return null;
    }
    try {
      return await issueCompanionKey({
        userId: user.id,
        deviceId,
        ...(params.deviceBound ? { deviceBound: true } : {}),
        ...(params.signInMethod ? { signInMethod: params.signInMethod } : {}),
        baseDir: this.deviceBootstrapBaseDir,
        now: this.now,
      });
    } catch {
      // A store that cannot be written hands back no authority at all.
      return null;
    }
  }

  async redeemCompanionKey(key: string): Promise<PlayerOneAuthCompanionKeyHolder | null> {
    const presentedAtMs = this.now();
    try {
      const found = await lookupCompanionKey(key, this.deviceBootstrapBaseDir, this.now);
      if (!found) {
        return null;
      }
      // A key outlives the user record it names, so the roster decides: a
      // deleted user's companion must not keep renewing itself.
      const user = this.users.get(found.userId);
      if (!user) {
        return null;
      }
      return {
        user: publicUser(user),
        deviceId: found.deviceId,
        ...(found.deviceBound ? { boundDeviceId: found.deviceId } : {}),
        signInMethod: found.signInMethod ?? "unknown",
        presentedAtMs,
      };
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
    const lapsed = this.lapseReason(record, this.now());
    if (lapsed) {
      this.endSession(digest, record, lapsed);
      return null;
    }
    return record;
  }

  /**
   * The validity rule. A session stands while its 24-hour cap has not passed
   * and, when it is platform-backed, while the platform confirmed it within
   * the last hour. The second clause is what makes a refused refresh, or a
   * platform that cannot be reached, end the session without a restart.
   */
  private lapseReason(record: TokenRecord, nowMs: number): PlatformSessionEndReason | null {
    if (nowMs > record.expiresAtMs) {
      return "expired";
    }
    if (record.platform && nowMs > record.platform.confirmedAtMs + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS) {
      return "unconfirmed";
    }
    return null;
  }

  /**
   * End a session the person did not end themselves. The record goes the way
   * every other removal goes, and a platform-backed one also tells the
   * listeners, because the browser behind it still holds a device token that
   * would otherwise keep its connection alive. Sign-out, a changed password and
   * a removed account end the device's access too, for every kind of session
   * (`onDeviceAccessEnded`); an admin's revocation takes the pairing itself.
   */
  private endSession(digest: string, record: TokenRecord, reason: PlatformSessionEndReason): void {
    this.removeTokenDigest(digest);
    if (!record.platform) {
      return;
    }
    const event: PlatformSessionEndedEvent = { deviceId: record.deviceId, userId: record.user.id, reason };
    for (const listener of this.platformSessionEndedListeners) {
      // A listener runs inside a synchronous read (`validateToken`), so it is
      // kept from throwing into it, and its promise from rejecting unheard.
      try {
        const result = listener(event);
        if (result && typeof result.catch === "function") {
          result.catch((error: unknown) => {
            logWarn(`player-one-auth: platform session ended listener failed: ${describeError(error)}`);
          });
        }
      } catch (error) {
        logWarn(`player-one-auth: platform session ended listener failed: ${describeError(error)}`);
      }
    }
  }

  private cleanupExpiredTokens(): void {
    const now = this.now();
    for (const [digest, record] of this.tokens) {
      const lapsed = this.lapseReason(record, now);
      if (lapsed) {
        this.endSession(digest, record, lapsed);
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
   * Put a password user in the roster maps. Being the seed user follows from
   * the id and nothing else (the file holds no flag for it), and so does its
   * role: whatever a saved seed record says, the seed user boots as an
   * administrator.
   */
  private rosterPasswordUser(record: Omit<StoredUser, "isSeedUser">): void {
    const isSeedUser = record.id === SEED_USER_ID;
    const user: StoredUser = {
      id: record.id,
      username: record.username,
      password: record.password, // secret-scan-ok: a derived key, never a password
      role: isSeedUser ? SEED_USER_ROLE : record.role,
      createdAt: record.createdAt,
      isSeedUser,
    };
    this.users.set(user.id, user);
    this.userIdsByUsername.set(normalizeUsername(user.username), user.id);
  }

  /**
   * Bring back the password users the last process left
   * (`devices/auth-users.json`), and the seed user.
   *
   * The seed rule is the one Grafana uses for its admin password: the
   * environment seeds the seed user only while the file holds no seed record
   * this build can use, and once it is changed through the API the saved
   * record wins at every boot, its username as well as its password. So an
   * operator who rotates the environment's password on an install that never
   * changed it gets the new one, and a password changed in the app no longer
   * reverts at the next restart. The seed user goes in first, so it keeps its
   * name against any saved user.
   *
   * When the platform signs people in, no password user signs in at all:
   * password login is off, so every saved record is carried, the seed user's
   * included, and the sessions those users signed in with while the instance
   * used passwords are refused, since this process does not hold their user.
   *
   * A missing file starts with the seed user, as every boot did before the
   * file existed. One that cannot be read is logged, signs nobody in but the
   * environment's seed user, and is held: never written over, because it may
   * hold every user of the installation. A malformed record, or a second
   * record for an id, is left out and counted, and the next change to the
   * roster drops it from the file. A well-formed record this process cannot
   * sign in (a name already taken, a hash derived with other scrypt
   * parameters) is counted and carried (`carriedRecords`): it stays in the
   * file and comes back at a boot where the conflict is gone. None of it can
   * stop the gateway coming up.
   */
  private async restoreRoster(seed: { username: string; password: string }): Promise<void> {
    let loaded: LoadedAuthUsers;
    try {
      loaded = await loadAuthUsers(this.deviceBootstrapBaseDir);
    } catch (error) {
      loaded = { status: "unreadable", reason: describeError(error) };
    }
    if (loaded.status === "unreadable") {
      this.rosterStoreHeld = true;
      logWarn(
        `player-one-auth: user roster could not be read (${loaded.reason}); only the seed user from the environment can sign in, and the file is left as it is, so user changes made before it is repaired or removed last only until the next restart`,
      );
    }
    let refused = loaded.status === "loaded" ? loaded.refused : 0;
    let kept = 0;
    // One record per id, the first: a second is a hand edit, and carrying it
    // would put two claims on one account in every later file.
    const saved: AuthUserRecord[] = [];
    const savedIds = new Set<string>();
    for (const record of loaded.status === "loaded" ? loaded.users : []) {
      if (savedIds.has(record.id)) {
        refused += 1;
        continue;
      }
      savedIds.add(record.id);
      saved.push(record);
    }

    let restored = 0;
    if (this.platformSignIn) {
      // No password user when the platform signs people in: password login
      // is off, and an account nobody can sign in to would still be an
      // account. Signed in from the file, a user made while the instance used
      // passwords would keep their old session and could refresh it for good,
      // with no platform behind it, and would hold the name their platform
      // account should get. Carried, they come back when passwords do.
      this.carriedRecords.push(...saved);
    } else {
      const savedSeed = saved.find((record) => record.id === SEED_USER_ID) ?? null;
      const savedSeedPassword = savedSeed ? passwordRecordFromStored(savedSeed.password) : null; // secret-scan-ok: a derived key read back, never a password
      if (savedSeed && savedSeedPassword) {
        this.rosterPasswordUser({ ...savedSeed, password: savedSeedPassword }); // secret-scan-ok: a derived key read back, never a password
        this.seedUserSaved = true;
        if (seed.username.length > 0 && normalizeUsername(seed.username) !== normalizeUsername(savedSeed.username)) {
          // The saved record's name wins, as its password does. Said at every
          // boot it applies, with neither name: an operator who renamed the
          // seed user in the environment learns why the name did not move.
          logInfo(
            "player-one-auth: the saved seed user keeps the username it was saved with, not the environment's; removing the seed-user entry from the user roster and restarting applies the environment's username and password",
          );
        }
      } else {
        if (savedSeed) {
          // A hash this build does not derive: the environment's seed user
          // signs in meanwhile, and the saved one waits in the file for a
          // build that does.
          this.carriedRecords.push(savedSeed);
          kept += 1;
        }
        if (seed.username.length > 0 && seed.password.length > 0) {
          this.rosterPasswordUser({
            id: SEED_USER_ID,
            username: seed.username,
            password: await createPasswordRecord(seed.password), // secret-scan-ok: runtime config
            role: SEED_USER_ROLE,
            createdAt: new Date(this.now()).toISOString(),
          });
        }
      }

      for (const record of saved) {
        if (record.id === SEED_USER_ID) {
          continue;
        }
        const password = passwordRecordFromStored(record.password); // secret-scan-ok: a derived key read back, never a password
        if (!password || this.userIdsByUsername.has(normalizeUsername(record.username))) {
          this.carriedRecords.push(record);
          kept += 1;
          continue;
        }
        this.rosterPasswordUser({ ...record, password });
        restored += 1;
      }
    }

    // Counts and no ids: what the file names is not this process's to echo
    // into the log.
    if (refused > 0 || kept > 0) {
      logWarn(
        `player-one-auth: user roster restored ${restored} users; refused ${refused} records as malformed or repeated, which the next change to the roster leaves out of the file; kept ${kept} records that cannot sign in here, because another user holds the name or the password hash uses other parameters, which stay in the file`,
      );
    }
    if (this.platformSignIn) {
      if (saved.length > 0) {
        logInfo(
          `player-one-auth: platform sign-in is on, so the ${saved.length} password users in the user roster stay in the file and none of them signs in`,
        );
      }
    } else if (refused === 0 && kept === 0 && loaded.status === "loaded") {
      logInfo(
        `player-one-auth: user roster restored ${restored} users${this.seedUserSaved ? " and the saved seed user" : ""}`,
      );
    }
  }

  /**
   * Bring back the sessions the last process left, minus the ones nobody may
   * have: expired records are dropped by the load, and a record naming a user
   * this process does not hold is dropped here. Password users come back from
   * the roster file and platform users from the platform file, so that is a
   * user deleted, a roster that could not be read, a carried record (every
   * password user while the platform signs people in, or one whose name or
   * hash this build cannot sign in), or a file edited by hand. The fail-closed
   * answer is the only safe one either way, and the session file is written
   * without them, so a carried user who comes back later signs in afresh.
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
      logWarn(
        `player-one-auth: session store could not be read, every browser starts signed out: ${describeError(error)}`,
      );
      return;
    }
    // The platform half, read before the sessions are honored: a platform
    // user's roster entry is rebuilt from it, so the loop below finds the user
    // a platform-backed session names. When the platform session store or its
    // backing Vault is unavailable, hold the persisted session files intact
    // rather than wiping active sessions on disk.
    let platformLoaded: LoadedPlatformSessions = { sessions: {}, dropped: false, migratedLegacy: false };
    let platformLoadFailed = false;
    let refused = loaded.dropped;
    try {
      platformLoaded = await loadPlatformSessions(this.deviceBootstrapBaseDir);
    } catch (error) {
      platformLoadFailed = true;
      this.platformSessionStoreHeld = true;
      logWarn(
        `player-one-auth: platform session store could not be read, holding persisted sessions intact until recovery: ${describeError(error)}`,
      );
      if (!this.deviceBootstrapBaseDir) {
        markStartupDegraded({
          code: "CREDENTIAL_UNRESOLVED",
          message: "Platform sign-in session store could not be read while Vault is unavailable",
        });
      }
    }
    const platformSessions: PlatformSessionStateFile = platformLoaded.sessions;
    refused ||= platformLoaded.dropped || platformLoaded.migratedLegacy;
    // The file is in use from here on when it held anything, well formed or
    // not: a file of nothing but malformed records is rewritten empty by the
    // write below, rather than left holding whatever token-shaped text it had.
    if (Object.keys(platformSessions).length > 0 || platformLoaded.dropped || platformLoaded.migratedLegacy) {
      this.platformStoreInUse = true;
    }
    const platformDigestsKept = new Set<string>();
    const checkRevoked = this.bootDeviceRevokedChecker();

    for (const [digest, record] of Object.entries(loaded.sessions)) {
      const platformRecord = platformSessions[digest];
      if (platformRecord && platformRecord.user.id === record.userId && !this.users.has(record.userId)) {
        this.rosterPlatformUser(platformRecord.user);
      }
      const user = this.users.get(record.userId);
      if (!user) {
        if (!platformLoadFailed) {
          refused = true;
        }
        continue;
      }
      // A platform-backed session is only as good as its platform half. One
      // whose half is missing, names another user, or lapsed by the validity
      // rule while the gateway was down is refused outright.
      const platform = platformRecord && platformRecord.user.id === record.userId ? platformRecord.platform : null;
      if (user.password === null && !platform) {
        if (!platformLoadFailed) {
          refused = true;
        }
        continue;
      }
      // A platform half never stands on a password account: the same rule
      // `upsertPlatformUser` applies, read from the other side. Two files that
      // both claim one id are a hand edit or a tampered store, and the session
      // is refused rather than handed to an account the platform did not make.
      if (platform && user.password !== null) {
        refused = true;
        logWarn(
          `player-one-auth: a platform session was refused at boot because a password account holds its user id ${user.id}`,
        );
        continue;
      }
      if (platform && nowMs > platform.confirmedAtMs + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS) {
        refused = true;
        continue;
      }
      if (record.deviceId) {
        if (await checkRevoked(record.deviceId)) {
          refused = true;
          continue;
        }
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
          platformDigestsKept.delete(heldDigest);
          refused = true;
        }
        this.deviceTokens.set(record.deviceId, digest);
      }
      this.tokens.set(digest, {
        user,
        expiresAtMs: record.expiresAtMs,
        deviceId: record.deviceId,
        platform,
      });
      if (platform) {
        platformDigestsKept.add(digest);
      }
    }

    // A platform record with no session behind it is a leftover, and the file
    // is rewritten without it.
    for (const digest of Object.keys(platformSessions)) {
      if (!platformDigestsKept.has(digest)) {
        refused = true;
        break;
      }
    }

    if (platformLoadFailed) {
      return;
    }

    if (platformLoaded.migratedLegacy) {
      this.platformSessionMigrationPending = true;
    }

    // Only when this process honours less than the file holds, or when legacy
    // plaintext platform session records were migrated into Vault custody.
    if (refused) {
      this.persistSessions();
      if (platformLoaded.migratedLegacy) {
        await this.whenSessionsPersisted();
        if (this.platformSessionMigrationPending) {
          logWarn(
            "player-one-auth: legacy platform session migration into Vault could not complete at boot and will retry when Vault unlocks",
          );
          if (!this.deviceBootstrapBaseDir) {
            markStartupDegraded({
              code: "CREDENTIAL_UNRESOLVED",
              message: "Platform sign-in session token migration into Vault deferred while Vault is unavailable",
            });
          }
        }
      }
    }
  }

  async retryPlatformSessionCustodyOnVaultUnlock(): Promise<void> {
    if (this.platformSessionStoreHeld) {
      const nowMs = this.now();
      let loaded: { sessions: AuthSessionStateFile; dropped: boolean };
      let platformLoaded: LoadedPlatformSessions;
      try {
        loaded = await loadAuthSessions(this.deviceBootstrapBaseDir, nowMs);
        platformLoaded = await loadPlatformSessions(this.deviceBootstrapBaseDir);
      } catch (error) {
        logWarn(`player-one-auth: platform session store recovery after Vault unlock failed: ${describeError(error)}`);
        return;
      }
      const platformSessions = platformLoaded.sessions;
      if (Object.keys(platformSessions).length > 0 || platformLoaded.dropped || platformLoaded.migratedLegacy) {
        this.platformStoreInUse = true;
      }
      let needsPersist =
        loaded.dropped || platformLoaded.dropped || platformLoaded.migratedLegacy || this.tokens.size > 0;
      const platformDigestsKept = new Set<string>();
      const checkRevoked = this.bootDeviceRevokedChecker();
      for (const [digest, record] of Object.entries(loaded.sessions)) {
        if (this.tokens.has(digest)) {
          if (this.tokens.get(digest)?.platform) {
            platformDigestsKept.add(digest);
          }
          continue;
        }
        if (this.userSignInEndings.has(record.userId)) {
          needsPersist = true;
          continue;
        }
        const platformRecord = platformSessions[digest];
        if (!platformRecord || platformRecord.user.id !== record.userId) {
          needsPersist = true;
          continue;
        }
        if (!this.users.has(record.userId)) {
          this.rosterPlatformUser(platformRecord.user);
        }
        const user = this.users.get(record.userId);
        if (!user || user.password !== null) {
          needsPersist = true;
          continue;
        }
        if (nowMs > platformRecord.platform.confirmedAtMs + PLAYER_ONE_PLATFORM_SESSION_GRACE_MS) {
          needsPersist = true;
          continue;
        }
        if (record.deviceId) {
          if (await checkRevoked(record.deviceId)) {
            needsPersist = true;
            continue;
          }
          const heldDigest = this.deviceTokens.get(record.deviceId);
          const held = heldDigest ? this.tokens.get(heldDigest) : undefined;
          if (held && held.expiresAtMs >= record.expiresAtMs) {
            needsPersist = true;
            continue;
          }
          if (heldDigest) {
            this.tokens.delete(heldDigest);
            platformDigestsKept.delete(heldDigest);
            needsPersist = true;
          }
          this.deviceTokens.set(record.deviceId, digest);
        }
        this.tokens.set(digest, {
          user,
          expiresAtMs: record.expiresAtMs,
          deviceId: record.deviceId,
          platform: platformRecord.platform,
        });
        platformDigestsKept.add(digest);
      }
      for (const digest of Object.keys(platformSessions)) {
        if (!platformDigestsKept.has(digest)) {
          needsPersist = true;
          break;
        }
      }
      this.platformSessionStoreHeld = false;
      this.platformSessionStoreHeldWarned = false;
      if (platformLoaded.migratedLegacy) {
        this.platformSessionMigrationPending = true;
      }
      if (needsPersist) {
        this.persistSessions();
        await this.whenSessionsPersisted();
      }
      return;
    }

    if (this.platformSessionMigrationPending || this.platformSessionPrunePending) {
      this.persistSessions();
      await this.whenSessionsPersisted();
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
        const rosterSnapshot = this.rosterWritePending ? this.rosterSnapshot() : null;
        this.rosterWritePending = false;
        const snapshot = this.sessionSnapshot();
        const platformSnapshot = this.platformStoreInUse ? this.platformSnapshot() : null;
        // The roster before the mirror: a session whose user the roster does
        // not hold is refused at the next boot, so a crash between the two
        // writes leaves a user with no session rather than a session with no
        // user, and a deleted user's sessions can never outlive the deletion.
        if (rosterSnapshot) {
          await this.writeRoster(rosterSnapshot);
        }
        if (this.platformSessionStoreHeld) {
          if (!this.platformSessionStoreHeldWarned) {
            this.platformSessionStoreHeldWarned = true;
            logWarn(
              "player-one-auth: persisted sessions are held intact while the platform session store is unavailable",
            );
          }
          return;
        }
        await saveAuthSessions(snapshot, this.deviceBootstrapBaseDir);
        // Same chain, written after the mirror: a session the mirror does not
        // hold has no platform half to be found at the next boot.
        if (platformSnapshot) {
          try {
            await savePlatformSessions(platformSnapshot, this.deviceBootstrapBaseDir);
            this.platformSessionMigrationPending = false;
            this.platformSessionPrunePending = false;
          } catch (error) {
            this.platformSessionPrunePending = true;
            throw error;
          }
        }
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

  /**
   * Queue the roster file behind a change to a user: it rides the session
   * write chain, so a change and the sessions it touches land in one ordered
   * write, and several changes in one tick cost one write.
   */
  private persistRoster(): void {
    if (this.rosterStoreHeld) {
      if (!this.rosterHeldChanged) {
        this.rosterHeldChanged = true;
        logWarn(
          "player-one-auth: user roster file could not be read at boot and is left as it is; user changes last only until the next restart",
        );
      }
      return;
    }
    this.rosterWritePending = true;
    this.persistSessions();
  }

  /** Its own catch, so a roster that cannot be written still lets the session mirror through. */
  private async writeRoster(users: AuthUserRecord[]): Promise<void> {
    try {
      await saveAuthUsers(users, this.deviceBootstrapBaseDir);
      this.rosterStoreBroken = false;
    } catch (error) {
      // The next write takes the whole roster again, so it is retried then:
      // the next sign-in, sign-out or session refresh is enough, and
      // `whenUsersPersisted` answers false until one lands.
      this.rosterWritePending = true;
      if (!this.rosterStoreBroken) {
        this.rosterStoreBroken = true;
        logWarn(
          `player-one-auth: user roster write failed; user changes are in effect but not saved, and are lost if the gateway restarts before a later write lands: ${describeError(error)}`,
        );
      }
    }
  }

  /**
   * The password users as the roster file holds them: every user with a
   * password, which a platform user never has (`updateUser`), so platform
   * users stay the platform file's whatever their ids look like. The seed user
   * is written only once saved (`seedUserSaved`). The carried records follow,
   * after the live ones so a live user keeps its name at the next boot, and
   * minus any whose id a live user now holds (a carried seed record once the
   * seed user is saved).
   */
  private rosterSnapshot(): AuthUserRecord[] {
    const records: AuthUserRecord[] = [];
    const written = new Set<string>();
    for (const user of this.users.values()) {
      if (!user.password || (user.isSeedUser && !this.seedUserSaved)) {
        continue;
      }
      written.add(user.id);
      records.push({
        id: user.id,
        username: user.username,
        role: user.role,
        createdAt: user.createdAt,
        password: storedPasswordHash(user.password), // secret-scan-ok: a derived key, never a password
      });
    }
    for (const record of this.carriedRecords) {
      if (!written.has(record.id)) {
        records.push(record);
      }
    }
    return records;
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

  /** The platform half of every platform-backed session, keyed by the same digest. */
  private platformSnapshot(): PlatformSessionStateFile {
    const snapshot: PlatformSessionStateFile = {};
    for (const [digest, record] of this.tokens) {
      if (!record.platform) {
        continue;
      }
      snapshot[digest] = {
        user: {
          id: record.user.id,
          username: record.user.username,
          role: record.user.role,
          createdAt: record.user.createdAt,
        },
        platform: { ...record.platform },
      };
    }
    return snapshot;
  }
}

export async function createPlayerOneAuthService(
  options: PlayerOneAuthServiceOptions = {},
): Promise<PlayerOneAuthService> {
  return await InMemoryPlayerOneAuthService.create(options);
}
