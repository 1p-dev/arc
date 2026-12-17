import { randomUUID } from "node:crypto";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { resolveGenericPluginHookRunner } from "../engram/runtime-policy.js";
import { type CompactionStartedBy, upsertCompactionReportFromEntry } from "../gateway/compaction-reports-store.js";
import { canonicalSessionKeyForBroadcast } from "../gateway/session-utils.lookup.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { forgetHydratedRecord } from "../search/hydrate/record.runtime.js";
import { closeCompactionActivity, compactionEdgeOutcome, openCompactionActivity } from "./compaction-activity.js";
import {
  appendCompactionStatusToLiveSession,
  type CompactionStatusState,
  isOpenCompactionStatusState,
} from "./compaction-status.js";
import { notifyNativeExecRepoCompaction } from "./exec-repo-nudge-state.js";
import type { EmbeddedPiSubscribeContext } from "./pi-embedded-subscribe.handlers.types.js";
import { armPostCompactionHold } from "./pins/post-compaction-hold.js";
import { forgetRepoRulesTold } from "./repo-rules/told.js";
import { forgetInboxWritingGate } from "./tools/operator/inbox-writing-gate.js";
import { makeZeroUsageSnapshot } from "./usage.js";

function appendDurableCompactionStatus(params: {
  ctx: EmbeddedPiSubscribeContext;
  operationId: string;
  state: CompactionStatusState;
  trigger?: string;
}): void {
  const sessionManager = params.ctx.params.sessionManager;
  if (!sessionManager) {
    return;
  }
  const result = appendCompactionStatusToLiveSession({
    sessionManager,
    agent: params.ctx.params.session.agent,
    operationId: params.operationId,
    state: params.state,
    runId: params.ctx.params.runId,
    ...(params.trigger ? { trigger: params.trigger } : {}),
  });
  // Pi's own compaction does not pass the compaction service, so it announces
  // its episode to the chat here, after the entry, as the service does.
  if (isOpenCompactionStatusState(params.state)) {
    openCompactionActivity({ sessionKey: params.ctx.params.sessionKey, episodeId: params.operationId });
  } else {
    closeCompactionActivity({
      sessionKey: params.ctx.params.sessionKey,
      outcome: compactionEdgeOutcome(params.state),
    });
  }
  if (!result.ok) {
    params.ctx.log.warn(`compaction status entry not written: ${result.error ?? "unknown error"}`);
  } else if (result.error) {
    // Written durably but the live agent did not receive it, so this run's
    // transcript and its in-memory messages have drifted apart. Distinct from
    // "not written" and worth its own line: ok:true alone would hide it.
    params.ctx.log.warn(`compaction status entry diverged from the live agent: ${result.error}`);
  }
}

const activeAutoCompactionTriggers = new WeakMap<EmbeddedPiSubscribeContext, string>();

function autoCompactionStartedBy(trigger: string | undefined): CompactionStartedBy | undefined {
  if (trigger === "overflow" || trigger === "overflow_recovery") {
    return "overflow";
  }
  return trigger === "threshold" ? "trigger" : undefined;
}

export function handleAutoCompactionStart(ctx: EmbeddedPiSubscribeContext, evt?: { reason?: unknown }) {
  ctx.state.compactionInFlight = true;
  const operationId = `${ctx.params.runId}:${randomUUID()}`;
  ctx.state.activeCompactionOperationId = operationId;
  const trigger = typeof evt?.reason === "string" ? evt.reason : undefined;
  if (trigger) {
    activeAutoCompactionTriggers.set(ctx, trigger);
  } else {
    activeAutoCompactionTriggers.delete(ctx);
  }
  appendDurableCompactionStatus({
    ctx,
    operationId,
    state: "running",
    ...(trigger ? { trigger } : {}),
  });
  ctx.ensureCompactionPromise();
  ctx.log.debug(`embedded run compaction start: runId=${ctx.params.runId}`);
  emitAgentEvent({
    runId: ctx.params.runId,
    stream: "compaction",
    data: { phase: "start" },
  });
  void ctx.params.onAgentEvent?.({
    stream: "compaction",
    data: { phase: "start" },
  });

  // Run before_compaction plugin hook (fire-and-forget)
  const hookRunner = resolveGenericPluginHookRunner({
    agentId: ctx.params.agentId,
    load: () => ctx.hookRunner ?? getGlobalHookRunner(),
  });
  if (hookRunner?.hasHooks("before_compaction")) {
    void hookRunner
      .runBeforeCompaction(
        {
          messageCount: ctx.params.session.messages?.length ?? 0,
          messages: ctx.params.session.messages,
          sessionFile: ctx.params.session.sessionFile,
        },
        {
          sessionKey: ctx.params.sessionKey,
        },
      )
      .catch((err) => {
        ctx.log.warn(`before_compaction hook failed: ${String(err)}`);
      });
  }
}

