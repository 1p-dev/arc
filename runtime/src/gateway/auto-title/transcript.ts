/**
 * The head of a chat's transcript, and nothing more of it.
 *
 * A title summarizes how a conversation opened, so it is answerable from the
 * first few rows. That matters more than it sounds: this runs at the end of
 * every eligible run, and a reader whose cost grows with the transcript is
 * exactly the shape `scripts/check-turn-path-whole-reads.mjs` exists to refuse
 * -- four of those shipped between 0.3.193 and 0.3.204 and every one was found
 * by a person driving load at a tenant. The limits below are the whole cost of
 * this read, on a one-megabyte chat and on a ninety-megabyte one alike.
 */

import { readTranscriptHeadLinesOffLoop } from "../../sessions/transcript-line-stream.js";
import { type AutoTitleMessage, toAutoTitleMessage } from "./conversation.js";

/**
 * How many transcript rows the titler reads.
 *
 * Two hundred rows covers the opening turns of a chat with room for the tool
 * calls and system entries that sit between them. A chat whose first hundred
 * words of prose arrive later than that is simply not titled from here, which
 * is the right trade: the alternative is a read with no ceiling.
 */
export const AUTO_TITLE_HEAD_LINES = 200;
/** And a byte ceiling, because one row can be a large tool result. */
export const AUTO_TITLE_HEAD_BYTES = 512 * 1024;

/**
 * Read the opening messages of a chat, in order, skipping everything that is
 * not conversation. A transcript that cannot be read at all yields an empty
 * list, which the caller reads as "nothing to title from yet".
 */
export async function readAutoTitleMessages(transcriptPath: string): Promise<AutoTitleMessage[]> {
  const messages: AutoTitleMessage[] = [];
  try {
    await readTranscriptHeadLinesOffLoop(
      transcriptPath,
      { maxLines: AUTO_TITLE_HEAD_LINES, maxBytes: AUTO_TITLE_HEAD_BYTES },
      (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        let parsed: { message?: unknown };
        try {
          parsed = JSON.parse(trimmed) as { message?: unknown };
        } catch {
          // A malformed row is one row, not a reason to give up on the chat.
          return;
        }
        if (!parsed?.message) {
          return;
        }
        const message = toAutoTitleMessage(parsed.message);
        if (message) {
          messages.push(message);
        }
      },
    );
  } catch {
    return [];
  }
  return messages;
}
