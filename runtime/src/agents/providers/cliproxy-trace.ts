import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";

/**
 * Which upstream account behind a CLIProxyAPI router served a turn (router plan
 * B-5c, capture half).
 *
 * CLIProxyAPI v8.0.52 answers every non-websocket AI request with
 * `X-CPA-TRACE-ID: <yyyyMMddHHmmss>-<auth_index>-<request id>`
 * (`internal/logging/cpa_trace.go`). The auth index is lowercase hex with no
 * dashes (`stableAuthIndex`, sha256 of the auth's seed, first 8 bytes); the
 * request id is the router's own UUIDv7, which has dashes. Only the auth index
 * and the request id are kept: the selection time adds nothing the turn's own
 * timestamp does not say, and nothing else from the response is read.
 *
 * The trace rides on the finished assistant message as `routerTrace`, so the
 * transcript carries it to `recordSessionTurn`, which stores it with the turn's
 * usage.db row. Mapping the auth index to an account is the management read's
 * job (B-2), not this one's.
 */
export const CLIPROXY_TRACE_HEADER = "x-cpa-trace-id";

export type CliProxyRouterTrace = {
  authIndex: string;
  requestId: string;
};

const MAX_TRACE_HEADER_LENGTH = 256;
const AUTH_INDEX_PATTERN = /^[0-9a-f]{1,64}$/u;
const REQUEST_ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z-]{0,127}$/u;
const TRACE_PATTERN = /^(\d{14})-([^-]+)-(.+)$/u;

/** True when both parts have the shape CLIProxyAPI writes; anything else is refused. */
export function isCliProxyRouterTrace(value: unknown): value is CliProxyRouterTrace {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const { authIndex, requestId } = value as { authIndex?: unknown; requestId?: unknown };
  return (
    typeof authIndex === "string" &&
    typeof requestId === "string" &&
    AUTH_INDEX_PATTERN.test(authIndex) &&
    REQUEST_ID_PATTERN.test(requestId)
  );
}

/** Parse an `X-CPA-TRACE-ID` value into its auth index and request id, or undefined. */
export function parseCliProxyTraceId(raw: unknown): CliProxyRouterTrace | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const value = raw.trim();
  if (!value || value.length > MAX_TRACE_HEADER_LENGTH) {
    return undefined;
  }
  const match = TRACE_PATTERN.exec(value);
  if (!match) {
    return undefined;
  }
  const trace = { authIndex: match[2], requestId: match[3] };
  return isCliProxyRouterTrace(trace) ? trace : undefined;
}

/** Read the trace from a response's headers, matching the header name in any case. */
export function readCliProxyTraceFromHeaders(headers: unknown): CliProxyRouterTrace | undefined {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    return undefined;
  }
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (name.toLowerCase() === CLIPROXY_TRACE_HEADER) {
      return parseCliProxyTraceId(value);
    }
  }
  return undefined;
}

type MessageWithTrace = AssistantMessage & { routerTrace?: CliProxyRouterTrace };

/**
 * The `routerTrace` field of a message, checked, as an object to spread into a
 * message rebuilt from it; empty when it has none. For wrappers that replace a
 * finished or partial message with one of their own.
 */
export function routerTraceOf(message: unknown): { routerTrace?: CliProxyRouterTrace } {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return {};
  }
  const trace = (message as { routerTrace?: unknown }).routerTrace;
  return isCliProxyRouterTrace(trace)
    ? { routerTrace: { authIndex: trace.authIndex, requestId: trace.requestId } }
    : {};
}

function attachTrace(message: unknown, trace: CliProxyRouterTrace | undefined): void {
  if (!trace || !message || typeof message !== "object" || Array.isArray(message)) {
    return;
  }
  const typed = message as MessageWithTrace;
  if (typed.role !== "assistant") {
    return;
  }
  typed.routerTrace = { authIndex: trace.authIndex, requestId: trace.requestId };
}

/**
 * Stream wrapper that reads the router's trace header and puts the parsed
 * trace on the finished assistant message.
 *
 * pi-ai calls `onResponse` with the response headers before the body is read,
 * on the anthropic-messages, openai-completions and openai-responses wires. The
 * google-generative-ai wire never calls it, so turns there carry no trace. An
 * outer `onResponse` still runs first. pi-ai 0.82 calls it once per call, after
 * its own retries have succeeded, so the trace names the response whose body
 * becomes the turn; error responses never reach it. Should a second call ever
 * come, the last one decides, and one without a valid header clears the trace.
 *
 * The message is changed in place, on the `done` and `error` events and on
 * `result()`, because the agent loop persists whatever `result()` returns and the
 * wrappers outside this one hold the same object. It is also put on the partial
 * of the `start` event, which pi-ai pushes right after the headers and which is
 * the object that becomes the final message, so an outer wrapper that ends the
 * turn early from the latest partial (a stall after the headers) still has it.
 */
export function createCliProxyTraceCaptureWrapper(baseStreamFn: StreamFn): StreamFn {
  return (model, context, options) => {
    let trace: CliProxyRouterTrace | undefined;
    const outerOnResponse = options?.onResponse;
    const nextOptions: Parameters<StreamFn>[2] = {
      ...options,
      onResponse: async (response, currentModel) => {
        await outerOnResponse?.(response, currentModel);
        trace = readCliProxyTraceFromHeaders(response?.headers);
      },
    };

    const result = baseStreamFn(model, context, nextOptions);
    if (result instanceof Promise) {
      return result.then((stream) => decorateStream(stream, () => trace));
    }
    return decorateStream(result, () => trace);
  };
}

type EventStreamLike = {
  result?: () => Promise<unknown>;
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
};

function decorateStream<TStream>(stream: TStream, readTrace: () => CliProxyRouterTrace | undefined): TStream {
  if (!stream || typeof stream !== "object") {
    return stream;
  }
  const target = stream as EventStreamLike;

  if (typeof target.result === "function") {
    const originalResult = target.result.bind(target);
    target.result = async () => {
      const message = await originalResult();
      attachTrace(message, readTrace());
      return message;
    };
  }

  const iterate = target[Symbol.asyncIterator];
  if (typeof iterate === "function") {
    const originalIterator = iterate.bind(target);
    target[Symbol.asyncIterator] = function () {
      const iterator = originalIterator();
      return {
        async next() {
          const step = await iterator.next();
          if (!step.done && step.value && typeof step.value === "object") {
            const event = step.value as { type?: unknown; message?: unknown; error?: unknown };
            if (event.type === "start") {
              attachTrace((step.value as { partial?: unknown }).partial, readTrace());
            } else if (event.type === "done") {
              attachTrace(event.message, readTrace());
            } else if (event.type === "error") {
              attachTrace(event.error, readTrace());
            }
          }
          return step;
        },
        async return(value?: unknown) {
          return iterator.return?.(value) ?? { done: true as const, value: undefined };
        },
        async throw(error?: unknown) {
          return iterator.throw?.(error) ?? { done: true as const, value: undefined };
        },
      };
    };
  }

  return stream;
}
