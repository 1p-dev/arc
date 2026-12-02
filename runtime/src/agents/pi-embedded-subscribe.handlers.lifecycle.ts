import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { emitAgentEvent } from "../infra/agent-events.js";
import { createInlineCodeState } from "../markdown/code-spans.js";
import { readAbortReason } from "./abort-reason.js";
import { describeOutputSpentOnThinking, isOutputSpentOnThinking } from "./output-spent-on-thinking.js";
import {
  buildApiErrorObservationFields,
  buildTextObservationFields,
  sanitizeForConsole,
} from "./pi-embedded-error-observation.js";
import { classifyFailoverReason, formatAssistantErrorText } from "./pi-embedded-helpers.js";
import { consumePendingToolMediaReply, hasAssistantVisibleReply } from "./pi-embedded-subscribe.handlers.messages.js";
import type { EmbeddedPiSubscribeContext } from "./pi-embedded-subscribe.handlers.types.js";
import { isAssistantMessage } from "./pi-embedded-utils.js";

export { handleAutoCompactionEnd, handleAutoCompactionStart } from "./pi-embedded-subscribe.handlers.compaction.js";

type AgentEndEvent = Extract<AgentEvent, { type: "agent_end" }>;
type AgentAttemptOutcome = "completed" | "max_tokens" | "aborted" | "failed" | "timeout" | "unknown";

function resolveAttemptOutcome(stopReason: string | undefined): Exclude<AgentAttemptOutcome, "timeout"> {
  switch (stopReason) {
    case "stop":
    case "toolUse":
      return "completed";
    case "length":
      return "max_tokens";
    case "aborted":
      return "aborted";
    case "error":
      return "failed";
    default:
      return "unknown";
  }
}

function summarizeAgentAttempt(ctx: EmbeddedPiSubscribeContext, event: AgentEndEvent, endedAt: number) {
  const assistantMessages = event.messages.filter(isAssistantMessage);
  const lastAssistant = assistantMessages.at(-1);
  const stopReason = lastAssistant?.stopReason;
  const durationMs =
    ctx.state.agentAttemptStartedAt === undefined ? undefined : Math.max(0, endedAt - ctx.state.agentAttemptStartedAt);
  ctx.state.agentAttemptStartedAt = undefined;
  return {
    lastAssistant,
    stopReason,
    outcome: resolveAttemptOutcome(stopReason),
    assistantTurns: assistantMessages.length,
    toolResults: event.messages.filter((message) => message.role === "toolResult").length,
    durationMs,
  };
}

function formatAttemptSummaryForConsole(
  ctx: EmbeddedPiSubscribeContext,
  summary: ReturnType<typeof summarizeAgentAttempt>,
  outcome: AgentAttemptOutcome = summary.outcome,
) {
  const safeRunId = sanitizeForConsole(ctx.params.runId) ?? "-";
  const safeStopReason = sanitizeForConsole(summary.stopReason) ?? "unknown";
  const safeModel = sanitizeForConsole(summary.lastAssistant?.model) ?? "unknown";
  const safeProvider = sanitizeForConsole(summary.lastAssistant?.provider) ?? "unknown";
  const durationSuffix = summary.durationMs === undefined ? "" : ` durationMs=${summary.durationMs}`;
  return (
    `runId=${safeRunId} outcome=${outcome} stopReason=${safeStopReason} ` +
    `provider=${safeProvider}/${safeModel} turns=${summary.assistantTurns} ` +
    `tools=${summary.toolResults}${durationSuffix}`
  );
}

export function handleAgentStart(ctx: EmbeddedPiSubscribeContext) {
  const startedAt = Date.now();
  ctx.state.agentAttemptStartedAt = startedAt;
  ctx.log.debug(`embedded run agent start: runId=${ctx.params.runId}`);
  if (ctx.params.suppressLifecycleEvents) {
    return;
  }
  emitAgentEvent({
    runId: ctx.params.runId,
    stream: "lifecycle",
    data: {
      phase: "start",
      startedAt,
    },
  });
  void ctx.params.onAgentEvent?.({
    stream: "lifecycle",
    data: { phase: "start" },
  });
}

