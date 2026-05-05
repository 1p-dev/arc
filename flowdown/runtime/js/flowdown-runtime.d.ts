export interface FlowRuntimeTransport {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface FlowdownRuntimeOptions {
  runId?: string;
  runToken?: string;
  workspaceId?: string;
  flowName?: string;
  agentId?: string;
  input?: Record<string, unknown>;
  transport?: FlowRuntimeTransport;
  transportType?: "websocket" | "http";
  url?: string;
  token?: string;
  timeoutMs?: number;
  command?: string;
  cliPath?: string;
  commandArgsPrefix?: string[];
  spawnImpl?: unknown;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
}

export interface AgentCallOptions {
  agentId?: string;
  prompt: string;
  timeoutMs?: number;
  responseFormat?: "text" | {
    type: "json_schema";
    name?: string;
    schema: Record<string, unknown>;
  };
  schema?: Record<string, unknown>;
  schemaName?: string;
  maxValidationAttempts?: number;
  metadata?: unknown;
}

export declare class FlowdownRuntime {
  readonly runId: string;
  readonly runToken: string | null;
  readonly workspaceId: string | null;
  readonly flowName: string | null;
  readonly agentId: string | null;
  readonly input: Record<string, unknown>;
  readonly transport: FlowRuntimeTransport;

  constructor(options?: FlowdownRuntimeOptions);
  static fromEnv(options?: FlowdownRuntimeOptions): FlowdownRuntime;

  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  log(message: string, data?: unknown): Promise<unknown>;
  log(level: "debug" | "info" | "warn" | "error", message: string, data?: unknown): Promise<unknown>;
  debug(message: string, data?: unknown): Promise<unknown>;
  info(message: string, data?: unknown): Promise<unknown>;
  warn(message: string, data?: unknown): Promise<unknown>;
  error(message: string, data?: unknown): Promise<unknown>;
  updateStatus(statusText: string, data?: unknown): Promise<unknown>;
  status(statusText: string, data?: unknown): Promise<unknown>;
  setProgress(completed: number, total?: number | null, label?: string | null): Promise<unknown>;
  setProgress(completed: number, options?: { total?: number | null; label?: string | null }): Promise<unknown>;
  progress(completed: number, total?: number | null, label?: string | null): Promise<unknown>;
  progress(completed: number, options?: { total?: number | null; label?: string | null }): Promise<unknown>;
  emitEvent(type: string, payload?: unknown): Promise<unknown>;
  event(type: string, payload?: unknown): Promise<unknown>;
  saveResult(result: unknown): Promise<unknown>;
  result(result: unknown): Promise<unknown>;
  heartbeat(): Promise<any>;
  shouldStop(): Promise<boolean>;
  throwIfStopRequested(): Promise<any>;
  callAgent(options: AgentCallOptions): Promise<any>;
  callAgentText(prompt: string, options?: Omit<AgentCallOptions, "prompt" | "responseFormat" | "schema" | "schemaName">): Promise<any>;
  callAgentJson(options: AgentCallOptions & { schema: Record<string, unknown> }): Promise<any>;
  listTools(): Promise<any>;
  describeTool(name: string): Promise<any>;
  probeTool(name: string, options?: { live?: boolean; input?: Record<string, unknown> }): Promise<any>;
  callTool(name: string, input?: Record<string, unknown>): Promise<any>;
}

export declare class FlowStopRequestedError extends Error {
  readonly reason: string;
  readonly heartbeat: unknown;
}

export declare class HttpJsonGatewayTransport implements FlowRuntimeTransport {
  constructor(options?: FlowdownRuntimeOptions);
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export declare class CliGatewayTransport implements FlowRuntimeTransport {
  constructor(options?: FlowdownRuntimeOptions);
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export declare class WebSocketGatewayTransport implements FlowRuntimeTransport {
  constructor(options?: FlowdownRuntimeOptions & {
    client?: Record<string, unknown>;
    role?: string;
    scopes?: string[];
  });
  connect(): Promise<void>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export declare function createDefaultTransport(options?: FlowdownRuntimeOptions): FlowRuntimeTransport;
