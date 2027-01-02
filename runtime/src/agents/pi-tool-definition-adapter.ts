import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { logDebug } from "../logger.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isPlainObject } from "../utils.js";
import type { ClientToolDefinition } from "./pi-embedded-runner/run/params.js";
import type { HookContext } from "./pi-tools.before-tool-call.js";
import {
  blockedToolCallError,
  isToolWrappedWithBeforeToolCallHook,
  runBeforeToolCallHook,
} from "./pi-tools.before-tool-call.js";
import { normalizeToolName } from "./tool-policy.js";
import { maskToolResultForChat, type ToolResultMaskScope } from "./tool-result-mask/apply.js";
import { withResultCheck } from "./tool-result-mask/as-written.js";
import { jsonResult, payloadTextResult } from "./tools/common.js";
import { prepareCheckedToolArguments } from "./tools/tool-arguments.js";
import { isToolAbortError, toolErrorResultFromThrown } from "./tools/tool-error-result.js";
import { isMarkedToolRefusal, readToolResultRefusalCode, TOOL_REFUSAL_RESULT_FIELD } from "./tools/tool-refusal.js";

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
    details: {
      ...(existing as Record<string, unknown> | undefined),
      [TOOL_REFUSAL_RESULT_FIELD]: true,
    },
  };
}

const toolRefusalLog = createSubsystemLogger("agents/tools");

export type ToolResultLogContext = {
  runId?: string;
  sessionKey?: string;
  agentId?: string;
};

const MAX_REFUSAL_LOG_TEXT_CHARS = 16_384;
const CONFIRM_RETRY_TAIL_RE = /\s+If you mean to [^.]*?, send the same [\s\S]*$/i;
const CONFIRM_TOKEN_RE = /confirm-[A-Za-z0-9_-]+/g;
const SAFE_REFUSAL_CODE_RE = /^[a-z0-9_.:]{1,64}$/;

const NON_DENIAL_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "computer_not_found",
  "memory_space_not_found",
  "invalid_argument",
  "missing_argument",
  "invalid_request",
  "machine_exists",
  "machines_full",
]);

function normalizeRefusalCodeForLog(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase().replace(CONFIRM_TOKEN_RE, "confirm_redacted").replace(/-/g, "_");
  return normalized.length > 0 && !/\s/.test(normalized) ? normalized : undefined;
}

function safeRefusalCodeForLog(code: string): string {
  return SAFE_REFUSAL_CODE_RE.test(code) ? code : "other";
}

function isConfirmRequiredCode(code: string | undefined, status: string | undefined): boolean {
  if (status === "confirm_required") {
    return true;
  }
  if (!code) {
    return false;
  }
  return code === "confirm_required" || code === "confirm_reason_required" || code.endsWith("_confirm_required");
}

function isDenialCode(code: string | undefined): boolean {
  if (!code) {
    return false;
  }
  return /(?:^|_)(?:denied|forbidden|unauthori[sz]ed|not_allowed|blocked|refused)(?:$|_)/.test(code);
}

/**
 * Only read the tool's own structured envelope (`details`), and parse JSON text
 * blocks in `content` ONLY when `result.isError === true` (which keeps the
 * Vault's hand-built `errorResult` shape). Never parse `content` of a normal
 * tool result: a `read` of a JSON file or `exec` stdout shaped like a refusal
 * must never be treated as a tool refusal or logged.
 */
function extractResultPayloadRecords(result: AgentToolResult<unknown>): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  const root = result as unknown as Record<string, unknown>;
  if (isPlainObject(root.details)) {
    records.push(root.details);
  }
  if (root.isError === true && Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isPlainObject(block) || typeof block.text !== "string") {
        continue;
      }
      const trimmed = block.text.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}") || trimmed.length > MAX_REFUSAL_LOG_TEXT_CHARS) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainObject(parsed)) {
          records.push(parsed);
        }
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
  }
  return records;
}

function measureRefusalReasonLength(raw: string | undefined): number {
  if (!raw) {
    return 0;
  }
  const stripped = raw.replace(CONFIRM_RETRY_TAIL_RE, "").replace(CONFIRM_TOKEN_RE, "");
  return stripped.replace(/\s+/gu, " ").trim().length;
}

