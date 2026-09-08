import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { ErrorCodes } from "../gateway/protocol/schema/error-codes.js";
import { logDebug, logError, logWarn } from "../logger.js";
import { isPlainObject } from "../utils.js";
import type { ClientToolDefinition } from "./pi-embedded-runner/run/params.js";
import type { HookContext } from "./pi-tools.before-tool-call.js";
import { isToolWrappedWithBeforeToolCallHook, runBeforeToolCallHook } from "./pi-tools.before-tool-call.js";
import { normalizeToolName } from "./tool-policy.js";
import { jsonResult, payloadTextResult } from "./tools/common.js";
import { classifyToolError } from "./tools/tool-error-context.js";

type AnyAgentTool = AgentTool;

type ToolExecuteArgsCurrent = [
  string,
  unknown,
  AbortSignal | undefined,
  AgentToolUpdateCallback<unknown> | undefined,
  unknown,
];
type ToolExecuteArgsLegacy = [
  string,
  unknown,
  AgentToolUpdateCallback<unknown> | undefined,
  unknown,
  AbortSignal | undefined,
];
type ToolExecuteArgs = ToolDefinition["execute"] extends (...args: infer P) => unknown ? P : ToolExecuteArgsCurrent;
type ToolExecuteArgsAny = ToolExecuteArgs | ToolExecuteArgsLegacy | ToolExecuteArgsCurrent;

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === "object" && value !== null && "aborted" in value;
}

function isLegacyToolExecuteArgs(args: ToolExecuteArgsAny): args is ToolExecuteArgsLegacy {
  const third = args[2];
  const fifth = args[4];
  if (typeof third === "function") {
    return true;
  }
  return isAbortSignal(fifth);
}

/**
 * Did the gateway refuse the ARGUMENTS rather than fail at the work?
 *
 * `INVALID_REQUEST` is the runtime's answer to a caller who asked for something
 * that is not askable -- `channel_pairing` with `channel: "telegram"` on a
 * tenant configured for WhatsApp and Discord answers
 * `Invalid channel: telegram (expected one of: whatsapp, discord)`. The sentence
 * is correct and the tool behaved correctly; only the model's argument was
 * wrong. Logged at error, as every tool failure was, an honest refusal reads as
 * a fault in a log census -- it did on ai.host.example.com 0.3.206 (abnormality 5),
 * twice.
 *
 * So the level follows the kind of failure, and the message does not move: the
 * line is the same text at warn, which a census counts separately and a text
 * search still finds. Every other failure -- a thrown bug, a timeout, an
 * `UNAVAILABLE` -- stays at error. A tool that builds a malformed request is
 * still a defect, and warn is where a post-deploy log read looks for it.
 *
 * `gatewayCode` is how a refusal's code reaches a caller
 * (`gateway/client.ts`, `gateway/server-plugins.ts`), read structurally because
 * the error class it rides on is not exported.
 */
function isGatewayInvalidRequestRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  return (err as { gatewayCode?: unknown }).gatewayCode === ErrorCodes.INVALID_REQUEST;
}

function describeToolExecutionError(err: unknown): {
  message: string;
  stack?: string;
} {
  if (err instanceof Error) {
    const message = err.message?.trim() ? err.message : String(err);
    return { message, stack: err.stack };
  }
  return { message: String(err) };
}

// pi 0.8x deferred tool loading: a tool result may name tools that became
// available from this transcript point (tools_load returns the loaded names).
// The loop copies AgentToolResult.addedToolNames onto the ToolResultMessage,
// which lets the Anthropic serializer declare those tools with defer_loading
// and keep the cached prefix intact. Lift the field when a tool returns it in
// a coerced (non-standard) result shape.
function extractAddedToolNames(record: Record<string, unknown>): string[] | undefined {
  const raw = record.addedToolNames;
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const names = raw.filter((name): name is string => typeof name === "string" && name.trim().length > 0);
  return names.length > 0 ? names : undefined;
}

function normalizeToolExecutionResult(params: { toolName: string; result: unknown }): AgentToolResult<unknown> {
  const { toolName, result } = params;
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      return result as AgentToolResult<unknown>;
    }
    logDebug(`tools: ${toolName} returned non-standard result (missing content[]); coercing`);
    const details = "details" in record ? record.details : record;
    const safeDetails = details ?? { status: "ok", tool: toolName };
    const coerced = payloadTextResult(safeDetails);
    const addedToolNames = extractAddedToolNames(record);
    return addedToolNames ? { ...coerced, addedToolNames } : coerced;
  }
  const safeDetails = result ?? { status: "ok", tool: toolName };
  return payloadTextResult(safeDetails);
}

