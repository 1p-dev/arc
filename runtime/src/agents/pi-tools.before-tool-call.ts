import type { ToolLoopDetectionConfig } from "../config/types.tools.js";
import type { SessionState } from "../logging/diagnostic-session-state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { isSoftwareSessionKey } from "../sessions/session-key-utils.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { createLazyRuntimeSurface } from "../shared/lazy-runtime.js";
import { isPlainObject } from "../utils.js";
import { normalizeToolName } from "./tool-policy.js";
import type { AnyAgentTool } from "./tools/common.js";
import {
  checkOutsideTurnToolCall,
  describeOutsideTurnRefusal,
  isOutsideTurnForGate,
} from "./tools/policy/outside-turn-gate.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";

export type HookContext = {
  agentId?: string;
  sessionKey?: string;
  /** Ephemeral session UUID, regenerated when the chat is reset. */
  sessionId?: string;
  runId?: string;
  loopDetection?: ToolLoopDetectionConfig;
  /** Keep native loop protection but bypass general plugin parameter/block hooks. */
  skipPluginHooks?: boolean;
  /** Enforce the outside-turn dispatch gate even when no runId is held (door calls, skill commands, wrapped tools). */
  enforceOutsideTurnGate?: boolean;
  /** Resolved turn origin for direct dispatch paths without a held runId (e.g. skill tool commands). */
  turnOrigin?: TurnOrigin;
  /** Explicit owner authorization from the external door (gateway token/password on `/tools/invoke`). */
  ownerAuthorized?: boolean;
  /** Turn use context when no runId is held (e.g. session MCP door `sessionTurnUseContext`). */
  useContext?: TurnUseContext;
  /** Whether the calling agent is sandboxed/jailed (keeps its own jail unchanged). */
  sandboxed?: boolean;
};

type HookOutcome = { blocked: true; reason: string; code?: string } | { blocked: false; params: unknown };

/**
 * A block is the platform answering, not the tool failing: the loop detector
 * stopping a runaway call, a plugin hook denying one. It is thrown as a
 * refusal so the tool boundary stamps the mark on the result it builds, logs
 * the line at warn, and the save_memory nudge stays quiet. Thrown as a plain
 * Error it read as a fault: every call the circuit breaker blocked in the
 * 0.3.244 shakedown of tenant-1a2b3c4e carried "distil the failure ... call
 * save_memory({ skill, lesson })" and re-armed the MANDATORY save warning in
 * the next prompt (abnormality 4) -- an instruction to write a durable note
 * about the platform doing its job. The reason reaches the model unchanged.
 */
export function blockedToolCallError(outcome: { reason: string; code?: string }): PlatformRefusalError {
  return new PlatformRefusalError(outcome.reason, outcome.code ? { code: outcome.code } : undefined);
}

const log = createSubsystemLogger("agents/tools");
const BEFORE_TOOL_CALL_WRAPPED = Symbol("beforeToolCallWrapped");
const adjustedParamsByToolCallId = new Map<string, unknown>();
const MAX_TRACKED_ADJUSTED_PARAMS = 1024;
const LOOP_WARNING_BUCKET_SIZE = 10;
const MAX_LOOP_WARNING_KEYS = 256;

const loadBeforeToolCallRuntime = createLazyRuntimeSurface(
  () => import("./pi-tools.before-tool-call.runtime.js"),
  ({ beforeToolCallRuntime }) => beforeToolCallRuntime,
);

function buildAdjustedParamsKey(params: { runId?: string; toolCallId: string }): string {
  if (params.runId && params.runId.trim()) {
    return `${params.runId}:${params.toolCallId}`;
  }
  return params.toolCallId;
}

function shouldEmitLoopWarning(state: SessionState, warningKey: string, count: number): boolean {
  if (!state.toolLoopWarningBuckets) {
    state.toolLoopWarningBuckets = new Map();
  }
  const bucket = Math.floor(count / LOOP_WARNING_BUCKET_SIZE);
  const lastBucket = state.toolLoopWarningBuckets.get(warningKey) ?? 0;
  if (bucket <= lastBucket) {
    return false;
  }
  state.toolLoopWarningBuckets.set(warningKey, bucket);
  if (state.toolLoopWarningBuckets.size > MAX_LOOP_WARNING_KEYS) {
    const oldest = state.toolLoopWarningBuckets.keys().next().value;
    if (oldest) {
      state.toolLoopWarningBuckets.delete(oldest);
    }
  }
  return true;
}

