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
