import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { logDebug, logError, logWarn } from "../logger.js";
import { isPlainObject } from "../utils.js";
import type { ClientToolDefinition } from "./pi-embedded-runner/run/params.js";
import type { HookContext } from "./pi-tools.before-tool-call.js";
import {
  blockedToolCallError,
  isToolWrappedWithBeforeToolCallHook,
  runBeforeToolCallHook,
} from "./pi-tools.before-tool-call.js";
import { normalizeToolName } from "./tool-policy.js";
import { jsonResult, payloadTextResult } from "./tools/common.js";
import { prepareCheckedToolArguments } from "./tools/tool-arguments.js";
import { classifyToolError } from "./tools/tool-error-context.js";
import {
  isGatewayInvalidRequestRefusal,
  isMarkedToolRefusal,
  isThrownPlatformRefusal,
  readToolResultRefusalCode,
  TOOL_REFUSAL_RESULT_FIELD,
} from "./tools/tool-refusal.js";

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
 * The level follows the KIND of failure, and the message does not move: a
 * refusal is the same line at warn, which a census counts separately and a text
 * search still finds. Every other failure -- a thrown bug, a timeout, an
 * `UNAVAILABLE` -- stays at error. A tool that builds a malformed request is
 * still a defect, and warn is where a post-deploy log read looks for it.
 *
 * The verdict itself belongs to `tools/tool-refusal.ts`, which the save_memory
 * nudge reads too: one classification, two consumers, no drift.
 */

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

/**
 * A tool that RETURNS a coded refusal gets the mark the throw path already
 * stamps, so one reader downstream classifies both the same way.
 *
 * THIS is the one place a refusal is recognised, and it is here because here is
 * where the code is still known: the tool has just answered, and nothing has yet
 * flattened, sanitised or re-wrapped what it wrote. Everything downstream --
 * the log level, the save_memory nudge, the per-turn failure store -- reads the
 * mark rather than re-deriving the verdict from output shape. Re-deriving it is
 * how this defect came back three times: `d1bd0f67a` taught a reader
 * `tools_load`'s envelope, `39367d8d3` moved the read ahead of `isError`, and
 * `db1f144b6` taught it the Vault's `ok:false` -- each green, each still
 * misfiring live, because the next tool wrote its result a fourth way.
 *
 * So the mark is taken from the WHOLE result (`readToolResultRefusalCode`),
 * including the text block a tool that attaches no `details` of its own writes
 * its payload into. That is the Vault: `oc-vault-tool.results.ts` hand-builds
 * `{content:[{type:"text", text: JSON}], isError:true}`, so reading `details`
 * alone found nothing to stamp and the nudge kept rendering on
 * `kind_use_only` (`.local/next-stage/mai-probe-int8.md` FAIL 3; the 0.3.210
 * shakedown re-read 3 saw it again on the build that shipped the fix).
 *
 * The vocabulary is `tools/tool-refusal.ts`'s, not this file's, so the mark and
 * the journal's own refusal-versus-fault level cannot drift. Only the envelope
 * is stamped: the text block the model reads is built before this and stays
 * exactly what the tool wrote. A result with no `details` gains one carrying
 * nothing but the mark -- the single fact this boundary knows.
 */
function markReturnedRefusal(result: AgentToolResult<unknown>): AgentToolResult<unknown> {
  const details = result.details;
  if (isMarkedToolRefusal(details) || !readToolResultRefusalCode(result)) {
    return result;
  }
  const existing = details && typeof details === "object" && !Array.isArray(details) ? details : undefined;
  return {
    ...result,
    details: { ...(existing as Record<string, unknown> | undefined), [TOOL_REFUSAL_RESULT_FIELD]: true },
  };
}

function normalizeToolExecutionResult(params: { toolName: string; result: unknown }): AgentToolResult<unknown> {
  const { toolName, result } = params;
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      return markReturnedRefusal(result as AgentToolResult<unknown>);
    }
    logDebug(`tools: ${toolName} returned non-standard result (missing content[]); coercing`);
    const details = "details" in record ? record.details : record;
    const safeDetails = details ?? { status: "ok", tool: toolName };
    const coerced = payloadTextResult(safeDetails);
    const addedToolNames = extractAddedToolNames(record);
    return markReturnedRefusal(addedToolNames ? { ...coerced, addedToolNames } : coerced);
  }
  const safeDetails = result ?? { status: "ok", tool: toolName };
  return markReturnedRefusal(payloadTextResult(safeDetails));
}

function buildToolExecutionErrorResult(params: {
  toolName: string;
  message: string;
  /** A coded platform refusal rather than a fault. Carried on the envelope
   *  because `gatewayCode` does not survive the flattening to a sentence, and
   *  the save_memory nudge reads the envelope, never the thrown error. */
  refusal?: boolean;
}): AgentToolResult<unknown> {
  // Universal producer: every thrown tool error gets a best-effort structured
  // kind, even when the tool author did nothing. Conservative — only attached
  // when classification is confident. See tools/tool-error-context.ts.
  const errorContext = classifyToolError(params.message);
  return jsonResult({
    status: "error",
    tool: params.toolName,
    error: params.message,
    ...(params.refusal ? { [TOOL_REFUSAL_RESULT_FIELD]: true } : {}),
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
      // Every model call is checked here before it runs: the tool's own
      // preparation, then unknown parameters and the schema, answered as a
      // coded `invalid_argument` refusal (`tools/tool-arguments.ts`). A tool
      // with no schema keeps its own preparation and nothing else.
      prepareArguments: tool.parameters
        ? (args: unknown) => prepareCheckedToolArguments(tool, args)
        : tool.prepareArguments,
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
              throw blockedToolCallError(hookOutcome);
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
          // BOTH throw-path vocabularies. `gatewayCode` is how a refused RPC
          // arrives; `PlatformRefusalError` is how a tool that decides for
          // itself says the same thing. The exec gates are the second kind, and
          // until they carried the mark every one of them -- the process
          // inspection grant, the Vault shapes the mediator cannot split, an
          // approval nobody is there to answer, an allowlist miss -- reached
          // here as a bare Error and was recorded as a fault (0.3.212
          // shakedown, abnormality 2).
          const refusal = isGatewayInvalidRequestRefusal(err) || isThrownPlatformRefusal(err);
          // "tools: ..." and not "[tools] ...", which is what the console still
          // renders. logger.ts routes a subsystem-PREFIXED message to the
          // subsystem logger, which writes each sink once at the level it was
          // given; a bracketed message misses that split and goes down the
          // console arm AND the root file logger, so one refusal left two
          // records. The 0.3.208 shakedown of ai.host.example.com read the pair on one
          // channel_pairing refusal -- identical text, 11 ms apart, one INFO and
          // one WARN -- beside this same tool's stack line, which is already
          // prefixed this way and left exactly one.
          const failureLine = `tools: ${normalizedName} failed: ${described.message}`;
          if (refusal) {
            logWarn(failureLine);
          } else {
            logError(failureLine);
          }

          return buildToolExecutionErrorResult({
            toolName: normalizedName,
            message: described.message,
            refusal,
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
          throw blockedToolCallError(outcome);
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
