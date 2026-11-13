import type { PlayerOneConfig } from "../../config/config.js";
import { withTimeout } from "../../infra/timeout.js";
import { EMBEDDED_COMPACTION_TIMEOUT_MS } from "../compaction-deadlines.js";

export { EMBEDDED_COMPACTION_TIMEOUT_MS };

const MAX_SAFE_TIMEOUT_MS = 2_147_000_000;

function createAbortError(signal: AbortSignal): Error {
  const reason = "reason" in signal ? signal.reason : undefined;
  if (reason instanceof Error) {
    return reason;
  }
  const err = reason ? new Error("aborted", { cause: reason }) : new Error("aborted");
  err.name = "AbortError";
  return err;
}

export function resolveCompactionTimeoutMs(cfg?: PlayerOneConfig): number {
  const raw = cfg?.agents?.defaults?.compaction?.timeoutSeconds;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.floor(raw) * 1000, MAX_SAFE_TIMEOUT_MS);
  }
  return EMBEDDED_COMPACTION_TIMEOUT_MS;
}

/**
 * Run a compaction under its safety deadline and the caller's abort. Either one
 * calls `onCancel` (the session's abortCompaction) exactly once. The deadline
 * rejects with the TimeoutError ("Compaction timed out after Nms"); a caller's
 * abort rejects with its reason when that is an Error, otherwise with an Error
 * named AbortError, never with a TimeoutError.
 */
export async function compactWithSafetyTimeout<T>(
  compact: () => Promise<T>,
  timeoutMs: number = EMBEDDED_COMPACTION_TIMEOUT_MS,
  opts?: {
    abortSignal?: AbortSignal;
    onCancel?: () => void;
  },
): Promise<T> {
  const cancel = () => {
    try {
      opts?.onCancel?.();
    } catch {
      // Best-effort cancellation hook. Keep the timeout/abort path intact even
      // if the underlying compaction cancel operation throws.
    }
  };

  let deadline: AbortSignal | undefined;
  try {
    return await withTimeout(
      (signal) => {
        deadline = signal;
        return compact();
      },
      { timeoutMs, signal: opts?.abortSignal, label: "Compaction" },
    );
  } catch (error) {
    // Only the deadline's or the caller's own abort cancels; a compaction that
    // failed by itself has nothing left to cancel.
    const abortSignal = opts?.abortSignal;
    if (abortSignal?.aborted && error === abortSignal.reason) {
      cancel();
      throw createAbortError(abortSignal);
    }
    if (deadline?.aborted && error === deadline.reason) {
      cancel();
    }
    throw error;
  }
}
