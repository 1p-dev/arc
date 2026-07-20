import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  SessionInputOrigin,
} from "../agents/session-input/types.js";
import type { VaultRef } from "../vault/types.js";

export type ConnectionOAuthIntentStatus =
  | "pending"
  | "processing"
  | "complete"
  | "failed"
  | "expired";

export type ConnectionCallerContext = {
  sessionKey: string;
  agentId?: string;
  projectId?: string;
  origin?: SessionInputOrigin;
};

export type ConnectionOAuthIntent = {
  id: string;
  adapter: string;
  sessionKey: string;
  agentId?: string;
  projectId?: string;
  origin?: SessionInputOrigin;
  credentialItemId: string;
  setupGrantId?: string;
  options: Record<string, unknown>;
  scopes: string[];
  callbackUrl: string;
  status: ConnectionOAuthIntentStatus;
  expiresAt: number;
  processingUntil?: number;
  accountHint?: string;
  errorCode?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

export type ConnectionOAuthCallbackInput = {
  state?: string;
  code?: string;
  error?: string;
};

export type ConnectionOAuthCallbackResult = {
  statusCode: number;
  html: string;
};

export type GoogleWorkspaceDriveReadinessStatus =
  | "ready"
  | "choose_account"
  | "missing_connection"
  | "missing_scope"
  | "api_disabled"
  | "reconnect_required"
  | "temporarily_unavailable";

export type GoogleWorkspaceDriveAccount = {
  connectionId: string;
  accountEmail?: string;
};

export type GoogleWorkspaceDriveReadiness = {
  status: GoogleWorkspaceDriveReadinessStatus;
  connectionId?: string;
  accountEmail?: string;
  accounts?: GoogleWorkspaceDriveAccount[];
};

/** Trusted projection for a configless rclone child. This value must never be persisted or returned to a UI. */
export type GoogleWorkspaceDriveCredentials = GoogleWorkspaceDriveAccount & { // secret-scan-ok -- type declaration only
  clientId: string; // secret-scan-ok: trusted configless-rclone projection
  clientSecret: string; // secret-scan-ok: trusted configless-rclone projection
  refreshToken: string; // secret-scan-ok: trusted configless-rclone projection
  accessToken: string; // secret-scan-ok: short-lived configless-rclone projection
  accessTokenExpiresAt: number;
};

export type ConnectionRuntime = {
  requirements(params: {
    adapter: string;
    options: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
  start(params: {
    adapter: string;
    credentialRef: VaultRef;
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  status(params: {
    adapter: string;
    connectionId?: string;
    credentialRef?: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  disconnect(params: {
    adapter: string;
    credentialRef: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  googleWorkspaceDriveReadiness(params: {
    connectionId?: string;
    caller: ConnectionCallerContext;
  }): Promise<GoogleWorkspaceDriveReadiness>;
  googleWorkspaceDriveCredentials(params: {
    connectionId: string;
    caller: ConnectionCallerContext;
  }): Promise<GoogleWorkspaceDriveCredentials>;
};

export type ConnectionAdapter = {
  id: string;
  requirements(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  start(input: {
    credentialRef: VaultRef;
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  status(input: {
    connectionId?: string;
    credentialRef?: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  disconnect(input: {
    credentialRef: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>>;
  oauthCallback(input: ConnectionOAuthCallbackInput): Promise<ConnectionOAuthCallbackResult>;
};

export type ConnectionDelivery = (
  params: DeliverSessionInputParams,
) => Promise<DeliverSessionInputResult>;
