import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
} from "@earendil-works/pi-ai";

export const DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS = 180_000;

export type ProviderFirstContentTimeoutEvent = {
  provider: string;
  model: string;
  timeoutMs: number;
  message: string;
};

export function resolveProviderFirstContentTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENCLAW_PROVIDER_FIRST_CONTENT_TIMEOUT_MS?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS;
}

export function formatProviderFirstContentStallMessage(timeoutMs: number): string {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  // Keep "timeout" out of this text. Pi retries every timeout-shaped error
  // inside the same model, which would multiply the stall before Easy can
  // move to the next fallback candidate.
  return `Provider response stalled before first content (${seconds}s).`;
}

// pi 0.61.1 turned an instantly-closed empty 200 stream into an error ("...
// without sending any chunks"), which classified as a retryable timeout. pi
// 0.8x returns an empty successful message instead, which would end the turn
// silently with no failover. Zero content AND zero usage distinguishes the
// pathological empty stream from a legitimately empty completion (which still
// carries input-token usage from the provider's start event).
export function formatEmptyProviderResponseMessage(provider: string): string {
  return `Provider ${provider} response ended without sending any chunks.`;
}

function isEmptyProviderResponse(message: AssistantMessage | undefined): boolean {
  if (!message || message.stopReason !== "stop") {
    return false;
  }
  if (message.content.length > 0) {
    return false;
  }
  const usage = message.usage;
  if (!usage) {
    return true;
  }
  return usage.input === 0 && usage.output === 0 && usage.totalTokens === 0;
}

function isMeaningfulProviderEvent(event: AssistantMessageEvent): boolean {
  switch (event.type) {
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return event.delta.length > 0;
    case "text_end":
    case "thinking_end":
      return event.content.length > 0;
    case "toolcall_end":
    case "done":
    case "error":
      return true;
    case "start":
    case "text_start":
    case "thinking_start":
    case "toolcall_start":
      return false;
  }
}

/**
 * Bound each provider call until it emits meaningful content. The provider's
 * bare `start` event does not count: Codex emits it as soon as a WebSocket
 * request is sent, before the server has produced a response.
 *
 * The private abort signal releases the stalled transport. The wrapper emits a
 * provider error while Pi's own run signal remains active, so the outer
 * model-fallback chain can select the next candidate. Tool execution and the
 * remainder of a stream that has begun producing content are unbounded.
 */
export function wrapStreamFnFirstContentTimeout(
  baseFn: StreamFn,
  opts: {
    timeoutMs?: number;
    onTimeout?: (event: ProviderFirstContentTimeoutEvent) => void;
  } = {},
): StreamFn {
  const timeoutMs = opts.timeoutMs ?? resolveProviderFirstContentTimeoutMs();
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return baseFn;
  }

  return (model, context, options) => {
    const output = createAssistantMessageEventStream();
    const transportAbort = new AbortController();
    const parentSignal = options?.signal;
    const signal = parentSignal
      ? AbortSignal.any([parentSignal, transportAbort.signal])
      : transportAbort.signal;
    const message = formatProviderFirstContentStallMessage(timeoutMs);
    const timeoutError = new Error(message);
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    let latestPartial: AssistantMessage | undefined;

    const onParentAbort = () => clearDeadline();
    const clearDeadline = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      parentSignal?.removeEventListener("abort", onParentAbort);
    };

    const buildErrorMessage = (
      error: unknown,
      stopReason: "error" | "aborted",
    ): AssistantMessage => ({
      role: "assistant",
      content: latestPartial?.content ?? [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: latestPartial?.usage ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      errorMessage: error instanceof Error ? error.message : String(error),
      timestamp: Date.now(),
    });

    const finishWithError = (error: unknown, stopReason: "error" | "aborted") => {
      if (settled) {
        return;
      }
      settled = true;
      clearDeadline();
      output.push({
        type: "error",
        reason: stopReason,
        error: buildErrorMessage(error, stopReason),
      });
      output.end();
    };

    if (!parentSignal?.aborted) {
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });
      timer = setTimeout(() => {
        if (parentSignal?.aborted || settled) {
          clearDeadline();
          return;
        }
        settled = true;
        clearDeadline();
        transportAbort.abort(timeoutError);
        try {
          opts.onTimeout?.({
            provider: model.provider,
            model: model.id,
            timeoutMs,
            message,
          });
        } catch {
          // Diagnostics must not prevent the provider call from being released.
        }
        output.push({
          type: "error",
          reason: "error",
          error: buildErrorMessage(timeoutError, "error"),
        });
        output.end();
      }, timeoutMs);
    }

    void (async () => {
      try {
        const upstream = await baseFn(model, context, { ...options, signal });
        for await (const event of upstream) {
          if (settled) {
            return;
          }
          if ("partial" in event) {
            latestPartial = event.partial;
          }
          if (isMeaningfulProviderEvent(event)) {
            clearDeadline();
          }
          if (event.type === "done" && isEmptyProviderResponse(event.message)) {
            finishWithError(new Error(formatEmptyProviderResponseMessage(model.provider)), "error");
            return;
          }
          output.push(event);
          if (event.type === "done" || event.type === "error") {
            settled = true;
            clearDeadline();
            output.end();
            return;
          }
        }

        if (!settled) {
          const result = await upstream.result();
          settled = true;
          clearDeadline();
          output.end(result);
        }
      } catch (error) {
        finishWithError(error, parentSignal?.aborted ? "aborted" : "error");
      }
    })();

    return output;
  };
}
