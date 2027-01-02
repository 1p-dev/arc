// ---------------------------------------------------------------------------
// Config (persisted to localStorage)
// ---------------------------------------------------------------------------

export interface GatewayConfig {
  url: string;            // wss://player-one.gateway (the gateway runtime) from Player One login
  token: string;          // runtime auth token (shared) - migration fallback only
  bootstrapToken?: string;// per-device bootstrap token from Player One login/refresh;
                          // redeemed once on connect to pair + obtain a deviceToken
  sessionKey: string;     // default: "team-agent-main"
  language: string;       // default: "English"
  sidecarUrl: string;     // Legacy field name for the runtime-owned Player One auth API origin
  sidecarToken: string;   // Legacy field name for the opaque Player One auth session token
  // When this browser received that token and when it lapses unless renewed,
  // both on this browser's clock (settings.ts sessionFrom). Absent when the
  // runtime did not say, and then nothing renews the session but a page load.
  sidecarIssuedAtMs?: number;
  sidecarExpiresAtMs?: number;
}

export interface PlayerOneAuthLoginResponse {
  token: string;          // Player One auth session token
  gatewayToken?: string;  // REMOVED: shared master token is no longer returned to
                          // the browser; optional only for backward compatibility
  bootstrapToken?: string;// per-device bootstrap token (null if issuance unavailable)
  gatewayUrl: string;     // Player One runtime url
  expiresInMs?: number;   // how long the session token lives from now
  user: {
    id: string;
    username: string;
    role: string;
  };
}

/** How this installation signs people in: its own password form, or the platform. */
export type SignInMethod = "password" | "platform";

/**
 * The `signIn` field of `GET /api/auth/gateway-status`. `platform` is present
 * only when the platform is one of the methods; `ready` is false until the
 * runtime's discovery of the auth server has succeeded, and `error` then says
 * why it has not.
 */
export interface SignInStatus {
  methods: SignInMethod[];
  platform?: { ready: boolean; error?: string };
}

export interface GatewayStatusResponse {
  gatewayReachable: boolean;
  gatewayUrl?: string;
  /**
   * How the installation signs people in. Absent only from the client's own
   * fail-open answer when the runtime could not be reached (`gatewayStatus()`
   * in playerOneAuthApi.ts), where the form keeps the method it last knew.
   */
  signIn?: SignInStatus;
  /**
   * True only on a self-hosted Compose install (`PLAYER_ONE_DEPLOY=compose`).
   * Absent on hosted installs.
   */
  selfHosted?: boolean;
}

/** What `POST /api/auth/oidc/complete` takes: the gateway's one-time code with this browser's verifier and device. */
export interface OidcCompleteRequest {
  code: string;
  codeVerifier: string;
  deviceId: string;
}

/**
 * `POST /api/auth/logout`. A platform-backed session also gets the auth
 * server's end-session URL, which the browser is sent to after its local
 * clear so the platform session ends too.
 */
export interface PlayerOneAuthLogoutResponse {
  message?: string;
  endSessionUrl?: string;
}

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

export type ConnectionStatus =
  | "disconnected"        // no socket
  | "connecting"          // socket opening
  | "challenge"           // waiting for connect.challenge
  | "authenticating"      // connect request sent, awaiting hello-ok
  | "connected"           // hello-ok received, fully operational
  | "pairing-required"    // device needs approval (NOT_PAIRED)
  | "reconnecting"        // auto-reconnect with backoff
  | "error";              // unrecoverable (bad token, etc.)

// ---------------------------------------------------------------------------
// Player One frame types
// ---------------------------------------------------------------------------

export interface RequestFrame {
  type: "req";
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export interface ResponseFrame {
  type: "res";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
    retryAfterMs?: number;
    // Structured connect-error detail. `details.code` distinguishes e.g.
    // PAIRING_REQUIRED from DEVICE_REVOKED (a revoked device must force a fresh
    // login, not a silent retry).
    // `reason` is also the A2A operator refusal token (a2a/contract.ts), with
    // `detail` carrying whatever travelled with it -- a peer's own words, say.
    details?: {
      code?: string;
      reason?: string;
      detail?: string;
      safeToDiscardCredentialRef?: boolean;
    };
  };
}

export interface EventFrame {
  type: "event";
  event: string;
  payload: unknown;
  seq?: number;
  stateVersion?: Record<string, number>;
}

export type Frame = RequestFrame | ResponseFrame | EventFrame;

// ---------------------------------------------------------------------------
// Hello-ok payload
// ---------------------------------------------------------------------------

export interface HelloPayload {
  type: "hello-ok";
  protocol: number;
  server: ServerInfo;
  features: { methods: string[]; events: string[]; capabilities?: string[] };
  snapshot: GatewaySnapshot;
  policy: GatewayPolicy;
  canvasHostUrl?: string;
  auth?: { deviceToken?: string; role?: string; scopes?: string[] };
}

export interface ServerInfo {
  version: string;
  host: string;
  connId: string;
  /** The commit the connected gateway was built from. Absent on gateways
   *  predating the field, so a profile shows the version alone. */
  commit?: string;
  /** ISO-8601 build time of the connected gateway, as its build stamped it.
   *  Absent on older gateways, and "unknown" on an unstamped source build. */
  builtAt?: string;
}

export interface GatewayPolicy {
  maxPayload: number;
  maxBufferedBytes?: number;
  tickIntervalMs: number;
}

// ---------------------------------------------------------------------------
// Runtime snapshot (from hello-ok)
// ---------------------------------------------------------------------------

export interface GatewaySnapshot {
  presence: PresenceEntry[];
  health: HealthSnapshot;
  stateVersion?: Record<string, number>;
  uptimeMs?: number;
  /** UTC ms the runtime process booted. Constant for the lifetime of one
   *  runtime process; a changed value across reconnects means a real restart
   *  (vs a transient websocket drop). Absent on older runtimes. */
  bootedAtMs?: number;
  authMode?: string;
  /** Onboarding gate readiness sent on authorized operator hello-ok frames so
   *  OnboardingGate and BootstrapGate do not serialize cold-cache RPCs. */
  onboarding?: {
    hasCredentials: boolean;
    onboarded: boolean;
    canRestoreBeforeAccount?: boolean;
    pendingRestoreImportId?: string;
  };
  starRequestEligible?: boolean;
  sessionDefaults?: {
    defaultAgentId: string;
    mainKey: string;
    mainSessionKey: string;
  };
}

export interface PresenceEntry {
  host: string;
  ip?: string;
  version: string;
  platform: string;
  mode: string;
  roles?: string[];
  reason?: string;
  ts: number;
}

export interface HealthSnapshot {
  ok: boolean;
  ts?: number;
  agents: AgentInfo[];
  channels?: Record<string, unknown>;
  channelOrder?: string[];
  sessions?: { count: number; recent: SessionInfo[] };
}

export interface AgentInfo {
  agentId: string;
  name?: string;
  isDefault: boolean;
  heartbeat?: {
    enabled: boolean;
    every: string;
    model?: string;
  };
  sessions: {
    count: number;
    recent?: SessionInfo[];
  };
}

export interface SessionInfo {
  key: string;
  updatedAt: number;
  age: number;
}
