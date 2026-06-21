import { bindAbortRelay } from "../utils/fetch-timeout.js";
import { describeAbortReason, readAbortReason } from "./abort-reason.js";
import type { AnyAgentTool } from "./pi-tools.types.js";

/**
 * Thrown when a tool is invoked while the run's abort signal is already tripped
 * (the run was torn down before/around this tool ran). The name MUST stay
 * "AbortError" so the runtime's abort recognition (isRunnerAbortError et al.) is
 * intact -- only the MESSAGE changes. A bare "Aborted" read as a hard failure and
 * sent agents flailing (most often the tools_load auto-bump yields the turn, so
 * the next tool call is pre-empted and should simply be re-run). Tailor the
 * message to the abort reason so the agent knows to retry rather than diagnose.
 */
function throwAbortError(reason?: unknown): never {
  const abortReason = readAbortReason(reason);
  let message: string;
  if (abortReason === "sessions_yield") {
    message =
      "Not run: the turn yielded to attach newly loaded tools and continue. " +
      "Re-run this tool now if you still need it.";
  } else if (abortReason !== "unknown") {
    message = `Not run: ${describeAbortReason(abortReason)} Re-run if still needed.`;
  } else {
    message = "Aborted";
  }
  const err = new Error(message);
  err.name = "AbortError";
  throw err;
}

/**
 * Checks if an object is a valid AbortSignal using structural typing.
 * This is more reliable than `instanceof` across different realms (VM, iframe, etc.)
 * where the AbortSignal constructor may differ.
 */
function isAbortSignal(obj: unknown): obj is AbortSignal {
  return obj instanceof AbortSignal;
}

function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a && !b) {
    return undefined;
  }
  if (a && !b) {
    return a;
  }
  if (b && !a) {
    return b;
  }
  if (a?.aborted) {
    return a;
  }
  if (b?.aborted) {
    return b;
  }
  if (typeof AbortSignal.any === "function" && isAbortSignal(a) && isAbortSignal(b)) {
    return AbortSignal.any([a, b]);
  }

  const controller = new AbortController();
  const onAbort = bindAbortRelay(controller);
  a?.addEventListener("abort", onAbort, { once: true });
  b?.addEventListener("abort", onAbort, { once: true });
  return controller.signal;
}

export function wrapToolWithAbortSignal(
  tool: AnyAgentTool,
  abortSignal?: AbortSignal,
): AnyAgentTool {
  if (!abortSignal) {
    return tool;
  }
  const execute = tool.execute;
  if (!execute) {
    return tool;
  }
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const combined = combineAbortSignals(signal, abortSignal);
      if (combined?.aborted) {
        throwAbortError((combined as AbortSignal & { reason?: unknown }).reason);
      }
      return await execute(toolCallId, params, combined, onUpdate);
    },
  };
}
