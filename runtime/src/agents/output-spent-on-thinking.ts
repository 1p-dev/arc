import { EFFORT_LEVEL_ORDER, type EffortLevel } from "../catalog/catalogue-format.js";

/**
 * A model call that spent its whole output allowance on thinking (#87).
 *
 * One call's `max_tokens` holds the thinking and the reply together. On an
 * adaptive-thinking row (Claude Opus 5.5, Fable 5.x) there is no thinking
 * budget to send: `budget_tokens` is refused, and the depth is the model's own
 * at the effort asked. At `max` Anthropic sets no limit on it, so one call can
 * think through the whole allowance (128,000 tokens on Opus 5.5, the row's
 * `maxTokens`, Anthropic's own ceiling) and end with `stop_reason: max_tokens`
 * (pi-ai's `length`) holding thinking and nothing else: no reply, no tool call.
 * The agent loop then had nothing to run and the run ended there, read as a
 * finish, and a helper started with `teammate` stopped for good without its
 * owner hearing why.
 *
 * Such a turn is a failed generation, like an error or an abort
 * (`session-transcript-repair.ts`): it stays in the transcript and is never
 * replayed to the provider. Its attempt ends as a failed attempt, not as the
 * run's end (`pi-embedded-subscribe.handlers.lifecycle.ts`), and the run
 * continues it once at a lower effort the row offers
 * (`lowerEffortAfterThinkingSpent`). A second one, or one with no lower effort,
 * fails the run with `OUTPUT_SPENT_ON_THINKING`, which its manager is told of
 * and woken by (`agents/session-end-notice.ts`).
 */

/** The run error kind, and the lifecycle error's `errorKind`, for a run whose last call was all thinking. */
export const OUTPUT_SPENT_ON_THINKING = "output_spent_on_thinking";

type BlockLike = { type?: unknown; text?: unknown };

function isReplyOrToolCall(block: unknown): boolean {
  if (!block || typeof block !== "object") {
    return false;
  }
  const { type, text } = block as BlockLike;
  return type === "toolCall" || (type === "text" && typeof text === "string" && text.trim().length > 0);
}

/** An assistant message cut off at the output limit with no reply text and no tool call in it. */
export function isOutputSpentOnThinking(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const { role, stopReason, content } = message as { role?: unknown; stopReason?: unknown; content?: unknown };
  if (role !== "assistant" || stopReason !== "length") {
    return false;
  }
  return !(Array.isArray(content) && content.some(isReplyOrToolCall));
}

const rank = (level: EffortLevel): number => EFFORT_LEVEL_ORDER.indexOf(level);

/**
 * The effort to continue at once a call spent its output on thinking, or none.
 *
 * `level` is the effort the call ran at, as the row's spec clamped it
 * (`clampEffortLevel`), and `offered` the levels the row offers: a level it
 * does not offer would be clamped back to the one that ran, and the same call
 * repeated. Above `high` (xhigh, max) the aim is `high`, the catalogue's usual
 * starting level: one step down from `max` is `xhigh`, which can think through
 * the allowance as well. At `high` or `medium` it is one step down. `adaptive`
 * sent no effort, so the provider's default ran, and the aim is `medium`. The
 * answer is the highest offered level at or below the aim and below the level
 * that ran, never below `low`: off and minimal switch reasoning off, a change
 * of mode and not less of it. None when the row offers nothing there.
 */
export function lowerEffortAfterThinkingSpent(
  level: EffortLevel | undefined,
  offered: readonly EffortLevel[] = EFFORT_LEVEL_ORDER,
): EffortLevel | undefined {
  if (!level) {
    return undefined;
  }
  const ran = level === "adaptive" ? Number.POSITIVE_INFINITY : rank(level);
  const aim = level === "adaptive" ? rank("medium") : ran > rank("high") ? rank("high") : ran - 1;
  let best: EffortLevel | undefined;
  for (const candidate of offered) {
    const at = candidate === "adaptive" ? -1 : rank(candidate);
    if (at >= rank("low") && at <= aim && at < ran && (best === undefined || at > rank(best))) {
      best = candidate;
    }
  }
  return best;
}

/** The run's error line, for the chat and for the manager told of it. */
export function describeOutputSpentOnThinking(params: {
  efforts: readonly EffortLevel[];
  outputTokens?: number;
}): string {
  const allowance =
    typeof params.outputTokens === "number" && params.outputTokens > 0
      ? `its whole output allowance (${params.outputTokens.toLocaleString("en-US")} tokens)`
      : "its whole output allowance";
  const efforts = params.efforts.length > 0 ? ` at effort ${params.efforts.join(", then ")}` : "";
  return (
    `The model spent ${allowance} on thinking${efforts}, and wrote no reply and no tool call. ` +
    "Send the task again at a lower effort, or split it into smaller steps."
  );
}
