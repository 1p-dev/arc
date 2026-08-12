// ---------------------------------------------------------------------------
// Config (persisted to localStorage)
// ---------------------------------------------------------------------------

export interface GatewayConfig {
  url: string;            // wss://openclaw.gateway (EasyClaw gateway) from Easy login
  token: string;          // gateway auth token (shared) - migration fallback only
  bootstrapToken?: string;// per-device bootstrap token from Easy login/refresh;
                          // redeemed once on connect to pair + obtain a deviceToken
  sessionKey: string;     // default: "team-agent-main"
  language: string;       // default: "English"
  sidecarUrl: string;     // Legacy field name for the gateway-owned Easy auth API origin
  sidecarToken: string;   // Legacy field name for the opaque Easy auth session token
}

export interface EasyAuthLoginResponse {
  token: string;          // Easy auth session token
  gatewayToken?: string;  // REMOVED: shared master token is no longer returned to
                          // the browser; optional only for backward compatibility
  bootstrapToken?: string;// per-device bootstrap token (null if issuance unavailable)
  gatewayUrl: string;     // openclaw gateway url
  user: {
    id: string;
    username: string;
    role: string;
  };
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
// EasyClaw frame types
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
    details?: { code?: string; reason?: string; safeToDiscardCredentialRef?: boolean };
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
  features: { methods: string[]; events: string[] };
  snapshot: GatewaySnapshot;
  policy: GatewayPolicy;
  canvasHostUrl?: string;
  auth?: { deviceToken?: string; role?: string; scopes?: string[] };
}

export interface ServerInfo {
  version: string;
  host: string;
  connId: string;
}

export interface GatewayPolicy {
  maxPayload: number;
  maxBufferedBytes?: number;
  tickIntervalMs: number;
}

// ---------------------------------------------------------------------------
// Gateway snapshot (from hello-ok)
// ---------------------------------------------------------------------------

export interface GatewaySnapshot {
  presence: PresenceEntry[];
  health: HealthSnapshot;
  stateVersion?: Record<string, number>;
  uptimeMs?: number;
  /** UTC ms the gateway process booted. Constant for the lifetime of one
   *  gateway process; a changed value across reconnects means a real restart
   *  (vs a transient websocket drop). Absent on older gateways. */
  bootedAtMs?: number;
  authMode?: string;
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
