import type { FlowdownVaultBindingDescriptor, FlowdownVaultClient } from "./vault.d.ts";

export { FlowdownVaultClient } from "./vault.d.ts";
export type {
  FlowdownVaultBindingDescriptor,
  FlowdownVaultRequest,
  FlowdownVaultResponse,
} from "./vault.d.ts";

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
  vault?: FlowdownVaultClient;
  vaultOptions?: {
    bindings?: Record<string, FlowdownVaultBindingDescriptor>;
  };
  testMode?: boolean;
}

export interface AgentCallOptions {
  agentId?: string;
  prompt: string;
  timeoutMs?: number;
  responseFormat?:
    | "text"
    | {
        type: "json_schema";
        name?: string;
        schema: Record<string, unknown>;
      };
  schema?: Record<string, unknown>;
  schemaName?: string;
  maxValidationAttempts?: number;
  metadata?: unknown;
  /**
   * Optional list of skill names. The runtime resolves each to its
   * SKILL.md body and auto-prepends an instructional preamble to the
   * prompt before the bound agent reads it. Use this instead of telling
   * the agent to call `skills_load` -- the body is already there.
   */
  skills?: string[];
}

export interface ResolvedSkill {
  name: string;
  /** "workspace" | "global/<role>" | "global" | "child" | "missing". */
  source: string;
  content: string;
}

// Flow Runtime v4 — types (mirror plugin/src/runtime/types.ts).
export type AskHumanTarget =
  | { kind: "operator" }
  | { kind: "contact"; id: string }
  | { kind: "channel"; channel: string; to: string; account?: string }
  | { kind: "session"; sessionKey: string };

export type EventMatcher =
  | { kind: "correlation"; id: string }
  | {
      kind: "channel_message";
      channel?: string;
      accountId?: string;
      conversationId?: string;
      from?: string;
      text?: string;
      textRegex?: string;
    }
  | { kind: "webhook"; correlationId: string }
  | { kind: "timer"; at: string }
  | { kind: "any_of"; matchers: EventMatcher[] };

export interface AskAgentOptions {
  agent?: string;
  prompt: string;
  schema?: Record<string, unknown>;
  hardTimeoutMs?: number;
  metadata?: unknown;
  idempotencyKey?: string;
  /**
   * Optional list of skill names. The runtime resolves each to its
   * SKILL.md body and auto-prepends an instructional preamble to the
   * prompt before the bound agent reads it. Replaces the deprecated
   * `skillPreamble` shape — see flowdown-compiler-credentials § 6.
   */
  skills?: string[];
}

export interface AskHumanOptions {
  target: AskHumanTarget;
  goal: string;
  schema?: Record<string, unknown>;
  ownerStep?: string;
  mediator?: "mediator" | { agent: string };
  /** "inject": ask a driving AGENT session by injecting the question into its
   *  transcript (no channel). The reply arrives via flow_step/flow_response
   *  completing the ask. Default (unset) resolves a channel and sends. */
  deliver?: "inject";
  /** Silence allowed before the ask times out as idle; default 5 minutes. 0 turns the idle timer off. */
  idleTimeoutMs?: number;
  hardTimeoutMs?: number;
  urgency?: "urgent" | "normal" | "low" | "critical" | "fyi";
  /** One-line reason required when urgency is urgent/critical (max 200 chars, shown to the person). */
  reason?: string;
  metadata?: unknown;
  greeting?: string;
  idempotencyKey?: string;
  /**
   * Optional list of skill names. The runtime resolves each to its
   * SKILL.md body and auto-prepends an instructional preamble to the
   * goal before the mediator reads it. Replaces the deprecated
   * `skillPreamble` shape — see flowdown-compiler-credentials § 6.
   */
  skills?: string[];
}

export interface AskFlowOptions {
  flowName: string;
  input?: Record<string, unknown>;
  schema?: Record<string, unknown>;
  hardTimeoutMs?: number;
  metadata?: unknown;
  callerStep?: string;
  idempotencyKey?: string;
}

export interface NotifyHumanOptions {
  target: AskHumanTarget;
  message: string;
  /** Email subject line. Ignored by non-email channels. */
  subject?: string;
  urgency?: "urgent" | "normal" | "low" | "critical" | "fyi";
  /** One-line reason required when urgency is urgent/critical (max 200 chars, shown to the person). */
  reason?: string;
  idempotencyKey?: string;
}

export interface AwaitOptions {
  match: EventMatcher;
  timeoutMs?: number;
}

export interface FlowResumeEvent {
  matchedAwait: { kind: EventMatcher["kind"]; id?: string };
  event: {
    id: string;
    type: string;
    source: string;
    correlationId?: string;
    payload: Record<string, unknown>;
    when: string;
  };
}

export declare class FlowdownRuntime {
  readonly runId: string;
  readonly runToken: string | null;
  readonly workspaceId: string | null;
  readonly flowName: string | null;
  readonly agentId: string | null;
  readonly input: Record<string, unknown>;
  readonly transport: FlowRuntimeTransport;
  readonly vault: FlowdownVaultClient;
  readonly credentials: FlowdownVaultClient;
  readonly testMode: boolean;

