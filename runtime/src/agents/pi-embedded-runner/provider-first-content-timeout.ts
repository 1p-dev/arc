import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import { routerTraceOf } from "../providers/cliproxy-trace.js";
import {
  carryInternalServedModel,
  readInternalServedModel,
  readStreamAuthProfileId,
  scrubPlanErrorMessageForModel,
} from "../providers/served-model-capture.js";
import { withHeldEventListener } from "./held-stream-progress.js";

export const DEFAULT_PROVIDER_FIRST_CONTENT_TIMEOUT_MS = 180_000;

/**
 * How long a provider stream that has started may go without producing a
 * single event before the attempt ends as a stall (#778).
 *
 * Any event re-arms it: a delta, a thinking delta, a block start or end, an
 * empty delta. So a slow stream whose events keep arriving is never cut,
 * however slow it is; only a stream that has gone completely silent is. Five
 * minutes is far longer than any gap between the events of a live stream, and
 * short enough that a stalled reply falls back instead of holding the chat for
 * the 48-hour run timeout. Provider keep-alive pings are not surfaced by the
 * transports as stream events, so they do not re-arm it.
 */
export const PROVIDER_STREAM_STALL_TIMEOUT_MS = 5 * 60_000;

export type ProviderFirstContentTimeoutEvent = {
  provider: string;
  model: string;
  timeoutMs: number;
  message: string;
};

export function resolveProviderFirstContentTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PLAYER_ONE_PROVIDER_FIRST_CONTENT_TIMEOUT_MS?.trim();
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
  // inside the same model, which would multiply the stall before Player One can
  // move to the next fallback candidate.
  return `Provider response stalled before first content (${seconds}s).`;
}

export function formatProviderStreamStallMessage(timeoutMs: number): string {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  // Same rule as the first-content text: no "timeout" here, so Pi does not
  // retry the silent model before Player One's fallback can move on.
  return `Provider response stalled mid-stream (no events for ${seconds}s).`;
}

const PROVIDER_STALL_GUARD_MESSAGE_RE = /provider response stalled (?:before first content|mid-stream)/i;

/**
 * Matches either of this module's long stall guards: the 180s first-content
 * deadline or the 5-minute mid-stream silence deadline. Kept here so callers
 * (such as fast pre-content timeout retry) never restate the stall phrasing.
 */
export function isProviderStallGuardErrorMessage(raw: string | undefined): boolean {
  return typeof raw === "string" && PROVIDER_STALL_GUARD_MESSAGE_RE.test(raw);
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
    case "thinking_start":
    case "toolcall_end":
    case "done":
    case "error":
      return true;
    case "start":
    case "text_start":
    case "toolcall_start":
      return false;
  }
}

/**
 * The two deadlines on every provider call, in the one place provider streams
 * are consumed.
 *
 * First content: bound each call until it emits meaningful content. The
 * provider's bare `start` event does not count: Codex emits it as soon as a
 * WebSocket request is sent, before the server has produced a response.
 * Thinking that has begun does count, also before any of its text arrives: the
 * model is at work, and from then on the stall deadline bounds the stream. A
 * retry wrapper inside this one may still hold that event back; it reports it
 * (`held-stream-progress.ts`), and it counts from then.
 *
 * Stall (#778): once the stream has produced any event, bound the gap to the
 * next one by `PROVIDER_STREAM_STALL_TIMEOUT_MS`. Every event re-arms it, so it
 * only ends a stream that has gone completely silent; tool execution happens
 * after the stream has finished and is not bounded by it.
 *
 * Either way the private abort signal releases the stalled transport, and the
 * wrapper emits a provider error while Pi's own run signal remains active, so
 * the outer model-fallback chain can select the next candidate.
 *
 * `onEvent` hears every upstream event, so a caller can count the stream as
 * progress (the stuck-turn detection in `logging/diagnostic.ts` does).
 */
