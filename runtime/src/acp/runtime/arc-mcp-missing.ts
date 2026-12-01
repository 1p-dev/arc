/**
 * What a harness turn says when Player One's MCP bridge never attached to the session even after retrying once
 * (T-137011162840): the turn stops before `session/prompt` is sent, names the missing tools, and tells whoever started
 * it what to do. Matches Frank's tools-missing rule: stop before any work and tell whoever started you what is missing.
 */

import { AcpRuntimeError } from "./errors.js";

/** How a turn stopped for missing Player One MCP starts, so notices and callers recognize it. */
export const ARC_MCP_MISSING_LEAD = "Player One's MCP did not attach";

/** Pure. Actionable failure naming what is missing and what to do before any prompt is sent. */
export function arcMcpMissingMessage(params: { harnessDisplayName: string; computerName?: string }): string {
  const where = params.computerName ? ` on ${params.computerName}` : "";
  const nextStep = params.computerName
    ? `Send the message again once Player One is responsive, or check Sidekick and the MCP relay on ${params.computerName}.`
    : "Send the message again once Player One is responsive, or check the gateway's MCP relay.";
  return (
    `${ARC_MCP_MISSING_LEAD} to ${params.harnessDisplayName}${where} after retrying once, ` +
    "so the turn was stopped before prompting. " +
    "Player One's MCP tools (journal, context_search, manager_respond, teammate) are missing from this session. " +
    nextStep
  );
}

/** Pure. Whether a turn failure message came from Player One's MCP failing to attach. */
export function isArcMcpMissingMessage(message: string): boolean {
  return message.startsWith(ARC_MCP_MISSING_LEAD);
}

/** The error a turn fails with when Player One's MCP never attached after retrying once. */
export function arcMcpMissingError(params: { harnessDisplayName: string; computerName?: string }): AcpRuntimeError {
  return new AcpRuntimeError("ACP_SESSION_INIT_FAILED", arcMcpMissingMessage(params));
}
