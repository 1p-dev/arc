import { withTimeout } from "../../../infra/timeout.js";

/**
 * Wait for compaction retry completion with an aggregate timeout to avoid
 * holding a session lane indefinitely when retry resolution is lost.
 */
export async function waitForCompactionRetryWithAggregateTimeout(params: {
  waitForCompactionRetry: () => Promise<void>;
  abortable: <T>(promise: Promise<T>) => Promise<T>;
  aggregateTimeoutMs: number;
  onTimeout?: () => void;
  isCompactionStillInFlight?: () => boolean;
}): Promise<{ timedOut: boolean }> {
  const timeoutMsRaw = params.aggregateTimeoutMs;
  const timeoutMs = Number.isFinite(timeoutMsRaw) ? Math.max(1, Math.floor(timeoutMsRaw)) : 1;

  let timedOut = false;
  const waitPromise = params.waitForCompactionRetry().then(() => "done" as const);

  while (true) {
    // One window. Stop waiting only: the retry is not cancelled here, and the next
    // window waits on the same promise. `abortable` can give up on a window first
    // (the run was aborted); `stop` then ends it so its timer does not outlive it,
    // and that window's own rejection is nobody's to report.
    const stop = new AbortController();
    let window: AbortSignal | undefined;
    const windowed = withTimeout(
      (signal) => {
        window = signal;
        return waitPromise;
      },
      { timeoutMs, signal: stop.signal, label: "compaction retry wait" },
    );
    windowed.catch(() => {});
    try {
      await params.abortable(windowed);
      break;
    } catch (error) {
      if (!window?.aborted || error !== window.reason) {
        throw error;
      }
    } finally {
      stop.abort();
    }

    // Keep extending the timeout window while compaction is actively running.
    // We only trigger the fallback timeout once compaction appears idle.
    if (params.isCompactionStillInFlight?.()) {
      continue;
    }

    timedOut = true;
    params.onTimeout?.();
    break;
  }

  return { timedOut };
}
