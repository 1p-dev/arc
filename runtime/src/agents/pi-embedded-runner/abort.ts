/**
 * Runner abort check. Catches any abort-related message for embedded runners.
 * More permissive than the core isAbortError since runners need to catch
 * various abort signals from different sources.
 */
export function isRunnerAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = "name" in err ? String(err.name) : "";
  if (name === "AbortError") {
    return true;
  }
  const message =
    "message" in err && typeof err.message === "string" ? err.message.toLowerCase() : "";
  return message.includes("aborted");
}

/**
 * Recognise the `tools_load` auto-bump continuation abort independent of the
 * provider's error SHAPE. The yield trigger aborts the run controller with
 * reason `"sessions_yield"`; the SDK providers (Anthropic/OpenAI) reject the
 * in-flight stream with the runner's own `makeAbortError`, which copies the
 * reason onto `cause` — but other clients (Ollama/DeepSeek) win the abort race
 * with a raw `"The operation was aborted"` DOMException that carries no `cause`.
 * Keying off `cause` alone therefore leaked the benign yield as a turn failure
 * on those providers. Trust the authoritative signal reason instead, gated by
 * `yieldDetected` so a genuine abort (user stop, timeout) is never swallowed.
 */
export function isSessionsYieldAbort(params: {
  yieldDetected: boolean;
  err: unknown;
  signalReason: unknown;
}): boolean {
  if (!params.yieldDetected) {
    return false;
  }
  if (!isRunnerAbortError(params.err)) {
    return false;
  }
  if (params.signalReason === "sessions_yield") {
    return true;
  }
  return params.err instanceof Error && params.err.cause === "sessions_yield";
}