function classifyReturnedRefusalForLog(
  result: AgentToolResult<unknown>,
): { outcome: "confirm_required" | "denied"; code: string; reasonLen: number } | undefined {
  const records = extractResultPayloadRecords(result);
  if (records.length === 0) {
    return undefined;
  }
  const rootIsError = (result as { isError?: unknown }).isError === true;
  let status: string | undefined;
  let errorCode: string | undefined;
  let reasonCode: string | undefined;
  let message: string | undefined;
  let indicatesFailure = isMarkedToolRefusal(result.details) || rootIsError;

  for (const record of records) {
    if (!status && typeof record.status === "string" && record.status.trim()) {
      status = normalizeRefusalCodeForLog(record.status);
    }
    if (
      record.ok === false ||
      record.success === false ||
      record.updated === false ||
      record.isError === true ||
      status === "error" ||
      status === "forbidden" ||
      status === "denied" ||
      status === "confirm_required"
    ) {
      indicatesFailure = true;
    }
    if (!errorCode) {
      const nestedErr = record.error;
      const rawCode =
        typeof record.code === "string"
          ? record.code
          : isPlainObject(nestedErr) && typeof nestedErr.code === "string"
            ? nestedErr.code
            : typeof nestedErr === "string" && !/\s/.test(nestedErr.trim())
              ? nestedErr
              : undefined;
      errorCode = normalizeRefusalCodeForLog(rawCode);
    }
    if (!reasonCode && typeof record.reason === "string" && !/\s/.test(record.reason.trim())) {
      reasonCode = normalizeRefusalCodeForLog(record.reason);
    }
    if (!message) {
      if (typeof record.message === "string" && record.message.trim()) {
        message = record.message;
      } else if (typeof record.detail === "string" && record.detail.trim()) {
        message = record.detail;
      } else if (typeof record.error === "string" && record.error.trim() && /\s/.test(record.error.trim())) {
        message = record.error;
      } else if (typeof record.reason === "string" && record.reason.trim() && /\s/.test(record.reason.trim())) {
        message = record.reason;
      }
    }
  }

  const refusalCode =
    isMarkedToolRefusal(result.details) || rootIsError
      ? normalizeRefusalCodeForLog(readToolResultRefusalCode(result))
      : undefined;
  const specificCode =
    errorCode === "access_denied" && reasonCode ? reasonCode : (errorCode ?? refusalCode ?? reasonCode);
  if (!indicatesFailure && !isConfirmRequiredCode(specificCode, status)) {
    return undefined;
  }

  const reasonLen = measureRefusalReasonLength(message);

  if (isConfirmRequiredCode(specificCode, status)) {
    const code = specificCode ?? "confirm_required";
    return { outcome: "confirm_required", code, reasonLen };
  }

  const markedDenied =
    isMarkedToolRefusal(result.details) && (!specificCode || !NON_DENIAL_REFUSAL_CODES.has(specificCode));
  if (status === "denied" || status === "forbidden" || markedDenied || isDenialCode(specificCode)) {
    const code = specificCode ?? status ?? "denied";
    return { outcome: "denied", code, reasonLen };
  }

  return undefined;
}

function logReturnedToolRefusalIfNeeded(
  toolName: string,
  result: AgentToolResult<unknown>,
  logContext?: ToolResultLogContext,
): void {
  const classified = classifyReturnedRefusalForLog(result);
  if (!classified) {
    return;
  }
  const fields: string[] = [
    "evt=tool-refused",
    `tool=${toolName}`,
    `outcome=${classified.outcome}`,
    `code=${safeRefusalCodeForLog(classified.code)}`,
    `reasonLen=${classified.reasonLen}`,
  ];
  if (logContext?.runId?.trim()) {
    fields.push(`runId=${logContext.runId.trim()}`);
  }
  if (logContext?.sessionKey?.trim()) {
    fields.push(`sessionKey=${logContext.sessionKey.trim()}`);
  }
  if (logContext?.agentId?.trim()) {
    fields.push(`agentId=${logContext.agentId.trim()}`);
  }
  toolRefusalLog.warn(fields.join(" "));
}

/**
 * A tool's answer as the model reads it: a result with a `content[]` as it is, anything else (a tool that returns its
 * payload as a plain object) as that payload's text with the payload as its details. Also read by a harness session's
 * MCP (`mcp-server/tools/agent-tool-shape.ts`), so an agent tool answers a harness as it answers its own agent.
 */
