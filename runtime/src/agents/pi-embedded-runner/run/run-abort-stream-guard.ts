import type { StreamFn } from "@earendil-works/pi-agent-core";

/**
 * The attempt's guard on every provider call: once the attempt's run signal
 * has aborted, a call is answered with an empty `stopReason: "aborted"`
 * message and never reaches the provider.
 *
 * It covers EVERY provider call once that signal has tripped, not just the
 * sessions_yield pre-empt this guard was built for. pi's own Agent.abort() is
 * non-sticky (each loop gets a fresh AbortController), so an abort landing
 * during the tool phase (user Stop, timeout) would otherwise let the loop run
 * one more full LLM round-trip before unwinding -- fresh loops kicked by
 * agent-session's continue() included. runAbortController is per-attempt and
 * sticky (it only ever aborts to end the attempt: yield, timeout, runtime
 * abort), so this closes that window without touching the vendored loop.
 *
 * Its own module so that the real-pi tests run a session behind the guard the
 * attempt installs (`queue-handle.real-pi.test.ts`).
 */
export function guardStreamAfterRunAbort(inner: StreamFn, runAbortSignal: AbortSignal): StreamFn {
  return (model, context, options) => {
    if (runAbortSignal.aborted) {
      return createAbortedStreamResponse(model) as unknown as Awaited<ReturnType<StreamFn>>;
    }
    return inner(model, context, options);
  };
}

// Return a synthetic aborted response so pi-agent-core unwinds without a real provider call.
function createAbortedStreamResponse(model: { api?: string; provider?: string; id?: string }): {
  [Symbol.asyncIterator]: () => AsyncGenerator<never, void, unknown>;
  result: () => Promise<{
    role: "assistant";
    content: Array<{ type: "text"; text: string }>;
    stopReason: "aborted";
    api: string;
    provider: string;
    model: string;
    usage: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      cost: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        total: number;
      };
    };
    timestamp: number;
  }>;
} {
  const message = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "" }],
    stopReason: "aborted" as const,
    api: model.api ?? "",
    provider: model.provider ?? "",
    model: model.id ?? "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {},
    result: async () => message,
  };
}
