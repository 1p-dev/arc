import { withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
import { readHeldRunTurnUseContext } from "../agents/turn-origin.js";
import { withTurnPool } from "../agents/turn-use-context-of-run.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { ApiKeyCaller } from "../gateway/api-key-caller.js";
import { sessionTurnUseContext, unheldKeyTurnContext } from "../gateway/harness-pool/key-turn-context.js";
import { ErrorCodes } from "../gateway/protocol/schema/error-codes.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type TurnUseContext, turnUseContext } from "../sessions/turn-use-context.js";
import type { McpSessionActor } from "./session-actor.js";
import {
  type McpConnection,
  type McpSessionToolDefinition,
  type McpToolContentBlock,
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
  content: McpToolContentBlock[];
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
  // A runtime's own code (snake case, as the memory methods answer) is kept
  // beside the tool code it falls under, so a harness can tell refusals apart.
  if (typeof gatewayCode === "string" && /^[a-z][a-z0-9_]*$/.test(gatewayCode)) {
    return new McpToolError(toolCodeOfReason(gatewayCode), message, gatewayCode);
  }
  return new McpToolError("unavailable", message);
}

/** The tool code a runtime refusal falls under: a name that is not here, an argument that is wrong, or anything else. */
function toolCodeOfReason(reason: string): McpToolErrorCode {
  if (/(?:^|_)(?:not_found|not_here|elsewhere)$/.test(reason)) {
    return "not_found";
  }
  if (/^(?:not_a_|invalid_)|_ambiguous$/.test(reason)) {
    return "invalid_argument";
  }
  return "unavailable";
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

export function mcpToolErrorResult(error: McpToolError): McpCallToolResult {
  return {
    content: [{ type: "text", text: error.message }],
    structuredContent: { code: error.code, ...(error.reason ? { reason: error.reason } : {}), message: error.message },
    isError: true,
  };
}

function stripSymbolKeysValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return [];
    }
    seen.add(value);
    return value.map((item) => stripSymbolKeysValue(item, seen));
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  if (seen.has(value)) {
    return {};
  }
  seen.add(value);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = stripSymbolKeysValue((value as Record<string, unknown>)[key], seen);
  }
  return out;
}

/**
 * Returns a plain string-keyed copy of `record` with all Symbol keys stripped
 * (top-level and nested), without mutating the input. MCP SDK's
 * `CallToolResultSchema` validates `structuredContent` with
 * `z.record(z.string(), z.unknown())`, which rejects Symbol-keyed markers such
 * as `SENSITIVE_TOOL_RESULT` (`T-6a3d8f1c2e95`).
 */
export function stripStructuredSymbolKeys(record: Record<string, unknown>): Record<string, unknown> {
  const seen = new WeakSet<object>([record]);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    out[key] = stripSymbolKeysValue(record[key], seen);
  }
  return out;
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
    const content: McpToolContentBlock[] =
      result.content && result.content.length > 0 ? result.content : [{ type: "text", text: result.text }];
    return {
      content,
      ...(result.structured ? { structuredContent: stripStructuredSymbolKeys(result.structured) } : {}),
    };
  } catch (error) {
    if (error instanceof McpToolError) {
      return mcpToolErrorResult(error);
    }
    log.warn(
      `evt=mcp_tool_failed tool=${toolName} ${who} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return mcpToolErrorResult(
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
  // A key's call runs in no run: the key says whose turn it is (T-1207), by the one rule Arc's endpoint judges an unheld
  // key by: the operator's own harness (its owner switch) inside, any other key outside.
  return await runInTurnUseScope(unheldKeyTurnContext(caller.keyId), () =>
    answerToolCall(
      tool.name,
      `key=${caller.keyId}`,
      async () => await tool.run(createMcpToolContext(tool, caller, dispatch, connection), args),
    ),
  );
}

/** Runs one session tool, for a harness session Player One started; see `answerToolCall`. */
export async function runMcpSessionTool(params: {
  tool: McpSessionToolDefinition;
  actor: McpSessionActor;
  args: Record<string, unknown>;
}): Promise<McpCallToolResult> {
  const { tool, actor, args } = params;
  // A harness session's call runs in no run of this process: its door says whose turn it is for (T-1207), so every key
  // the tool asks for (a search's ranking, a decision, an image, a web search) is judged by that turn.
  return await runInTurnUseScope(mcpSessionTurnUseContext(actor), () =>
    answerToolCall(tool.name, actor.logId, async () => await tool.run({ actor }, args)),
  );
}

/**
 * The turn a harness session's tool call is for:
 * 1. the run its current turn holds in this process (`readHeldRunTurnUseContext`),
 * 2. else an active turn (`turn.runId`) or explicit origin/refusal/job mark on `actor.turn()`, read as a run reads its
 *    own (so an active contact, refused, or scheduled-job turn stays outside/unattended),
 * 3. else, between turns (no held run and an unstamped origin), `sessionTurnUseContext(actor.sessionKey)` — the same
 *    reader `session-agent-tools.ts` uses (operator-origin session row is inside; contact, unknown, or unreadable stays
 *    outside, T-1208).
 *
 * Kept module-private so no external caller can obtain an inside context for an arbitrary `sessionKey` outside
 * `runMcpSessionTool` (which receives a server-authenticated `McpSessionActor`).
 */
function mcpSessionTurnUseContext(actor: Pick<McpSessionActor, "turn" | "sessionKey">): TurnUseContext {
  const turn = actor.turn();
  const held = readHeldRunTurnUseContext(turn.runId);
  if (held) {
    return held;
  }
  if (
    turn.runId !== undefined ||
    turn.origin.origin !== undefined ||
    turn.origin.unreadable === true ||
    turn.origin.unverifiedReason !== undefined ||
    turn.origin.sessionRefused === true ||
    turn.origin.doorDefault === true ||
    (turn.origin.scheduledJobs?.length ?? 0) > 0 ||
    (turn.origin.receivedScheduledJobs?.length ?? 0) > 0
  ) {
    return withTurnPool(turnUseContext(withSessionPassOnMark(turn.origin, actor.sessionKey)), actor.sessionKey);
  }
  return sessionTurnUseContext(actor.sessionKey);
}
