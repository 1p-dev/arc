import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sendHarnessSessionReport } from "../../gateway/server-methods/chat-send-harness.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MCP_BUDGET } from "../budget.js";
import { revokeHarnessSessionCredential } from "../harness-session/credential.js";
import { readHarnessSessionStanding } from "../harness-session/standing.js";
import {
  defineMcpSessionTool,
  type McpSessionToolDefinition,
  McpToolError,
  type McpToolErrorCode,
} from "../tool-definition.js";

/**
 * `manager_respond`: the one tool a harness session Player One started sees on
 * `/mcp`. It tells the session that started it something, as a message from
 * that harness session (`sendHarnessSessionReport`). It takes no target: the
 * starter is the one the credential was bound to.
 */
export const MANAGER_RESPOND_TOOL_NAME = "manager_respond";

const log = createSubsystemLogger("mcp");

const STANDING_REFUSAL =
  "This session can no longer reach whoever started it: the session has ended, its starter changed, or its harness was switched off.";

function refusalCode(reason: unknown): McpToolErrorCode {
  return reason === "not_found" || reason === "invalid_argument" ? reason : "unavailable";
}

const managerRespond = defineMcpSessionTool({
  name: MANAGER_RESPOND_TOOL_NAME,
  description:
    "Send a message to whoever started you in Player One: your manager, or the chat that started this session. " +
    "Use it for a result or for a question you cannot go on without, not for progress updates. It arrives in their " +
    "chat as from this session, never as the operator. Their answer comes to you as your next prompt, so after a " +
    "question, end your turn. Pass the same id to retry safely.",
  inputSchema: {
    message: z
      .string()
      .trim()
      .min(1)
      .max(MCP_BUDGET.textChars)
      .describe("What to tell them: the result, or the question and what you need to go on."),
    id: z.string().trim().min(1).max(200).optional().describe("A retry key: the same id is delivered once."),
  },
  async run(ctx, args) {
    const standing = readHarnessSessionStanding(ctx.session);
    if (!standing.ok) {
      revokeHarnessSessionCredential(ctx.session.sessionKey);
      log.info(
        `evt=mcp_harness_session_refused credential=${ctx.session.credentialId} reason=${standing.reason} session=${ctx.session.sessionKey}`,
      );
      throw new McpToolError("unavailable", STANDING_REFUSAL);
    }
    const outcome = await sendHarnessSessionReport(
      {
        principal: ctx.session,
        displayName: standing.displayName,
        message: args.message,
        idempotencyKey: args.id ?? randomUUID(),
      },
      { log },
    );
    if (!outcome.ok) {
      const details = outcome.error.details as { reason?: unknown } | undefined;
      throw new McpToolError(refusalCode(details?.reason), outcome.error.message);
    }
    const duplicate = outcome.payload.status === "duplicate";
    return {
      text: duplicate
        ? "This id was already delivered, so nothing new was sent."
        : "Sent to whoever started you. Their answer comes to you as your next prompt.",
      structured: { status: duplicate ? "duplicate" : "sent" },
    };
  },
});

/** Every tool a harness session's credential opens, in the order `tools/list` shows them. */
export const MCP_SESSION_TOOLS: readonly McpSessionToolDefinition[] = [managerRespond];
