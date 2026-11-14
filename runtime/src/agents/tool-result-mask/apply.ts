import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { holdUnmaskedResult } from "./held.js";
import { maskToolResult } from "./mask.js";
import { type MaskSecretsDeps, maskableSecrets } from "./secrets.js";

/**
 * The tool adapter's one call (`pi-tool-definition-adapter.ts`): mask a
 * finished tool result for this chat, hold its full text for
 * `tool_result_unmask`, and log what was masked by NAME, so a false positive
 * can be found and fixed. It never fails a tool call: if anything goes wrong
 * the result goes through as the tool wrote it.
 */

const log = createSubsystemLogger("tool-result-mask");

/** The always-logged event for a masked tool result. */
export const TOOL_RESULT_MASKED_EVENT = "tool-result-masked";

/** The chat a run's tool results belong to; without one nothing is masked, since nothing could be unmasked. */
export type ToolResultMaskScope = { sessionKey: string };

export async function maskToolResultForChat(params: {
  result: AgentToolResult<unknown>;
  toolName: string;
  toolCallId: string;
  scope: ToolResultMaskScope;
  deps?: MaskSecretsDeps;
}): Promise<AgentToolResult<unknown>> {
  const { result, toolName, toolCallId, scope } = params;
  try {
    const secrets = await maskableSecrets(params.deps);
    const outcome = maskToolResult(result, secrets, toolCallId);
    if (outcome.maskedNames.length === 0) {
      return result;
    }
    if (outcome.hinted) {
      holdUnmaskedResult({
        sessionKey: scope.sessionKey,
        toolCallId,
        toolName,
        content: result.content,
        names: outcome.maskedNames,
      });
    }
    log.info(`masked ${outcome.maskedNames.join(", ")} in a ${toolName} result`, {
      evt: TOOL_RESULT_MASKED_EVENT,
      tool: toolName,
      names: outcome.maskedNames.join(","),
      session: scope.sessionKey,
    });
    return outcome.result;
  } catch (error) {
    log.warn(`tool result not masked: ${String(error)}`, { evt: "tool-result-mask-failed", tool: toolName });
    return result;
  }
}
