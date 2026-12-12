import { randomUUID } from "node:crypto";
import { z } from "zod";
import { scrubHarnessTextFor } from "../../agents/tool-result-mask/harness-secrets.js";
import {
  formatAgentInlineUserTurnRejection,
  INLINE_USER_TURN_LIMIT_BYTES,
} from "../../gateway/inline-user-turn-limit.js";
import { sendHarnessSessionReport } from "../../gateway/server-methods/chat-send-harness.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  appendReposSearchedLine,
  neutralizeForgedReposSearchedLines,
  reposSearchedFooterBytes,
} from "../../search/searched-repos-record.js";
import { readSessionSearchedRepos } from "../../search/searched-repos-record.runtime.js";
import { harnessReportChain } from "../../sessions/team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { defineMcpSessionTool, McpToolError, type McpToolErrorCode } from "../tool-definition.js";

/**
 * `manager_respond`: a harness session Player One started tells the session
 * that started it something, as a message from that harness session
 * (`sendHarnessSessionReport`). It takes no target: the starter is the one
 * the credential was bound to (`session-actor.ts`). The other session tools
 * are in `session-tools.ts`.
 */
export const MANAGER_RESPOND_TOOL_NAME = "manager_respond";

const log = createSubsystemLogger("mcp");

const STANDING_REFUSAL =
  "This session can no longer reach whoever started it: the session has ended, its starter changed, or its harness was switched off.";

/** A chat nobody started (the operator opened it with this agent): there is no one for the report to go to. */
const NO_STARTER_REFUSAL =
  "Nobody started this session: it is a chat opened with you directly, so manager_respond has no one to report to. Answer in your reply; to message another agent, use teammate.";

/** The exchange with its starter has gone as far as any exchange between agents may. */
const LOOP_LIMIT_REFUSAL = `This exchange reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-hop loop limit, so nothing was sent. Stop here: a new message from whoever started you starts a new exchange.`;

function refusalCode(reason: unknown): McpToolErrorCode {
  return reason === "not_found" || reason === "invalid_argument" ? reason : "unavailable";
}

export const MANAGER_RESPOND_TOOL = defineMcpSessionTool({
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
      .max(INLINE_USER_TURN_LIMIT_BYTES * 4)
      .describe("What to tell them: the result, or the question and what you need to go on."),
    id: z.string().trim().min(1).max(200).optional().describe("A retry key: the same id is delivered once."),
  },
  async run(ctx, args) {
    const { actor } = ctx;
    const displayName = actor.requireStanding(STANDING_REFUSAL);
    const starterSessionKey = actor.starterSessionKey;
    if (!starterSessionKey) {
      throw new McpToolError("unavailable", NO_STARTER_REFUSAL);
    }
    // The report is the next hop of the exchange the harness's turn answers, as its `teammate` sends are.
    const chain = harnessReportChain(actor.sessionKey);
    if (!chain) {
      throw new McpToolError("unavailable", LOOP_LIMIT_REFUSAL);
    }
    // Its model has seen what its files held: the report is masked as its reply is (security re-read, G3).
    const scrubbed = await scrubHarnessTextFor(actor.sessionKey, args.message);
    const searchedRepos = readSessionSearchedRepos(actor.sessionKey);
    const footerBytes = reposSearchedFooterBytes(searchedRepos);
    const effectiveLimitBytes = Math.max(1, INLINE_USER_TURN_LIMIT_BYTES - footerBytes);
    const messageBody = neutralizeForgedReposSearchedLines(scrubbed).trimEnd();
    const messageBytes = Buffer.byteLength(messageBody, "utf8");
    if (messageBytes > effectiveLimitBytes) {
      throw new McpToolError(
        "invalid_argument",
        formatAgentInlineUserTurnRejection({
          attemptedBytes: messageBytes,
          limitBytes: effectiveLimitBytes,
        }),
      );
    }
    const outcome = await sendHarnessSessionReport(
      {
        speaker: { speakerKey: actor.speakerKey, starterSessionKey },
        // The turn it reports from: its report on its work, never wider than its session's own record
        // (`readHarnessReportTurn`, `reportTurnFor`), as the parent-stream relay reports it.
        turn: (actor.reportTurn?.() ?? actor.turn()).origin,
        chain,
        displayName,
        message: appendReposSearchedLine(messageBody, searchedRepos),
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