export function handleAutoCompactionEnd(
  ctx: EmbeddedPiSubscribeContext,
  evt: AgentEvent & {
    willRetry?: unknown;
    result?: unknown;
    aborted?: unknown;
    errorMessage?: unknown;
  },
) {
  ctx.state.compactionInFlight = false;
  const willRetry = Boolean(evt.willRetry);
  // Increment counter whenever compaction actually produced a result,
  // regardless of willRetry.  Overflow-triggered compaction sets willRetry=true
  // (the framework retries the LLM request), but the compaction itself succeeded
  // and context was trimmed — the counter must reflect that.  (#38905)
  const hasResult = evt.result != null;
  const wasAborted = Boolean(evt.aborted);
  const status: CompactionStatusState = wasAborted
    ? "cancelled"
    : hasResult
      ? "completed"
      : typeof evt.errorMessage === "string" && evt.errorMessage.trim()
        ? "failed"
        : "skipped";
  const operationId = ctx.state.activeCompactionOperationId;
  const activeTrigger = activeAutoCompactionTriggers.get(ctx);
  activeAutoCompactionTriggers.delete(ctx);
  if (operationId) {
    appendDurableCompactionStatus({ ctx, operationId, state: status });
  }
  ctx.state.activeCompactionOperationId = undefined;
  if (hasResult && !wasAborted) {
    const reportSessionKey = canonicalSessionKeyForBroadcast(ctx.params.sessionKey?.trim());
    const sessionManager = ctx.params.sessionManager;
    if (reportSessionKey && sessionManager && typeof sessionManager.getBranch === "function") {
      try {
        const entry = sessionManager.getBranch().findLast((candidate) => candidate.type === "compaction");
        if (entry) {
          const startedBy = autoCompactionStartedBy(activeTrigger);
          upsertCompactionReportFromEntry(reportSessionKey, entry, startedBy ? { startedBy } : undefined);
        }
      } catch {
        // Best-effort derived cache write-through; never interrupt compaction completion.
      }
    }
    ctx.incrementCompactionCount?.();
    // Pi's own compaction does not pass the compaction service's completed
    // edge, which clears the hydrated search's record; clear it here too.
    void forgetHydratedRecord(ctx.params.sessionKey, { agentId: ctx.params.agentId });
    // The summary keeps neither the rule-file line nor what was read: point to them again.
    forgetRepoRulesTold(ctx.params.sessionKey);
    forgetInboxWritingGate(ctx.params.sessionKey);
    notifyNativeExecRepoCompaction(ctx.params.sessionKey);
    void armPostCompactionHold({
      sessionKey: ctx.params.sessionKey,
      operationId: operationId ?? `pi-auto:${Date.now()}`,
    }).catch(() => undefined);
  }
  if (willRetry) {
    ctx.noteCompactionRetry();
    ctx.resetForCompactionRetry();
    ctx.log.debug(`embedded run compaction retry: runId=${ctx.params.runId}`);
  } else {
    ctx.maybeResolveCompactionWait();
    clearStaleAssistantUsageOnSessionMessages(ctx);
  }
  emitAgentEvent({
    runId: ctx.params.runId,
    stream: "compaction",
    data: { phase: "end", willRetry, completed: hasResult && !wasAborted },
  });
  void ctx.params.onAgentEvent?.({
    stream: "compaction",
    data: { phase: "end", willRetry, completed: hasResult && !wasAborted },
  });

  // Run after_compaction plugin hook (fire-and-forget)
  if (!willRetry) {
    const hookRunnerEnd = resolveGenericPluginHookRunner({
      agentId: ctx.params.agentId,
      load: () => ctx.hookRunner ?? getGlobalHookRunner(),
    });
    if (hookRunnerEnd?.hasHooks("after_compaction")) {
      void hookRunnerEnd
        .runAfterCompaction(
          {
            messageCount: ctx.params.session.messages?.length ?? 0,
            compactedCount: ctx.getCompactionCount(),
            sessionFile: ctx.params.session.sessionFile,
          },
          { sessionKey: ctx.params.sessionKey },
        )
        .catch((err) => {
          ctx.log.warn(`after_compaction hook failed: ${String(err)}`);
        });
    }
  }
}

/** Close the durable status before an active subscription is torn down. */
export function handleAutoCompactionSubscriptionClosed(ctx: EmbeddedPiSubscribeContext): void {
  activeAutoCompactionTriggers.delete(ctx);
  const operationId = ctx.state.activeCompactionOperationId;
  if (!operationId) {
    return;
  }
  appendDurableCompactionStatus({ ctx, operationId, state: "cancelled" });
  ctx.state.activeCompactionOperationId = undefined;
}

function clearStaleAssistantUsageOnSessionMessages(ctx: EmbeddedPiSubscribeContext): void {
  const messages = ctx.params.session.messages;
  if (!Array.isArray(messages)) {
    return;
  }
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const candidate = message as { role?: unknown; usage?: unknown };
    if (candidate.role !== "assistant") {
      continue;
    }
    // pi-coding-agent expects assistant usage to exist when computing context usage.
    // Reset stale snapshots to zeros instead of deleting the field.
    candidate.usage = makeZeroUsageSnapshot();
  }
}
