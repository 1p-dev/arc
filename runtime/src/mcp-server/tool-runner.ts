import type { ApiKeyCaller } from "../gateway/api-key-caller.js";
import { ErrorCodes } from "../gateway/protocol/schema/error-codes.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";
import {
  type McpConnection,
  type McpSessionToolDefinition,
  type McpToolContext,
  type McpToolDefinition,
  McpToolError,
  type McpToolErrorCode,
  type McpToolResult,
} from "./tool-definition.js";

/**
 * Calls one gateway method as the harness. In the runtime this is
 * `dispatchGatewayMethodAs` (`gateway/server-plugins.ts`); it is passed in so
 * this module never loads the gateway's method table.
 */
export type McpGatewayDispatch = (
  method: string,
  params: Record<string, unknown>,
  caller: ApiKeyCaller,
) => Promise<unknown>;

/** What a tool call answers with, in the MCP `CallToolResult` shape. */
export type McpCallToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const log = createSubsystemLogger("mcp");

const MCP_TOOL_ERROR_CODES: ReadonlySet<string> = new Set<McpToolErrorCode>([
  "missing_scope",
  "not_found",
  "invalid_argument",
  "unavailable",
]);

/**
 * A gateway refusal as a tool error the harness can act on.
 *
 * `dispatchGatewayMethodAs` has already read the refusal (`resolveGatewayErrorShape`)
 * and carries its code as `gatewayCode`. A code that is already one of the
 * tool codes passes through; the gateway's `INVALID_REQUEST` is a bad
 * argument; anything else, including no code at all, is `unavailable`. The
 * refusal's own sentence is kept, because it says what was wrong.
 */
export function toMcpToolError(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error;
  }
  const gatewayCode = (error as { gatewayCode?: unknown } | null)?.gatewayCode;
  const message = error instanceof Error && error.message ? error.message : String(error);
  if (typeof gatewayCode === "string" && MCP_TOOL_ERROR_CODES.has(gatewayCode)) {
    return new McpToolError(gatewayCode as McpToolErrorCode, message);
  }
  if (gatewayCode === ErrorCodes.INVALID_REQUEST) {
    return new McpToolError("invalid_argument", message);
  }
  return new McpToolError("unavailable", message);
}

/**
 * The context one tool runs with. `call` reaches only the methods this tool
 * declares, however wide the key's allowlist is: a tool that calls something
 * else is a bug here, and it is refused before anything is dispatched.
 */
export function createMcpToolContext(
  tool: McpToolDefinition,
  caller: ApiKeyCaller,
  dispatch: McpGatewayDispatch,
  connection?: McpConnection,
): McpToolContext {
  return {
    caller,
    ...(connection ? { connection } : {}),
    call: async <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (!tool.methods.includes(method)) {
        throw new McpToolError("unavailable", `${tool.name} does not call ${method}.`);
      }
      try {
        return (await dispatch(method, params, caller)) as T;
      } catch (error) {
        throw toMcpToolError(error);
      }
    },
  };
}

function toolError(error: McpToolError): McpCallToolResult {
  return {
    content: [{ type: "text", text: error.message }],
    structuredContent: { code: error.code, message: error.message },
    isError: true,
  };
}

/**
 * Answers one tool call in the MCP result shape. A refusal is a result with
 * `isError` and a structured `{ code, message }`, never a thrown error, so the
 * harness sees the code. A fault in the tool itself is logged with the tool
 * and who called (`who`, an id and never a secret) and answered as
 * `unavailable`, without its internals.
 */
async function answerToolCall(
  toolName: string,
  who: string,
  run: () => Promise<McpToolResult>,
): Promise<McpCallToolResult> {
  try {
    const result = await run();
    return {
      content: [{ type: "text", text: result.text }],
      ...(result.structured ? { structuredContent: result.structured } : {}),
    };
  } catch (error) {
    if (error instanceof McpToolError) {
      return toolError(error);
    }
    log.warn(
      `evt=mcp_tool_failed tool=${toolName} ${who} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return toolError(
      new McpToolError("unavailable", `${toolName} failed; try again, or ask the operator to check the runtime log.`),
    );
  }
}

/** Runs one tool for a key's harness; see `answerToolCall`. */
export async function runMcpTool(params: {
  tool: McpToolDefinition;
  caller: ApiKeyCaller;
  args: Record<string, unknown>;
  dispatch: McpGatewayDispatch;
  /** What the route knows about the request; see `McpConnection`. */
  connection?: McpConnection;
}): Promise<McpCallToolResult> {
  const { tool, caller, args, dispatch, connection } = params;
  return await answerToolCall(
    tool.name,
    `key=${caller.keyId}`,
    async () => await tool.run(createMcpToolContext(tool, caller, dispatch, connection), args),
  );
}

/** Runs one tool for a harness session Player One started; see `answerToolCall`. */
export async function runMcpSessionTool(params: {
  tool: McpSessionToolDefinition;
  session: HarnessSessionPrincipal;
  args: Record<string, unknown>;
}): Promise<McpCallToolResult> {
  const { tool, session, args } = params;
  return await answerToolCall(
    tool.name,
    `credential=${session.credentialId}`,
    async () => await tool.run({ session }, args),
  );
}
