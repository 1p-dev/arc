/**
 * The transcript mark on the row that tells a person why their message to a coding harness was refused: Arc's own
 * sentence, not the harness's words. The chat goes by it to show the times in that sentence as the reader's local time;
 * a reply without the mark is never touched. The page keeps a copy of the name (`ui/src/lib/message-converter.ts`).
 *
 * The `playerOne` prefix is the on-disk transcript-metadata vocabulary (`playerOneSystem`, `playerOneScheduledTask`).
 */
export const HARNESS_REFUSAL_FIELD = "playerOneHarnessRefusal";
