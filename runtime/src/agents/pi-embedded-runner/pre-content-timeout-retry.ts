import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import { computeBackoff, sleepWithAbort } from "../../infra/backoff.js";
import { buildStreamAbortedAssistantMessage, buildStreamErrorAssistantMessage } from "../stream-message-shared.js";
import { reportHeldEvent } from "./held-stream-progress.js";
import {
  assistantMessageHasOutputOrToolCall,
  DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_ELAPSED_MS,
  DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_RETRIES,
  eventEmitsOutputOrToolCall,
  FAST_UPSTREAM_TIMEOUT_BACKOFF_POLICY,
  isFastUpstreamTimeoutError,
  isPreContentTransientNetworkError,
} from "./pre-content-timeout-retry-policy.js";

export {
  assistantMessageHasOutputOrToolCall,
  attachRetryBudgetRestore,
  createAttemptRetryBudgetCoordinator,
  DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_ELAPSED_MS,
  DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_RETRIES,
  eventEmitsOutputOrToolCall,
  FAST_UPSTREAM_TIMEOUT_BACKOFF_POLICY,
  isFastUpstreamTimeoutError,
  isHttp408TimeoutMessage,
  isPreContentTransientNetworkError,
  type AttemptRetryBudgetCoordinator,
  type RetryBudgetLifecycleSessionLike,
  type RetryBudgetSettingsManagerLike,
} from "./pre-content-timeout-retry-policy.js";

export type PreContentTimeoutRetryEvent = {
  provider: string;
  model: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  elapsedMs: number;
  errorMessage: string;
};

export type PreContentTimeoutRetryExhaustedEvent = {
  provider: string;
  model: string;
  retriesUsed: number;
  maxRetries: number;
  elapsedMs: number;
  errorMessage: string;
};

export type PreContentTimeoutAfterOutputEvent = {
  provider: string;
  model: string;
  elapsedMs: number;
  errorMessage: string;
};

function combineAbortSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a && b) {
    return AbortSignal.any([a, b]);
  }
  return a ?? b;
}

/**
 * Stream wrapper installed inside `wrapStreamFnFirstContentTimeout` so fast
 * pre-output upstream timeouts retry the same model/provider/account 1-2 times
 * with short abortable backoff while the 180s first-content and 5-minute
 * mid-stream stall guards keep immediate failover unchanged.
 *
 * Output/tool-call detection is scoped to the failing call itself: a call that
 * already streamed output or a tool call never silently retries, while a later
 * call in the same turn (after a prior call completed cleanly) still gets its
 * fresh fast-timeout retry budget. The wrapper's retry counter resets after
 * each successful call.
 */
