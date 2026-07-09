import { bindAbortRelay } from "../utils/fetch-timeout.js";
import { describeAbortReason, readAbortReason } from "./abort-reason.js";
import type { AbortReason } from "./abort-reason.js";
import type { AnyAgentTool } from "./pi-tools.types.js";

/**
 * Per-reason synthetic result text for a tool call pre-empted by an abort.
 * Every string MUST keep the "Not run:" prefix -- the plugin's failure
 * classifier keys abort synthetics off it (ABORT_SYNTHETIC_MESSAGE_REGEX in
 * the team-orchestration plugin's turn-failures.ts). The retry guidance is
 * reason-specific: a user-initiated stop must NOT invite a retry (a model
 * told "re-run if still needed" right after the user pressed Stop does
 * exactly that), while transient infrastructure aborts should.
 */
const SYNTHETIC_ABORT_MESSAGES: Partial<Record<AbortReason, string>> = {
  user_stop:
    "Not run: the user stopped this response before this tool ran. " +
    "Do not re-run it unless the user asks.",
  stop_command:
    "Not run: the user sent a stop command before this tool ran. " +
    "Do not re-run it unless the user asks.",
  superseded:
    "Not run: a newer user message replaced this request. " +
    "Address the latest message; re-run this tool only if it is needed for that.",
  request_timeout: "Not run: the response timed out before this tool ran. Re-run it if still needed.",
  candidate_timeout:
    "Not run: a fallback model attempt was canceled before this tool ran. " +
    "Re-run it if still needed.",
  compaction_timeout:
    "Not run: history compaction timed out before this tool ran. Re-run it if still needed.",
  connection_lost:
    "Not run: the connection dropped before this tool ran. Re-run it if still needed.",
};

/**
 * Thrown when a tool is invoked while the run's abort signal is already tripped
 * (the run was torn down before/around this tool ran). The name MUST stay
 * "AbortError" so the runtime's abort recognition (isRunnerAbortError et al.) is
 * intact -- only the MESSAGE changes. A bare "Aborted" read as a hard failure and
 * sent agents flailing (most often the tools_load auto-bump yields the turn, so
 * the next tool call is pre-empted and should simply be re-run). Tailor the
 * message to the abort reason so the agent knows whether to retry (yield,
 * timeout, dropped connection) or stand down (the user stopped the response).
 */
function throwAbortError(reason?: unknown): never {
  const abortReason = readAbortReason(reason);
  let message: string;
  if (abortReason === "sessions_yield") {
    message =
      "Not run: the turn yielded to attach newly loaded tools and continue. " +
      "Re-run this tool now if you still need it.";
  } else if (abortReason !== "unknown") {
    // Fall back to the bare reason (no retry invitation) for any future
    // reason not yet in the map -- the safe default.
    message = SYNTHETIC_ABORT_MESSAGES[abortReason] ?? `Not run: ${describeAbortReason(abortReason)}`;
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
