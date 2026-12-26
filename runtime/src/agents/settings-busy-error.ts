/**
 * A run refused because Arc's own database stayed locked past the retries, so the agent's settings could not be read
 * (`harness-permissions/arc-execution.ts`). No model was asked and no account is at fault. The code says whether the
 * caller knew that nothing of the turn had started: only then may the chat say so.
 */
const BUSY_BEFORE_START_CODE = "agent_settings_busy_before_start";
const BUSY_CODE = "agent_settings_busy";

const isBusyCode = (code: string | undefined): boolean => code === BUSY_BEFORE_START_CODE || code === BUSY_CODE;

/** Names no agent: a failure's words are read for its reason, and an agent called "billing" would make it a bill. */
export function settingsBusyError(nothingStarted: boolean): Error & { code: string } {
  return Object.assign(new Error("Arc's database was busy, so this agent's settings could not be read."), {
    code: nothingStarted ? BUSY_BEFORE_START_CODE : BUSY_CODE,
  });
}

/** What a card says of a turn that ended after some of its work may have been done: sent again, it could be done twice. */
export const TURN_STOPPED_PARTWAY =
  "This turn stopped before it finished. Check what's already done before you try again.";

/** The chat's words, as a title and what follows it, when a busy database is what the last model to run ended on. */
export function settingsBusyWords(
  attempts: ReadonlyArray<{ code?: string; dispatched?: true }>,
): { title: string; message: string } | undefined {
  // A model passed over before it ran (a cooldown, say) neither ended the turn nor started anything.
  const ran = attempts.filter((attempt) => attempt.dispatched || isBusyCode(attempt.code));
  if (!isBusyCode(ran.at(-1)?.code)) {
    return undefined;
  }
  return {
    title: "Arc's database was busy, so this agent's settings couldn't be read",
    // An attempt that ended any other way may have done part of the work.
    message: ran.every((attempt) => attempt.code === BUSY_BEFORE_START_CODE)
      ? "Nothing was started. Send your message again."
      : TURN_STOPPED_PARTWAY,
  };
}