async function recordLoopOutcome(args: {
  ctx?: HookContext;
  toolName: string;
  toolParams: unknown;
  toolCallId?: string;
  result?: unknown;
  error?: unknown;
}): Promise<void> {
  if (!args.ctx?.sessionKey) {
    return;
  }
  try {
    const { getDiagnosticSessionState, recordToolCallOutcome } = await loadBeforeToolCallRuntime();
    const sessionState = getDiagnosticSessionState({
      sessionKey: args.ctx.sessionKey,
      sessionId: args.ctx?.agentId,
    });
    recordToolCallOutcome(sessionState, {
      toolName: args.toolName,
      toolParams: args.toolParams,
      toolCallId: args.toolCallId,
      result: args.result,
      error: args.error,
      config: args.ctx.loopDetection,
    });
  } catch (err) {
    log.warn(`tool loop outcome tracking failed: tool=${args.toolName} error=${String(err)}`);
  }
}

export async function runBeforeToolCallHook(args: {
  toolName: string;
  params: unknown;
  toolCallId?: string;
  ctx?: HookContext;
}): Promise<HookOutcome> {
  const toolName = normalizeToolName(args.toolName || "tool");
  const params = args.params;

  const shouldCheckOutsideTurn =
    args.ctx?.runId !== undefined ||
    args.ctx?.turnOrigin !== undefined ||
    args.ctx?.enforceOutsideTurnGate === true ||
    args.ctx?.useContext !== undefined ||
    args.ctx?.ownerAuthorized !== undefined;
  if (shouldCheckOutsideTurn) {
    const verdict = checkOutsideTurnToolCall({
      toolName,
      params,
      agentId: args.ctx?.agentId,
      sessionKey: args.ctx?.sessionKey,
      runId: args.ctx?.runId,
      turnOrigin: args.ctx?.turnOrigin,
      ownerAuthorized: args.ctx?.ownerAuthorized,
      useContext: args.ctx?.useContext,
      sandboxed: args.ctx?.sandboxed,
    });
    if (!verdict.allowed) {
      // One line per refusal, so a turn wrongly read as outside shows in the log and not only in its transcript.
      log.info(
        `evt=outside-turn-refused tool=${toolName} runId=${args.ctx?.runId?.trim() || "none"} ` +
          `sessionKey=${args.ctx?.sessionKey?.trim() || "none"} agentId=${args.ctx?.agentId?.trim() || "none"} ` +
          describeOutsideTurnRefusal({
            turnOrigin: args.ctx?.turnOrigin,
            runId: args.ctx?.runId,
            useContext: args.ctx?.useContext,
          }),
      );
      return {
        blocked: true,
        code: verdict.code,
        reason: verdict.reason,
      };
    }
  }

  if (args.ctx?.sessionKey) {
    const { getDiagnosticSessionState, logToolLoopAction, detectToolCallLoop, recordToolCall } =
      await loadBeforeToolCallRuntime();
    const sessionState = getDiagnosticSessionState({
      sessionKey: args.ctx.sessionKey,
      sessionId: args.ctx?.agentId,
    });

    const loopResult = detectToolCallLoop(sessionState, toolName, params, args.ctx.loopDetection);

    if (loopResult.stuck) {
      if (loopResult.level === "critical") {
        log.error(`Blocking ${toolName} due to critical loop: ${loopResult.message}`);
        logToolLoopAction({
          sessionKey: args.ctx.sessionKey,
          sessionId: args.ctx?.agentId,
          toolName,
          level: "critical",
          action: "block",
          detector: loopResult.detector,
          count: loopResult.count,
          message: loopResult.message,
          pairedToolName: loopResult.pairedToolName,
        });
        return {
          blocked: true,
          reason: loopResult.message,
        };
      } else {
        const warningKey = loopResult.warningKey ?? `${loopResult.detector}:${toolName}`;
        if (shouldEmitLoopWarning(sessionState, warningKey, loopResult.count)) {
          log.warn(`Loop warning for ${toolName}: ${loopResult.message}`);
          logToolLoopAction({
            sessionKey: args.ctx.sessionKey,
            sessionId: args.ctx?.agentId,
            toolName,
            level: "warning",
            action: "warn",
            detector: loopResult.detector,
            count: loopResult.count,
            message: loopResult.message,
            pairedToolName: loopResult.pairedToolName,
          });
        }
      }
    }

    recordToolCall(sessionState, toolName, params, args.toolCallId, args.ctx.loopDetection);
  }

  if (args.ctx?.skipPluginHooks) {
    return { blocked: false, params };
  }

  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("before_tool_call")) {
    return { blocked: false, params: args.params };
  }

  try {
    const normalizedParams = isPlainObject(params) ? params : {};
    const toolContext = {
      toolName,
      ...(args.ctx?.agentId ? { agentId: args.ctx.agentId } : {}),
      ...(args.ctx?.sessionKey ? { sessionKey: args.ctx.sessionKey } : {}),
      ...(args.ctx?.sessionId ? { sessionId: args.ctx.sessionId } : {}),
      ...(args.ctx?.runId ? { runId: args.ctx.runId } : {}),
      ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
    };
    const hookResult = await hookRunner.runBeforeToolCall(
      {
        toolName,
        params: normalizedParams,
        ...(args.ctx?.runId ? { runId: args.ctx.runId } : {}),
        ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
      },
      toolContext,
    );

    if (hookResult?.block) {
      return {
        blocked: true,
        reason: hookResult.blockReason || "Tool call blocked by plugin hook",
      };
    }

    if (hookResult?.params && isPlainObject(hookResult.params)) {
      if (isPlainObject(params)) {
        return { blocked: false, params: { ...params, ...hookResult.params } };
      }
      return { blocked: false, params: hookResult.params };
    }
  } catch (err) {
    const toolCallId = args.toolCallId ? ` toolCallId=${args.toolCallId}` : "";
    log.warn(`before_tool_call hook failed: tool=${toolName}${toolCallId} error=${String(err)}`);
  }

  return { blocked: false, params };
}