function emitAssistantAttemptErrorLifecycle(
  ctx: EmbeddedPiSubscribeContext,
  error: { error: string; endedAt: number },
) {
  if (ctx.params.suppressLifecycleEvents) {
    return;
  }
  emitAgentEvent({
    runId: ctx.params.runId,
    stream: "lifecycle",
    data: {
      phase: "attempt_error",
      error: error.error,
      endedAt: error.endedAt,
    },
  });
  void ctx.params.onAgentEvent?.({
    stream: "lifecycle",
    data: {
      phase: "attempt_error",
      error: error.error,
    },
  });
}

export function handleAgentEnd(ctx: EmbeddedPiSubscribeContext, event: AgentEndEvent) {
  const endedAt = Date.now();
  const summary = summarizeAgentAttempt(ctx, event, endedAt);
  const { lastAssistant } = summary;
  const isError = summary.outcome === "failed";
  const abortReason = readAbortReason(ctx.params.runAbortSignal?.reason);
  const deferTimeout =
    ctx.params.deferAttemptTimeoutLifecycle === true &&
    (abortReason === "request_timeout" || abortReason === "candidate_timeout" || abortReason === "compaction_timeout");

  if (isError && lastAssistant) {
    const friendlyError = formatAssistantErrorText(lastAssistant, {
      cfg: ctx.params.config,
      sessionKey: ctx.params.sessionKey,
      provider: lastAssistant.provider,
      model: lastAssistant.model,
    });
    const rawError = lastAssistant.errorMessage?.trim();
    const failoverReason = classifyFailoverReason(rawError ?? "");
    const errorText = (friendlyError || lastAssistant.errorMessage || "LLM request failed.").trim();
    const observedError = buildApiErrorObservationFields(rawError);
    const safeErrorText = buildTextObservationFields(errorText).textPreview ?? "LLM request failed.";
    const safeRawErrorPreview = sanitizeForConsole(observedError.rawErrorPreview);
    const rawErrorConsoleSuffix = safeRawErrorPreview ? ` rawError=${safeRawErrorPreview}` : "";
    const attemptSummary = formatAttemptSummaryForConsole(ctx, summary);
    const logMessage =
      `embedded agent attempt failed: ${attemptSummary} error=${safeErrorText}` + rawErrorConsoleSuffix;
    ctx.log.warn(logMessage, {
      event: "embedded_agent_attempt_failed",
      tags: ["error_handling", "lifecycle", "agent_end", "assistant_error"],
      runId: ctx.params.runId,
      outcome: summary.outcome,
      stopReason: summary.stopReason,
      assistantTurns: summary.assistantTurns,
      toolResults: summary.toolResults,
      durationMs: summary.durationMs,
      error: safeErrorText,
      failoverReason,
      model: lastAssistant.model,
      provider: lastAssistant.provider,
      ...observedError,
      consoleMessage: logMessage,
    });
    const lifecycleError = {
      error: safeErrorText,
      endedAt,
    };
    // An assistant `agent_end` belongs to one embedded attempt, not the whole
    // run. The runner may still retry in Pi, refresh OAuth, rotate accounts,
    // downgrade thinking, compact overflow, or move to a fallback model under
    // the same runId. Only the run-level owner may emit terminal `error`.
    emitAssistantAttemptErrorLifecycle(ctx, lifecycleError);
  } else if (isOutputSpentOnThinking(lastAssistant)) {
    // A call that thought through its whole output allowance is a failed
    // attempt, not the run's end: the runner continues it at a lower effort,
    // or fails the run with it named (#87). Ended here as a finish, the chat
    // took the run as done and its manager was told it ended.
    const logMessage =
      "embedded agent attempt spent its output on thinking: " + formatAttemptSummaryForConsole(ctx, summary);
    ctx.log.warn(logMessage, {
      event: "embedded_agent_attempt_output_spent_on_thinking",
      tags: ["lifecycle", "agent_end", "max_tokens"],
      runId: ctx.params.runId,
      outcome: summary.outcome,
      stopReason: summary.stopReason,
      assistantTurns: summary.assistantTurns,
      toolResults: summary.toolResults,
      durationMs: summary.durationMs,
      model: lastAssistant?.model,
      provider: lastAssistant?.provider,
      consoleMessage: logMessage,
    });
    emitAssistantAttemptErrorLifecycle(ctx, { error: describeOutputSpentOnThinking({ efforts: [] }), endedAt });
  } else if (deferTimeout) {
    const data = {
      phase: "attempt_timeout",
      aborted: true,
      stopReason: "timeout",
      abortReason,
    } as const;
    const logMessage =
      `embedded agent attempt timed out: ${formatAttemptSummaryForConsole(ctx, summary, "timeout")} ` +
      `abortReason=${abortReason} terminal=false`;
    ctx.log.debug(logMessage, {
      event: "embedded_agent_attempt_timeout",
      tags: ["lifecycle", "agent_end", "timeout"],
      runId: ctx.params.runId,
      outcome: "timeout",
      stopReason: summary.stopReason,
      abortReason,
      terminal: false,
      assistantTurns: summary.assistantTurns,
      toolResults: summary.toolResults,
      durationMs: summary.durationMs,
      model: lastAssistant?.model,
      provider: lastAssistant?.provider,
      consoleMessage: logMessage,
    });
    if (!ctx.params.suppressLifecycleEvents) {
      emitAgentEvent({
        runId: ctx.params.runId,
        stream: "lifecycle",
        data: { ...data, endedAt },
      });
      void ctx.params.onAgentEvent?.({ stream: "lifecycle", data });
    }
  } else {
    const logMessage = `embedded agent attempt finished: ${formatAttemptSummaryForConsole(ctx, summary)}`;
    ctx.log.debug(logMessage, {
      event: "embedded_agent_attempt_finished",
      tags: ["lifecycle", "agent_end", summary.outcome],
      runId: ctx.params.runId,
      outcome: summary.outcome,
      stopReason: summary.stopReason,
      assistantTurns: summary.assistantTurns,
      toolResults: summary.toolResults,
      durationMs: summary.durationMs,
      model: lastAssistant?.model,
      provider: lastAssistant?.provider,
      consoleMessage: logMessage,
    });
    if (!ctx.params.suppressLifecycleEvents) {
      emitAgentEvent({
        runId: ctx.params.runId,
        stream: "lifecycle",
        data: {
          phase: "end",
          endedAt,
        },
      });
      void ctx.params.onAgentEvent?.({
        stream: "lifecycle",
        data: { phase: "end" },
      });
    }
  }

  ctx.flushBlockReplyBuffer();
  const pendingToolMediaReply = consumePendingToolMediaReply(ctx.state);
  if (pendingToolMediaReply && hasAssistantVisibleReply(pendingToolMediaReply)) {
    ctx.emitBlockReply(pendingToolMediaReply);
  }
  // Flush the reply pipeline so the response reaches the channel before
  // compaction wait blocks the run.  This mirrors the pattern used by
  // handleToolExecutionStart and ensures delivery is not held hostage to
  // long-running compaction (#35074).
  void ctx.params.onBlockReplyFlush?.();

  ctx.state.blockState.thinking = false;
  ctx.state.blockState.final = false;
  ctx.state.blockState.inlineCode = createInlineCodeState();

  if (ctx.state.pendingCompactionRetry > 0) {
    ctx.resolveCompactionRetry();
  } else {
    ctx.maybeResolveCompactionWait();
  }
}
