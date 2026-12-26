/** What anyone but the owner reads when no model answers their turn: nothing about models, accounts or setup. */
export const OUTSIDE_TURN_NO_ANSWER_MESSAGE = "This chat can't be answered right now.";

/**
 * Whether a turn's failure includes a model that runs as a program here refused for that turn
 * (`agents/cli-owner-turn.ts`, which throws with `OUTSIDE_TURN_NO_ANSWER_MESSAGE`): by the error's message, its
 * walk's attempts, or its causes. Pure.
 */
export function failureHadCliTurnRefusal(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") {
      return current.includes(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    }
    if (typeof current !== "object") {
      return false;
    }
    const { message, attempts, cause } = current as { message?: unknown; attempts?: unknown; cause?: unknown };
    if (typeof message === "string" && message.includes(OUTSIDE_TURN_NO_ANSWER_MESSAGE)) {
      return true;
    }
    if (
      Array.isArray(attempts) &&
      attempts.some(
        (attempt) =>
          typeof (attempt as { error?: unknown })?.error === "string" &&
          (attempt as { error: string }).error.includes(OUTSIDE_TURN_NO_ANSWER_MESSAGE),
      )
    ) {
      return true;
    }
    current = cause;
  }
  return false;
}
