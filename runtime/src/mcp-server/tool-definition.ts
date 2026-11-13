import type { z } from "zod";
import type { McpScope } from "../canon/api-key-scopes.js";
import type { ApiKeyCaller } from "../gateway/api-key-caller.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";

/**
 * One MCP tool: a thin call onto gateway RPCs, made in-process as the harness
 * (private-repo/1p/plans/easy-mcp/PLAN.md, decision 2). A tool holds no business logic;
 * where an RPC lacks something, the RPC gains it.
 *
 * `methods` is the single source of the key's method allowlist: a key may reach
 * exactly the union of `methods` over the tools its scopes allow.
 */
export type McpToolDefinition = {
  name: string;
  description: string;
  scope: McpToolScope;
  methods: readonly string[];
  inputSchema: z.ZodRawShape;
  run(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult>;
};

/**
 * `any` marks a tool every key may call whatever its scopes, because it only
 * describes the caller (`setup`). Such a tool calls no gateway method, so it
 * widens no key's allowlist.
 */
export const MCP_ANY_SCOPE = "any";

export type McpToolScope = McpScope | typeof MCP_ANY_SCOPE;

/** What the route knows about this request beyond the key. */
export type McpConnection = {
  /** The origin the harness reached this instance at (`https://player-one.example.com`), or null when the request did not say. */
  origin: string | null;
  /** The harness contact's short handle (`c-7kq2`), read only when asked; null when the contact is gone. */
  contactHandle(): Promise<string | null>;
};

export type McpToolContext = {
  caller: ApiKeyCaller;
  /** Set by the route; absent where a tool is run without one, as in a unit test. */
  connection?: McpConnection;
  /**
   * Calls one gateway method as the harness and resolves with its payload.
   * Rejects with `McpToolError` when the method refuses or is not in `methods`.
   */
  call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
};

/** `text` is what the model reads; `structured` is the same result as data. */
export type McpToolResult = { text: string; structured?: Record<string, unknown> };

export type McpToolErrorCode = "missing_scope" | "not_found" | "invalid_argument" | "unavailable";

export class McpToolError extends Error {
  readonly code: McpToolErrorCode;

  constructor(code: McpToolErrorCode, message: string) {
    super(message);
    this.name = "McpToolError";
    this.code = code;
  }
}

/**
 * Declares a tool with its arguments typed from its schema. The server
 * validates arguments against `inputSchema` before `run` is called, which is
 * what makes the erasure to `McpToolDefinition` safe.
 */
export function defineMcpTool<Shape extends z.ZodRawShape>(tool: {
  name: string;
  description: string;
  scope: McpToolScope;
  methods: readonly string[];
  inputSchema: Shape;
  run(ctx: McpToolContext, args: z.infer<z.ZodObject<Shape>>): Promise<McpToolResult>;
}): McpToolDefinition {
  return tool as unknown as McpToolDefinition;
}

/**
 * A tool for a harness session Player One started, called with its session
 * credential (`harness-session/`), never with a key. Such a caller sees these
 * tools and no others, and a key never sees them: the server registers one
 * list or the other by who authenticated (`server.runtime.ts`). It holds no
 * synthetic gateway client, so it reaches no RPC; its tool calls the one
 * runtime function it needs, with the session it was bound to.
 */
export type McpSessionToolDefinition = {
  name: string;
  description: string;
  inputSchema: z.ZodRawShape;
  run(ctx: McpSessionToolContext, args: Record<string, unknown>): Promise<McpToolResult>;
};

export type McpSessionToolContext = {
  /** The harness session the credential was minted for, and its starter. */
  session: HarnessSessionPrincipal;
};

/** Declares a session tool with its arguments typed from its schema, as `defineMcpTool` does. */
export function defineMcpSessionTool<Shape extends z.ZodRawShape>(tool: {
  name: string;
  description: string;
  inputSchema: Shape;
  run(ctx: McpSessionToolContext, args: z.infer<z.ZodObject<Shape>>): Promise<McpToolResult>;
}): McpSessionToolDefinition {
  return tool as unknown as McpSessionToolDefinition;
}