export function wrapToolWithBeforeToolCallHook(tool: AnyAgentTool, ctx?: HookContext): AnyAgentTool {
  const execute = tool.execute;
  if (!execute) {
    return tool;
  }
  const toolName = tool.name || "tool";
  const wrappedTool: AnyAgentTool = {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const outcome = await runBeforeToolCallHook({
        toolName,
        params,
        toolCallId,
        ctx,
      });
      if (outcome.blocked) {
        throw blockedToolCallError(outcome);
      }
      if (toolCallId) {
        const adjustedParamsKey = buildAdjustedParamsKey({ runId: ctx?.runId, toolCallId });
        adjustedParamsByToolCallId.set(adjustedParamsKey, outcome.params);
        if (adjustedParamsByToolCallId.size > MAX_TRACKED_ADJUSTED_PARAMS) {
          const oldest = adjustedParamsByToolCallId.keys().next().value;
          if (oldest) {
            adjustedParamsByToolCallId.delete(oldest);
          }
        }
      }
      const normalizedToolName = normalizeToolName(toolName || "tool");
      const shouldCheckOutsideTurn =
        ctx?.runId !== undefined ||
        ctx?.turnOrigin !== undefined ||
        ctx?.enforceOutsideTurnGate === true ||
        ctx?.useContext !== undefined ||
        ctx?.ownerAuthorized !== undefined;
      const shouldShortenResult =
        ctx?.sandboxed === true ||
        (shouldCheckOutsideTurn && ctx !== undefined && isOutsideTurnForGate(ctx)) ||
        (ctx?.sessionKey !== undefined && isSoftwareSessionKey(ctx.sessionKey));
      try {
        const rawResult = await execute(toolCallId, outcome.params, signal, onUpdate);
        const result = shouldShortenResult ? shortenOwnerFailureIn(rawResult) : rawResult;
        await recordLoopOutcome({
          ctx,
          toolName: normalizedToolName,
          toolParams: outcome.params,
          toolCallId,
          result,
        });
        return result;
      } catch (err) {
        await recordLoopOutcome({
          ctx,
          toolName: normalizedToolName,
          toolParams: outcome.params,
          toolCallId,
          error: err,
        });
        throw err;
      }
    },
  };
  Object.defineProperty(wrappedTool, BEFORE_TOOL_CALL_WRAPPED, {
    value: true,
    enumerable: true,
  });
  return wrappedTool;
}

export function isToolWrappedWithBeforeToolCallHook(tool: AnyAgentTool): boolean {
  const taggedTool = tool as unknown as Record<symbol, unknown>;
  return taggedTool[BEFORE_TOOL_CALL_WRAPPED] === true;
}

export function consumeAdjustedParamsForToolCall(toolCallId: string, runId?: string): unknown {
  const adjustedParamsKey = buildAdjustedParamsKey({ runId, toolCallId });
  const params = adjustedParamsByToolCallId.get(adjustedParamsKey);
  adjustedParamsByToolCallId.delete(adjustedParamsKey);
  return params;
}

export const __testing = {
  BEFORE_TOOL_CALL_WRAPPED,
  buildAdjustedParamsKey,
  adjustedParamsByToolCallId,
  runBeforeToolCallHook,
  isPlainObject,
};