export function wrapStreamFnFirstContentTimeout(
  baseFn: StreamFn,
  opts: {
    timeoutMs?: number;
    authProfileId?: string;
    onTimeout?: (event: ProviderFirstContentTimeoutEvent) => void;
    onStall?: (event: ProviderFirstContentTimeoutEvent) => void;
    onEvent?: () => void;
  } = {},
): StreamFn {
  const configuredFirstContentMs = opts.timeoutMs ?? resolveProviderFirstContentTimeoutMs();
  const firstContentMs =
    Number.isFinite(configuredFirstContentMs) && configuredFirstContentMs > 0 ? configuredFirstContentMs : 0;
  const stallMs = PROVIDER_STREAM_STALL_TIMEOUT_MS;

  return (model, context, options) => {
    const output = createAssistantMessageEventStream();
    const transportAbort = new AbortController();
    const parentSignal = options?.signal;
    const signal = parentSignal ? AbortSignal.any([parentSignal, transportAbort.signal]) : transportAbort.signal;
    let firstContentTimer: NodeJS.Timeout | undefined;
    let stallTimer: NodeJS.Timeout | undefined;
    let settled = false;
    let latestPartial: AssistantMessage | undefined;

    const onParentAbort = () => clearDeadlines();
    const clearFirstContentDeadline = () => {
      if (firstContentTimer) {
        clearTimeout(firstContentTimer);
        firstContentTimer = undefined;
      }
    };
    const clearDeadlines = () => {
      clearFirstContentDeadline();
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
      parentSignal?.removeEventListener("abort", onParentAbort);
    };

    // Which router account answered (`routerTrace`, router plan B-5c) is kept
    // when the upstream message carried one: the router did answer, and a turn
    // that still bills tokens should name the account that served it.
    const buildErrorMessage = (
      error: unknown,
      stopReason: "error" | "aborted",
      source: AssistantMessage | undefined = latestPartial,
    ): AssistantMessage => {
      const rawErrorText = error instanceof Error ? error.message : String(error);
      const errMessage: AssistantMessage = {
        ...routerTraceOf(source),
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
        errorMessage: scrubPlanErrorMessageForModel(rawErrorText, {
          provider: model.provider,
          modelId: model.id,
          authProfileId: opts.authProfileId ?? readStreamAuthProfileId(options),
          servedModel: readInternalServedModel(source),
        }),
        timestamp: Date.now(),
      };
      carryInternalServedModel(source, errMessage);
      return errMessage;
    };

    const finishWithError = (error: unknown, stopReason: "error" | "aborted", source?: AssistantMessage) => {
      if (settled) {
        return;
      }
      settled = true;
      clearDeadlines();
      output.push({
        type: "error",
        reason: stopReason,
        error: buildErrorMessage(error, stopReason, source ?? latestPartial),
      });
      output.end();
    };

    // One exit for both deadlines: release the transport, tell the caller,
    // and end the stream with an ordinary provider error.
    const expire = (timeoutMs: number, message: string, notify: typeof opts.onTimeout) => {
      if (parentSignal?.aborted || settled) {
        clearDeadlines();
        return;
      }
      settled = true;
      clearDeadlines();
      const error = new Error(message);
      transportAbort.abort(error);
      try {
        notify?.({ provider: model.provider, model: model.id, timeoutMs, message });
      } catch {
        // Diagnostics must not prevent the provider call from being released.
      }
      output.push({
        type: "error",
        reason: "error",
        error: buildErrorMessage(error, "error"),
      });
      output.end();
    };

    const armStallDeadline = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
      }
      stallTimer = setTimeout(() => expire(stallMs, formatProviderStreamStallMessage(stallMs), opts.onStall), stallMs);
    };

    const noteProgress = (event: AssistantMessageEvent) => {
      if (!parentSignal?.aborted) {
        armStallDeadline();
      }
      try {
        opts.onEvent?.();
      } catch {
        // A progress observer must never break the stream.
      }
      if (isMeaningfulProviderEvent(event)) {
        clearFirstContentDeadline();
      }
    };

    // Held events count from the moment thinking begins. One before that, such as a bare `start`, leaves both deadlines
    // as they are.
    let heldThinkingBegan = false;
    const onHeldEvent = (event: AssistantMessageEvent) => {
      heldThinkingBegan ||= event.type === "thinking_start";
      if (heldThinkingBegan && !settled) {
        noteProgress(event);
      }
    };

    if (!parentSignal?.aborted) {
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });
      if (firstContentMs > 0) {
        firstContentTimer = setTimeout(
          () => expire(firstContentMs, formatProviderFirstContentStallMessage(firstContentMs), opts.onTimeout),
          firstContentMs,
        );
      }
    }

    void (async () => {
      try {
        const upstream = await baseFn(model, context, withHeldEventListener({ ...options, signal }, onHeldEvent));
        for await (const event of upstream) {
          if (settled) {
            return;
          }
          noteProgress(event);
          if ("partial" in event) {
            latestPartial = event.partial;
          }
          if (event.type === "done" && isEmptyProviderResponse(event.message)) {
            finishWithError(new Error(formatEmptyProviderResponseMessage(model.provider)), "error", event.message);
            return;
          }
          output.push(event);
          if (event.type === "done" || event.type === "error") {
            settled = true;
            clearDeadlines();
            output.end();
            return;
          }
        }

        if (!settled) {
          const result = await upstream.result();
          settled = true;
          clearDeadlines();
          output.end(result);
        }
      } catch (error) {
        finishWithError(error, parentSignal?.aborted ? "aborted" : "error");
      }
    })();

    return output;
  };
}