export function wrapStreamFnPreContentTimeoutRetry(
  baseFn: StreamFn,
  opts: {
    maxRetries?: number;
    maxElapsedMs?: number;
    runAbortSignal?: AbortSignal;
    now?: () => number;
    computeDelayMs?: (attempt: number) => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    onCallStart?: () => void;
    /** Skip retrying when an inner wrapper (e.g., loopback connect retry) already exhausted retries for this call. */
    shouldSkipRetry?: () => boolean;
    onRetry?: (event: PreContentTimeoutRetryEvent) => void;
    onRetryExhausted?: (event: PreContentTimeoutRetryExhaustedEvent) => void;
    onTimeoutAfterOutput?: (event: PreContentTimeoutAfterOutputEvent) => void;
  } = {},
): StreamFn {
  const configuredMaxRetries = opts.maxRetries ?? DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_RETRIES;
  const maxRetries = Number.isFinite(configuredMaxRetries) ? Math.max(0, Math.floor(configuredMaxRetries)) : 0;
  const maxElapsedMs = opts.maxElapsedMs ?? DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_ELAPSED_MS;
  const now = opts.now ?? Date.now;
  const computeDelayMs =
    opts.computeDelayMs ?? ((attempt: number) => computeBackoff(FAST_UPSTREAM_TIMEOUT_BACKOFF_POLICY, attempt));
  const sleep = opts.sleep ?? sleepWithAbort;

  // Resets after each successful call so follow-up calls in a multi-step turn
  // get a fresh budget while consecutive failed calls stay bounded.
  let fastTimeoutRetriesUsed = 0;

  const notifySafely = (fn: (() => void) | undefined) => {
    if (!fn) {
      return;
    }
    try {
      fn();
    } catch {
      // Observability hooks must never interrupt stream handling.
    }
  };

  return (model, context, options) => {
    notifySafely(opts.onCallStart);
    const output = createAssistantMessageEventStream();
    const signal = combineAbortSignals(options?.signal, opts.runAbortSignal);
    const callOptions = signal ? { ...options, signal } : options;

    const finishAborted = () => {
      output.push({
        type: "error",
        reason: "aborted",
        error: buildStreamAbortedAssistantMessage({ model, timestamp: now() }),
      });
      output.end();
    };

    const decideRetry = async (failure: {
      error?: unknown;
      message: string;
      callEmitted: boolean;
      assistantMessage?: AssistantMessage;
      elapsedMs: number;
    }): Promise<"retry" | "abort" | "pass_through"> => {
      if (signal?.aborted) {
        return "abort";
      }
      const emitted = failure.callEmitted || assistantMessageHasOutputOrToolCall(failure.assistantMessage);
      const retryableFailure =
        !opts.shouldSkipRetry?.() &&
        (isFastUpstreamTimeoutError({
          error: failure.error,
          message: failure.message,
          elapsedMs: failure.elapsedMs,
          maxElapsedMs,
        }) ||
          isPreContentTransientNetworkError({
            error: failure.error,
            message: failure.message,
            elapsedMs: failure.elapsedMs,
            maxElapsedMs,
          }));

      if (emitted) {
        if (retryableFailure) {
          notifySafely(() =>
            opts.onTimeoutAfterOutput?.({
              provider: model.provider,
              model: model.id,
              elapsedMs: failure.elapsedMs,
              errorMessage: failure.message,
            }),
          );
        }
        return "pass_through";
      }

      if (!retryableFailure) {
        return "pass_through";
      }

      if (fastTimeoutRetriesUsed >= maxRetries) {
        if (fastTimeoutRetriesUsed > 0) {
          notifySafely(() =>
            opts.onRetryExhausted?.({
              provider: model.provider,
              model: model.id,
              retriesUsed: fastTimeoutRetriesUsed,
              maxRetries,
              elapsedMs: failure.elapsedMs,
              errorMessage: failure.message,
            }),
          );
        }
        return "pass_through";
      }

      fastTimeoutRetriesUsed += 1;
      const delayMs = Math.max(0, computeDelayMs(fastTimeoutRetriesUsed));
      notifySafely(() =>
        opts.onRetry?.({
          provider: model.provider,
          model: model.id,
          attempt: fastTimeoutRetriesUsed,
          maxRetries,
          delayMs,
          elapsedMs: failure.elapsedMs,
          errorMessage: failure.message,
        }),
      );

      try {
        await sleep(delayMs, signal);
      } catch {
        return "abort";
      }
      return signal?.aborted ? "abort" : "retry";
    };

    void (async () => {
      while (true) {
        if (signal?.aborted) {
          finishAborted();
          return;
        }
        const attemptStartedAt = now();
        const pendingPreContentEvents: AssistantMessageEvent[] = [];
        let streamedToOutput = false;
        let callEmitted = false;
        const flushPending = () => {
          while (pendingPreContentEvents.length > 0) {
            output.push(pendingPreContentEvents.shift()!);
          }
        };

        try {
          const upstream = await baseFn(model, context, callOptions);
          let retryRequested = false;

          for await (const event of upstream) {
            if (event.type === "error") {
              if (event.reason === "aborted" || signal?.aborted) {
                flushPending();
                output.push(event);
                output.end();
                return;
              }
              if (eventEmitsOutputOrToolCall(event)) {
                callEmitted = true;
              }
              const action = await decideRetry({
                message: event.error.errorMessage ?? "",
                callEmitted,
                assistantMessage: event.error,
                elapsedMs: Math.max(0, now() - attemptStartedAt),
              });
              if (action === "retry") {
                retryRequested = true;
                break;
              }
              if (action === "abort") {
                finishAborted();
                return;
              }
              flushPending();
              output.push(event);
              output.end();
              return;
            }

            if (event.type === "done") {
              fastTimeoutRetriesUsed = 0;
              flushPending();
              output.push(event);
              output.end();
              return;
            }

            if (eventEmitsOutputOrToolCall(event)) {
              callEmitted = true;
              streamedToOutput = true;
              flushPending();
              output.push(event);
              continue;
            }

            if (streamedToOutput || fastTimeoutRetriesUsed >= maxRetries) {
              streamedToOutput = true;
              flushPending();
              output.push(event);
            } else {
              pendingPreContentEvents.push(event);
              reportHeldEvent(options, event);
            }
          }

          if (retryRequested) {
            continue;
          }

          const result = await upstream.result();
          if (result.stopReason === "error" && !signal?.aborted) {
            if (assistantMessageHasOutputOrToolCall(result)) {
              callEmitted = true;
            }
            const action = await decideRetry({
              message: result.errorMessage ?? "",
              callEmitted,
              assistantMessage: result,
              elapsedMs: Math.max(0, now() - attemptStartedAt),
            });
            if (action === "retry") {
              continue;
            }
            if (action === "abort") {
              finishAborted();
              return;
            }
          } else if (result.stopReason !== "aborted") {
            fastTimeoutRetriesUsed = 0;
          }
          flushPending();
          output.end(result);
          return;
        } catch (error) {
          if (signal?.aborted) {
            finishAborted();
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          const action = await decideRetry({
            error,
            message,
            callEmitted,
            elapsedMs: Math.max(0, now() - attemptStartedAt),
          });
          if (action === "retry") {
            continue;
          }
          if (action === "abort") {
            finishAborted();
            return;
          }
          flushPending();
          output.push({
            type: "error",
            reason: "error",
            error: buildStreamErrorAssistantMessage({
              model,
              errorMessage: message,
              timestamp: now(),
            }),
          });
          output.end();
          return;
        }
      }
    })();

    return output;
  };
}
