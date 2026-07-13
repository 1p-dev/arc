import { describeFailoverError } from "../agents/failover-error.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { FALLBACK_AGENT_ID } from "./http-utils.js";

export type ImplicitPassthroughModelFailure = {
  requestedModel?: string;
  agentId: string;
  sessionKey: string;
  messageChannel: string;
  error: unknown;
};

/**
 * Emit a single aggregate hook event when an OpenAI-compatible request omitted
 * its model, generic passthrough exhausted its fallback chain, and the terminal
 * failure is a missing model. Attempt-level agent_end events remain unchanged.
 */
export async function reportImplicitPassthroughModelFailure(
  params: ImplicitPassthroughModelFailure,
): Promise<boolean> {
  if (params.requestedModel?.trim()) {
    return false;
  }
  if (params.agentId !== FALLBACK_AGENT_ID) {
    return false;
  }

  const failure = describeFailoverError(params.error);
  if (failure.reason !== "model_not_found") {
    return false;
  }

  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("agent_end")) {
    return false;
  }

  try {
    await hookRunner.runAgentEnd(
      {
        messages: [],
        success: false,
        error: failure.message,
        terminal: true,
        failureReason: failure.reason,
        implicitModel: true,
      },
      {
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionKey,
        messageProvider: params.messageChannel,
        channelId: params.messageChannel,
      },
    );
    return true;
  } catch {
    // Hook failures must not replace the original OpenAI-compatible response.
    return false;
  }
}