function buildToolExecutionErrorResult(params: { toolName: string; message: string }): AgentToolResult<unknown> {
  // Universal producer: every thrown tool error gets a best-effort structured
  // kind, even when the tool author did nothing. Conservative — only attached
  // when classification is confident. See tools/tool-error-context.ts.
  const errorContext = classifyToolError(params.message);
  return jsonResult({
    status: "error",
    tool: params.toolName,
    error: params.message,
    ...(errorContext ? { errorContext } : {}),
  });
}

function splitToolExecuteArgs(args: ToolExecuteArgsAny): {
  toolCallId: string;
  params: unknown;
  onUpdate: AgentToolUpdateCallback<unknown> | undefined;
  signal: AbortSignal | undefined;
} {
  if (isLegacyToolExecuteArgs(args)) {
    const [toolCallId, params, onUpdate, _ctx, signal] = args;
    return {
      toolCallId,
      params,
      onUpdate,
      signal,
    };
  }
  const [toolCallId, params, signal, onUpdate] = args;
  return {
    toolCallId,
    params,
    onUpdate,
    signal,
  };
}

export function toToolDefinitions(tools: AnyAgentTool[]): ToolDefinition[] {
  return tools.map((tool) => {
    const name = tool.name || "tool";
    const normalizedName = normalizeToolName(name);
    const beforeHookWrapped = isToolWrappedWithBeforeToolCallHook(tool);
    return {
      name,
      label: tool.label ?? name,
      description: tool.description ?? "",
      parameters: tool.parameters,
      constrainedSampling: tool.constrainedSampling,
      prepareArguments: tool.prepareArguments,
      executionMode: tool.executionMode,
      execute: async (...args: ToolExecuteArgs): Promise<AgentToolResult<unknown>> => {
        const { toolCallId, params, onUpdate, signal } = splitToolExecuteArgs(args);
        let executeParams = params;
        try {
          if (!beforeHookWrapped) {
            const hookOutcome = await runBeforeToolCallHook({
              toolName: name,
              params,
              toolCallId,
            });
            if (hookOutcome.blocked) {
              throw new Error(hookOutcome.reason);
            }
            executeParams = hookOutcome.params;
          }
          const rawResult = await tool.execute(toolCallId, executeParams, signal, onUpdate);
          const result = normalizeToolExecutionResult({
            toolName: normalizedName,
            result: rawResult,
          });
          return result;
        } catch (err) {
          if (signal?.aborted) {
            throw err;
          }
          const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
          if (name === "AbortError") {
            throw err;
          }
          const described = describeToolExecutionError(err);
          if (described.stack && described.stack !== described.message) {
            logDebug(`tools: ${normalizedName} failed stack:\n${described.stack}`);
          }
          const failureLine = `[tools] ${normalizedName} failed: ${described.message}`;
          if (isGatewayInvalidRequestRefusal(err)) {
            logWarn(failureLine);
          } else {
            logError(failureLine);
          }

          return buildToolExecutionErrorResult({
            toolName: normalizedName,
            message: described.message,
          });
        }
      },
    } satisfies ToolDefinition;
  });
}

// Convert client tools (OpenResponses hosted tools) to ToolDefinition format
// These tools are intercepted to return a "pending" result instead of executing
export function toClientToolDefinitions(
  tools: ClientToolDefinition[],
  onClientToolCall?: (toolName: string, params: Record<string, unknown>) => void,
  hookContext?: HookContext,
): ToolDefinition[] {
  return tools.map((tool) => {
    const func = tool.function;
    return {
      name: func.name,
      label: func.name,
      description: func.description ?? "",
      parameters: func.parameters as ToolDefinition["parameters"],
      execute: async (...args: ToolExecuteArgs): Promise<AgentToolResult<unknown>> => {
        const { toolCallId, params } = splitToolExecuteArgs(args);
        const outcome = await runBeforeToolCallHook({
          toolName: func.name,
          params,
          toolCallId,
          ctx: hookContext,
        });
        if (outcome.blocked) {
          throw new Error(outcome.reason);
        }
        const adjustedParams = outcome.params;
        const paramsRecord = isPlainObject(adjustedParams) ? adjustedParams : {};
        // Notify handler that a client tool was called
        if (onClientToolCall) {
          onClientToolCall(func.name, paramsRecord);
        }
        // Return a pending result - the client will execute this tool
        return jsonResult({
          status: "pending",
          tool: func.name,
          message: "Tool execution delegated to client",
        });
      },
    } satisfies ToolDefinition;
  });
}
