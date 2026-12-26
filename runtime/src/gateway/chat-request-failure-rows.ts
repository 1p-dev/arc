import { readClientMessageId } from "../sessions/client-message-id.js";
import { readTranscriptTailSync } from "../sessions/transcript-idempotency.js";
import { readTranscriptLinesOffLoop } from "../sessions/transcript-line-stream.js";
import { readMidTurnClientMessageId } from "../sessions/transcript-records.js";

/** Which rows of a failed request its transcript already has. */
export type ChatRequestRows = { userTurn: boolean; systemError: boolean };

/** Marks in `rows` what one transcript line is of the request. Only a line that holds the key is parsed. */
function createRowMatcher(idempotencyKey: string, rows: ChatRequestRows): (line: string) => void {
  const systemErrorKey = `${idempotencyKey}:system-error`;
  // The key as a JSON line spells it.
  const keyInLine = JSON.stringify(idempotencyKey).slice(1, -1);
  return (line) => {
    if ((rows.userTurn && rows.systemError) || !line.includes(keyInLine)) {
      return;
    }
    try {
      const parsed = JSON.parse(line) as { message?: unknown };
      const message = parsed.message;
      const storedIdempotencyKey =
        message && typeof message === "object" && !Array.isArray(message)
          ? (message as { idempotencyKey?: unknown }).idempotencyKey
          : undefined;
      if (storedIdempotencyKey === systemErrorKey) {
        rows.systemError = true;
      }
      if (
        storedIdempotencyKey === idempotencyKey ||
        readClientMessageId(message) === idempotencyKey ||
        readMidTurnClientMessageId(parsed) === idempotencyKey
      ) {
        rows.userTurn = true;
      }
    } catch {
      // Ignore malformed lines while looking for an already-persisted turn.
    }
  };
}

/** The request's rows in the transcript's tail, and whether that tail is the whole file. */
export function findChatRequestRowsInTail(
  transcriptPath: string,
  idempotencyKey: string,
): ChatRequestRows & { wholeFile: boolean } {
  const rows: ChatRequestRows = { userTurn: false, systemError: false };
  try {
    const tail = readTranscriptTailSync(transcriptPath);
    tail.content.split(/\r?\n/).forEach(createRowMatcher(idempotencyKey, rows));
    return { ...rows, wholeFile: tail.wholeFile };
  } catch {
    // An unreadable transcript cannot prove that either row was persisted.
    return { ...rows, wholeFile: true };
  }
}

/**
 * The request's rows anywhere in the transcript, without holding the event loop.
 *
 * The tail answers for nearly every request. It is not proof of absence: a turn
 * can write more than the tail holds after its user row and then fail, and a
 * row missed here is the person's message written twice. So the rest is read
 * too, in pieces, unless the tail has the user row; the error row comes after
 * it, so the tail that holds the one would hold the other.
 */
export async function findChatRequestRows(transcriptPath: string, idempotencyKey: string): Promise<ChatRequestRows> {
  const { wholeFile, ...rows } = findChatRequestRowsInTail(transcriptPath, idempotencyKey);
  if (wholeFile || rows.userTurn) {
    return rows;
  }
  try {
    await readTranscriptLinesOffLoop(transcriptPath, createRowMatcher(idempotencyKey, rows));
  } catch {
    // As above: what could not be read proves nothing.
  }
  return rows;
}
