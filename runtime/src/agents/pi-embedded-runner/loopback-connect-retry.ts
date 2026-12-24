import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import { sleepWithAbort } from "../../infra/backoff.js";
import { extractLeadingHttpStatus } from "../../shared/assistant-error-format.js";
import { buildStreamAbortedAssistantMessage, buildStreamErrorAssistantMessage } from "../stream-message-shared.js";
import { isLoopbackPortOccupied } from "../tools/host-app/process-alive.js";
import { reportHeldEvent } from "./held-stream-progress.js";
import { assistantMessageHasOutputOrToolCall, eventEmitsOutputOrToolCall } from "./pre-content-timeout-retry-policy.js";

/**
 * Fixed bounded retry schedule (3 retries = 3.5 s total) for loopback
 * `ECONNREFUSED` failures during a local router's ~0.5–3 s cold rebind window
 * after a full-process gateway restart. Fails fast if the router stays down.
 */
export const LOOPBACK_CONNECT_RETRY_DELAYS_MS = [500, 1_000, 2_000] as const;

const LOOPBACK_PROBE_TIMEOUT_MS = 150;
const IPV4_LOOPBACK_RE = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const EMBEDDED_HTTP_STATUS_RE = /\bhttp\s*(\d{3})\b|\((\d{3})\)\s*:/i;

export type LoopbackConnectTarget = {
  host: string;
  port: number;
};

export type LoopbackConnectRetryEvent = {
  provider: string;
  model: string;
  baseUrl: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  errorMessage: string;
};

export type LoopbackConnectRetryExhaustedEvent = {
  provider: string;
  model: string;
  baseUrl: string;
  retriesUsed: number;
  maxRetries: number;
  errorMessage: string;
};

