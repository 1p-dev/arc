/**
 * The decision service's opt-in chat fallback: when no decision model can
 * answer, the same typed questions go to a chat model, off-band (a call of its
 * own, never the caller's chat), and come back in the contract's shape marked
 * `chat`. The model is the one every helper job takes (agents/routing/
 * helper-model.ts, as search ranking and browser locate take theirs): an
 * operator rule for the job's scope, else the fast pick on the job's account,
 * else the turn's own model, never a decision model. It walks that chain with
 * the shared chat route (agents/routing/helper-chat.runtime.ts).
 *
 * Loaded on use from judge() (service.ts), so the router and the chat route
 * stay out of every module that imports the decision service.
 */

import { runHelperChatChain } from "../agents/routing/helper-chat.runtime.js";
import { chatBudgetForLevel } from "../agents/routing/helper-model.js";
import { createHelperModelChooser } from "../agents/routing/helper-model.runtime.js";
import type { JudgementQuestions, JudgementResult, JudgementState } from "../canon/judgement-contract.js";
import { chatQuestionsPrompt, readChatAnswers } from "./chat-questions.js";
import type { JudgeChatFallback } from "./service.js";
import { JudgementError } from "./types.js";

/** A chat model's whole answer, retries included: a chat model is slower than a decision model. */
const CHAT_FALLBACK_DEADLINE_MS = 30_000;
/** What an entry with a next one leaves of the deadline for its successor. */
const CHAT_FALLBACK_NEXT_ENTRY_RESERVE_MS = 8_000;
/** The answer is a small JSON object; a level that thinks gets twice the room. */
const CHAT_FALLBACK_MAX_TOKENS = 1_200;

export async function judgeWithChatModel(
  params: {
    state: JudgementState;
    questions: JudgementQuestions;
    chatFallback: JudgeChatFallback;
    deadlineMs?: number;
  },
  cause: JudgementError,
): Promise<JudgementResult> {
  const { context, job } = params.chatFallback;
  const chooser = createHelperModelChooser(context, { ...job, judgement: false });
  const choice = chooser.choose();
  if (!choice) {
    const reason = chooser.noModelReason();
    throw new JudgementError(
      "not_connected",
      `${cause.message}; and no chat model can answer for ${job.label}${reason ? `: ${reason}` : ""}`,
    );
  }
  const run = await runHelperChatChain(context, choice, {
    message: chatQuestionsPrompt(params.state, params.questions),
    read: (reply) => readChatAnswers(reply, params.questions),
    deadlineMs: Math.max(params.deadlineMs ?? 0, CHAT_FALLBACK_DEADLINE_MS),
    nextEntryReserveMs: CHAT_FALLBACK_NEXT_ENTRY_RESERVE_MS,
    maxTokens: (level) => chatBudgetForLevel(CHAT_FALLBACK_MAX_TOKENS, level),
    noun: job.label,
    logLabel: `decision fallback (${job.scope})`,
  });
  if (!run.ok) {
    throw new JudgementError("transient", `${cause.message}; and no chat model answered: ${run.reason}`);
  }
  return {
    provider: run.provider,
    model: run.model,
    answers: run.value,
    ...(run.inputTokens !== undefined && run.outputTokens !== undefined
      ? { usage: { inputTokens: run.inputTokens, outputTokens: run.outputTokens } } // secret-scan-ok: token counts, not a secret
      : {}),
    latencyMs: run.latencyMs,
    chat: true,
  };
}