  constructor(options?: FlowdownRuntimeOptions);
  static fromEnv(options?: FlowdownRuntimeOptions): FlowdownRuntime;

  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  log(message: string, data?: unknown): Promise<unknown>;
  log(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data?: unknown,
  ): Promise<unknown>;
  debug(message: string, data?: unknown): Promise<unknown>;
  info(message: string, data?: unknown): Promise<unknown>;
  warn(message: string, data?: unknown): Promise<unknown>;
  error(message: string, data?: unknown): Promise<unknown>;
  updateStatus(statusText: string, data?: unknown): Promise<unknown>;
  status(statusText: string, data?: unknown): Promise<unknown>;
  setProgress(completed: number, total?: number | null, label?: string | null): Promise<unknown>;
  setProgress(
    completed: number,
    options?: { total?: number | null; label?: string | null },
  ): Promise<unknown>;
  progress(completed: number, total?: number | null, label?: string | null): Promise<unknown>;
  progress(
    completed: number,
    options?: { total?: number | null; label?: string | null },
  ): Promise<unknown>;
  emitEvent(type: string, payload?: unknown): Promise<unknown>;
  event(type: string, payload?: unknown): Promise<unknown>;
  saveResult(result: unknown): Promise<unknown>;
  result(result: unknown): Promise<unknown>;
  heartbeat(): Promise<any>;
  shouldStop(): Promise<boolean>;
  throwIfStopRequested(): Promise<any>;
  callAgent(options: AgentCallOptions): Promise<any>;
  callAgentText(
    prompt: string,
    options?: Omit<AgentCallOptions, "prompt" | "responseFormat" | "schema" | "schemaName">,
  ): Promise<any>;
  callAgentJson(options: AgentCallOptions & { schema: Record<string, unknown> }): Promise<any>;
  resolveSkills(names: string[]): Promise<{ skills: ResolvedSkill[] }>;
  listTools(): Promise<any>;
  describeTool(name: string): Promise<any>;
  probeTool(
    name: string,
    options?: { live?: boolean; input?: Record<string, unknown> },
  ): Promise<any>;
  callTool(name: string, input?: Record<string, unknown>): Promise<any>;

  // Flow Runtime v4 surface.
  readonly state: {
    get(key: string): Promise<{ exists: boolean; value: unknown }>;
    set(key: string, value: unknown): Promise<{ ok: true }>;
    delete(key: string): Promise<{ deleted: boolean }>;
  };
  askAgent(options: AskAgentOptions): Promise<{ correlationId: string }>;
  askHuman(options: AskHumanOptions): Promise<{ correlationId: string }>;
  askFlow(options: AskFlowOptions): Promise<{ correlationId: string }>;
  notifyHuman(
    options: NotifyHumanOptions,
  ): Promise<{ delivered: { channel: string; ok: boolean; error?: string }[] }>;
  readonly webhook: {
    register(options: {
      correlationId?: string;
      expiryMs?: number;
      contentTypes?: string[];
      maxBytes?: number;
      ipAllowlist?: string[];
    }): Promise<
      | { ok: true; name: string; url: string; correlationId: string; expiresAt: number }
      | {
          ok: false;
          error: "feature_unavailable" | "invalid_input" | "name_in_use";
          reason: string;
          feature?: string;
        }
    >;
    revoke(
      options: string | { name: string; reason?: string },
    ): Promise<{ ok: true; revoked: boolean }>;
  };
  asksList(options?: {
    ownerRunId?: string;
    status?: string;
    limit?: number;
  }): Promise<{ asks: unknown[] }>;
  awaitMatch(options: AwaitOptions): Promise<{ waitId: string; ok: true }>;
  touch(
    correlationId: string,
  ): Promise<{ correlationId: string; idleDeadline: string | null; hardDeadline: string | null }>;
  extend(
    correlationId: string,
    addMs: number,
  ): Promise<{ correlationId: string; hardDeadline: string; extendedByMs: number }>;
  readonly contacts: {
    /**
     * Paged contact retrieval. Pass `limit`+`offset` and read `total` /
     * `hasMore` / `nextOffset` off the result to page through a list, or
     * pass `all:true` to get every matching contact (paged internally) —
     * the right primitive for "reach everyone on a list" (a single capped
     * find silently truncates). `total` counts the listId/kind/query
     * predicate (tags are a post-filter and excluded from the count).
     */
    find(options?: {
      workspaceId?: string;
      listId?: string;
      kind?: string;
      query?: string;
      compact?: boolean;
      all?: boolean;
      limit?: number;
      offset?: number;
    }): Promise<{
      contacts: unknown[];
      total: number;
      returned: number;
      offset?: number;
      limit?: number;
      hasMore: boolean;
      nextOffset: number | null;
    }>;
    get(id: string): Promise<{ contact: unknown } | { error: string; message: string }>;
    primary(options?: {
      workspaceId?: string;
      listId?: string;
      kind?: string;
    }): Promise<{ contact: unknown } | { error: string; message: string }>;
    findByAddress(options: {
      channel: string;
      address: string;
      account?: string;
    }): Promise<{ contact: unknown | null; channel: unknown | null }>;
  };
  readonly reason: "trigger" | "resume";
  readonly resumeEvent: FlowResumeEvent | null;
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
  constructor(
    options?: FlowdownRuntimeOptions & {
      client?: Record<string, unknown>;
      role?: string;
      scopes?: string[];
    },
  );
  connect(): Promise<void>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export declare function createDefaultTransport(
  options?: FlowdownRuntimeOptions,
): FlowRuntimeTransport;