function isIpv4Loopback(hostname: string): boolean {
  const match = IPV4_LOOPBACK_RE.exec(hostname);
  if (!match) {
    return false;
  }
  return [match[1], match[2], match[3]].every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

/** Parse a loopback HTTP/HTTPS baseUrl into its target host and port, or null. */
export function parseLoopbackBaseUrl(baseUrl: string | undefined): LoopbackConnectTarget | null {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = hostname === "localhost" || hostname === "::1" || hostname === "[::1]" || isIpv4Loopback(hostname);
  if (!isLoopback) {
    return null;
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return { host, port };
}

/** Whether `baseUrl` points to a loopback endpoint (`127.0.0.0/8`, `localhost`, or `::1`). */
export function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  return parseLoopbackBaseUrl(baseUrl) !== null;
}

function textLooksConnectionRefused(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const lower = raw.toLowerCase();
  return /\beconnrefused\b/i.test(raw) || lower.includes("connection refused") || lower.includes("actively refused");
}

function errorChainHasConnectionRefused(error: unknown, seen = new Set<unknown>(), depth = 0): boolean {
  if (error === null || error === undefined || depth > 8 || seen.has(error)) {
    return false;
  }
  if (typeof error === "string") {
    return textLooksConnectionRefused(error);
  }
  if (typeof error !== "object") {
    return false;
  }
  seen.add(error);
  const record = error as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (typeof record.code === "string" && record.code.toUpperCase() === "ECONNREFUSED") {
    return true;
  }
  if (typeof record.message === "string" && textLooksConnectionRefused(record.message)) {
    return true;
  }
  if (record.cause !== undefined && errorChainHasConnectionRefused(record.cause, seen, depth + 1)) {
    return true;
  }
  if (Array.isArray(record.errors)) {
    for (const inner of record.errors) {
      if (errorChainHasConnectionRefused(inner, seen, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

/** Whether an error or stream message explicitly indicates TCP connection refused (`ECONNREFUSED`). */
export function isConnectionRefusedError(params: { error?: unknown; message?: string }): boolean {
  if (params.message && textLooksConnectionRefused(params.message)) {
    return true;
  }
  if (params.error !== undefined && errorChainHasConnectionRefused(params.error)) {
    return true;
  }
  return false;
}

/**
 * Provider SDKs (OpenAI `APIConnectionError`, Anthropic SDK, undici `fetch`)
 * often normalize a refused TCP connect to `"Connection error."` or `"fetch failed"`
 * before emitting the stream error event. When that happens against a loopback
 * `baseUrl` with no HTTP status code, we confirm via a fast loopback TCP probe
 * that the port is actually not listening before retrying.
 */
function isOpaqueConnectErrorMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) {
    return false;
  }
  if (extractLeadingHttpStatus(trimmed) || EMBEDDED_HTTP_STATUS_RE.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return (
    lower === "connection error." ||
    lower === "connection error" ||
    lower === "fetch failed" ||
    lower.includes("network request failed") ||
    lower.includes("llm request failed: network connection error")
  );
}

function combineAbortSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a && b) {
    return AbortSignal.any([a, b]);
  }
  return a ?? b;
}

/**
 * Stream wrapper that performs a short, strictly bounded retry (default
 * 500 / 1000 / 2000 ms = 3.5 s) ONLY when:
 * - `model.baseUrl` is loopback (`127.0.0.1` / `localhost` / `::1`),
 * - the call failed before emitting any output or tool call, and
 * - the failure is `ECONNREFUSED` (or an opaque SDK connection error confirmed
 *   against a non-listening loopback port).
 *
 * Retries the exact same `model` / `provider` / `baseUrl` / account without
 * rotating accounts or altering routing policy.
 */
export function wrapStreamFnLoopbackConnectRetry(
  baseFn: StreamFn,
  opts: {
    delaysMs?: readonly number[];
    runAbortSignal?: AbortSignal;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    isPortListening?: (host: string, port: number) => Promise<boolean>;
    onRetry?: (event: LoopbackConnectRetryEvent) => void;
    onRetryExhausted?: (event: LoopbackConnectRetryExhaustedEvent) => void;
  } = {},
): StreamFn {
  const delaysMs = opts.delaysMs ?? LOOPBACK_CONNECT_RETRY_DELAYS_MS;
  const maxRetries = delaysMs.length;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepWithAbort;
  const isPortListening =
    opts.isPortListening ??
    ((host: string, port: number) => isLoopbackPortOccupied(port, LOOPBACK_PROBE_TIMEOUT_MS, host));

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
    const target = parseLoopbackBaseUrl(model.baseUrl);
    if (!target || maxRetries === 0) {
      return baseFn(model, context, options);
    }

    const baseUrl = model.baseUrl ?? "";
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

    let retriesUsed = 0;

    const decideRetry = async (failure: {
      error?: unknown;
      message: string;
      callEmitted: boolean;
      assistantMessage?: AssistantMessage;
    }): Promise<"retry" | "abort" | "pass_through"> => {
      if (signal?.aborted) {
        return "abort";
      }
      if (failure.callEmitted || assistantMessageHasOutputOrToolCall(failure.assistantMessage)) {
        return "pass_through";
      }
      let refused = isConnectionRefusedError({ error: failure.error, message: failure.message });
      if (!refused && isOpaqueConnectErrorMessage(failure.message)) {
        const listening = await isPortListening(target.host, target.port).catch(() => true);
        if (signal?.aborted) {
          return "abort";
        }
        refused = !listening;
      }
      if (!refused) {
        return "pass_through";
      }

      if (retriesUsed >= maxRetries) {
        notifySafely(() =>
          opts.onRetryExhausted?.({
            provider: model.provider,
            model: model.id,
            baseUrl,
            retriesUsed,
            maxRetries,
            errorMessage: failure.message,
          }),
        );
        return "pass_through";
      }

      const delayMs = Math.max(0, delaysMs[retriesUsed] ?? 0);
      retriesUsed += 1;
      notifySafely(() =>
        opts.onRetry?.({
          provider: model.provider,
          model: model.id,
          baseUrl,
          attempt: retriesUsed,
          maxRetries,
          delayMs,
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

            if (streamedToOutput || retriesUsed >= maxRetries) {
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
            });
            if (action === "retry") {
              continue;
            }
            if (action === "abort") {
              finishAborted();
              return;
            }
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
