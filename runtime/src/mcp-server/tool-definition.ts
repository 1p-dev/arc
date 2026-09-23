import type { z } from "zod";
import type { McpScope } from "../canon/api-key-scopes.js";
import type { ApiKeyCaller } from "../gateway/api-key-caller.js";

/**
 * One MCP tool: a thin call onto gateway RPCs, made in-process as the harness
 * (planning/easy-mcp/README.md, decision 2). A tool holds no business logic;
 * where an RPC lacks something, the RPC gains it.
 *
 * `methods` is the single source of the key's method allowlist: a key may reach
 * exactly the union of `methods` over the tools its scopes allow.
 */
export type McpToolDefinition = {
  name: string;
  description: string;
  scope: McpScope;
  methods: readonly string[];
  inputSchema: z.ZodRawShape;
  run(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult>;
};

export type McpToolContext = {
  caller: ApiKeyCaller;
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
  scope: McpScope;
  methods: readonly string[];
  inputSchema: Shape;
  run(ctx: McpToolContext, args: z.infer<z.ZodObject<Shape>>): Promise<McpToolResult>;
}): McpToolDefinition {
  return tool as unknown as McpToolDefinition;
}
