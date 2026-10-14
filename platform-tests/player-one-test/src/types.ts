/**
 * Shared types for the player-one-test framework.
 */

// --- Config ---

export type TestConfig = {
  /** Runtime HTTP base URL (e.g. https://player-one.gateway:18789) */
  gatewayUrl: string;
  /** Runtime WebSocket URL (e.g. wss://player-one.gateway:18789) */
  gatewayWsUrl: string;
  /** Runtime auth token */
  gatewayToken: string;
  /** SSH host for server-side inspection */
  sshHost: string;
  /** SSH username */
  sshUser: string;
  /** Path to SSH private key */
  sshKeyPath?: string;
  /** Default request timeout in ms */
  requestTimeoutMs: number;
};

// --- Runtime protocol ---

export type GatewayFrame = {
  type: "req" | "res" | "event";
  id?: string;
  method?: string;
  params?: Record<string, unknown>;
  event?: string;
  payload?: unknown;
  ok?: boolean;
  error?: { message: string; code?: string };
};

export type HelloPayload = {
  protocol: number;
  server: string;
  [key: string]: unknown;
};

export type DeviceIdentity = {
  deviceId: string;
  publicKey: string;
  privateKeyPem: string;
};

export type EventFilter = {
  sessionKey?: string;
  runId?: string;
  event?: string;
};

export type AgentEvent = {
  event: string;
  sessionKey?: string;
  runId?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
};

export type Unsubscribe = () => void;

// --- Tool invocation ---

export type ToolResult = {
  ok: boolean;
  result?: {
    content?: Array<{ type: string; text?: string }>;
  };
};

// --- Trace ---

export type TraceEventType =
  | "lifecycle:start"
  | "lifecycle:end"
  | "tool_call"
  | "tool_result"
  | "text"
  | "spawn"
  | "unknown";

export type TraceEvent = {
  timestamp: number;
  sessionKey: string;
  runId: string;
  type: TraceEventType;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: unknown;
  spawnedSessionKey?: string;
  agentId?: string;
  raw?: AgentEvent;
};

export type Trace = {
  sessionKey: string;
  events: TraceEvent[];
  children: Trace[];
  duration: number;
  toolCalls: string[];
  completed: boolean;
};

// --- SSH ---

export type DockerContainer = {
  id: string;
  names: string;
  image: string;
  status: string;
  state: string;
};

// --- Fixtures ---

export type JobCreateInput = {
  title: string;
  description: string;
  slug?: string;
  shortDescription?: string;
  members?: Array<{ agentId: string; role: string; capabilities?: string[] }>;
  config?: Record<string, unknown>;
  autoRun?: boolean;
  strategy?: string;
};

export type RunCreateInput = {
  jobId: string;
  instruction: string;
  order?: number;
  dependsOn?: string[];
};

export type TaskAddInput = {
  jobId: string;
  runId: string;
  title: string;
  description: string;
  dependsOn?: string[];
};