export function normalizeToolExecutionResult(params: {
  toolName: string;
  result: unknown;
  logContext?: ToolResultLogContext;
}): AgentToolResult<unknown> {
  const { toolName, result, logContext } = params;
  let normalized: AgentToolResult<unknown>;
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      normalized = markReturnedRefusal(result as AgentToolResult<unknown>);
    } else {
      logDebug(`tools: ${toolName} returned non-standard result (missing content[]); coercing`);
      const details = "details" in record ? record.details : record;
      const safeDetails = details ?? { status: "ok", tool: toolName };
      const coerced = payloadTextResult(safeDetails);
      const addedToolNames = extractAddedToolNames(record);
      normalized = markReturnedRefusal(addedToolNames ? { ...coerced, addedToolNames } : coerced);
    }
  } else {
    const safeDetails = result ?? { status: "ok", tool: toolName };
    normalized = markReturnedRefusal(payloadTextResult(safeDetails));
  }
  logReturnedToolRefusalIfNeeded(toolName, normalized, logContext);
  return normalized;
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

export type ToolExecutedHookEvent = {
  toolName: string;
  toolCallId: string;
  params: unknown;
  result: AgentToolResult<unknown>;
  isError: boolean;
};

/**
 * Tools that change a file. The agent loop runs the calls of one message side
 * by side unless one of them is sequential, so a command sent together with the
 * `write` of the file it uses could start before the file was there. A message
 * with one of these runs its calls one at a time, in the order the model wrote
 * them.
 */
const FILE_CHANGING_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "apply_patch"]);

/**
 * `maskScope` is the chat a run's results belong to. With it, every result is
 * passed through the tool-result mask before the model reads it
 * (`tool-result-mask/`), errors included, since a failing command prints too.
 * Without it (no chat to hold an unmasked copy for, or no `tool_result_unmask`
 * the agent could call) nothing is masked: masking must never trap an agent.
 */
export function toToolDefinitions(
  tools: AnyAgentTool[],
  options: {
    maskScope?: ToolResultMaskScope;
    hookContext?: HookContext;
    /** Awaited post-execute observer (fail-open: errors are logged and never alter the tool result). */
    onToolExecuted?: (event: ToolExecutedHookEvent) => void | Promise<void>;
  } = {},
): ToolDefinition[] {
  const { maskScope, hookContext, onToolExecuted } = options;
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
      // preparation, values sent as text read as their fields' types, then
      // unknown parameters and the schema, answered as a coded
      // `invalid_argument` refusal (`tools/tool-arguments.ts`). A tool with no
      // schema keeps its own preparation and nothing else.
      prepareArguments: tool.parameters
        ? (args: unknown) => prepareCheckedToolArguments(tool, args)
        : tool.prepareArguments,
      executionMode: tool.executionMode ?? (FILE_CHANGING_TOOLS.has(normalizedName) ? "sequential" : undefined),
      execute: async (...args: ToolExecuteArgs): Promise<AgentToolResult<unknown>> => {
        const { toolCallId, params, onUpdate, signal } = splitToolExecuteArgs(args);
        const masked = async (result: AgentToolResult<unknown>): Promise<AgentToolResult<unknown>> =>
          maskScope
            ? await maskToolResultForChat({
                result,
                toolName: normalizedName,
                toolCallId,
                scope: maskScope,
              })
            : result;
        let executeParams = params;
        try {
          if (!beforeHookWrapped) {
            const hookOutcome = await runBeforeToolCallHook({
              toolName: name,
              params,
              toolCallId,
              ctx: hookContext,
            });
            if (hookOutcome.blocked) {
              throw blockedToolCallError(hookOutcome);
            }
            executeParams = hookOutcome.params;
          }
          const rawResult = await withResultCheck(maskScope !== undefined, () =>
            tool.execute(toolCallId, executeParams, signal, onUpdate),
          );
          const result = normalizeToolExecutionResult({
            toolName: normalizedName,
            result: rawResult,
            logContext: hookContext,
          });
          const finalResult = await masked(result);
          if (onToolExecuted) {
            try {
              await onToolExecuted({
                toolName: normalizedName,
                toolCallId,
                params: executeParams,
                result: finalResult,
                isError: (finalResult as { isError?: unknown }).isError === true,
              });
            } catch (hookErr) {
              logDebug(`tools: onToolExecuted hook failed for ${normalizedName}: ${String(hookErr)}`);
            }
          }
          return finalResult;
        } catch (err) {
          if (signal?.aborted || isToolAbortError(err)) {
            throw err;
          }
          return await masked(toolErrorResultFromThrown({ toolName: normalizedName, error: err }));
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
