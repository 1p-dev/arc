/**
 * The transcript mark for a user message that was appended WITHOUT starting a
 * run (`chat.appendMessage` with `startTurn=false`).
 *
 * Why it exists. The streaming voice recorder sends each captured chunk as its
 * own append-only `chat.appendMessage` and starts the run only on the final
 * chunk (see `engram/concepts/projects/audio-recording.md`). Between the first
 * chunk and that run the session leaf is a run of unanswered user messages,
 * which is exactly the shape `closeInterruptedTurnIfNeeded` reads as "the
 * previous run died before it replied". On 2026-09-15 that misread split a
 * customer's dictated sentence three times in one conversation with an
 * assistant "[Response interrupted ...]" notice; no run had died, because
 * those chunks were never a run's input.
 *
 * A message carrying this mark is therefore never a dangling turn: nothing
 * ever promised to answer it. It is pending user content that the NEXT run
 * reads as context. The closer walks past it the same way it walks past
 * forwarded system entries (`playerOneSystem`), and for the same reason -- both
 * are user-role rows that legitimately sit on the chain between turns.
 *
 * The `openclaw` prefix is the on-disk transcript-metadata vocabulary
 * (`playerOneSystem`, `playerOneTurn`, `playerOneDisplay`, `playerOneAbort`);
 * a sibling field on the same row follows it rather than the newer `easy`
 * spelling used for module paths.
 */

/** Field name on the persisted transcript message. */
export const APPENDED_WITHOUT_RUN_FIELD = "playerOneAppendedWithoutRun";

/**
 * True when `message` is a transcript row appended without starting a run.
 * Takes `unknown` because callers read it back off persisted JSONL entries.
 */
export function isAppendedWithoutRunMessage(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  return (message as Record<string, unknown>)[APPENDED_WITHOUT_RUN_FIELD] === true;
}
