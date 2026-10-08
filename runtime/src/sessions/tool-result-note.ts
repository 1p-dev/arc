/**
 * A note the runtime writes for the model about one tool result: the
 * save-the-lesson hint on a failure (`TOOL_FAILURE_INLINE_HINT`), the hint on
 * the first success after one (`TOOL_SUCCESS_AFTER_FAILURE_HINT`), or the
 * loop-breaking STOP (`getInlineLoopStop`). `assistant-images-hooks.ts` picks
 * which as the result is written to the transcript.
 *
 * The note is stored beside the result, in this field of the transcript's
 * `toolResult` message, never inside its content. The content stays the bytes
 * the tool returned, so every reader that parses a result reads it whole: the
 * chat's card mount (`uiId`), a spawn's `childSessionKey`, a teammate's reply,
 * and the card rebuild on the server. Until 2026-10-08 the note was put in
 * front of the first text block, and a JSON result after a recovered failure
 * reached all of them as a paragraph of prose followed by the JSON
 * (planning/ui-cards/lanes/ui-live.md, open item 2).
 *
 * The model reads the note where history becomes model context
 * (`sanitizeSessionHistory`): `toolResultNotesForModel` puts it in a text
 * block of its own in front of the result's blocks, the same words it used to
 * read at the head of the first block.
 */
export const TOOL_RESULT_NOTE_FIELD = "modelNote";

/** The message with the note beside its content. The content is not touched. */
export function withToolResultNote<T extends object>(message: T, note: string): T {
  return { ...message, [TOOL_RESULT_NOTE_FIELD]: note };
}

/** The note a tool result carries, or null. */
export function readToolResultNote(message: unknown): string | null {
  if (!message || typeof message !== "object") {
    return null;
  }
  const record = message as Record<string, unknown>;
  const note = record[TOOL_RESULT_NOTE_FIELD];
  return record.role === "toolResult" && typeof note === "string" && note.trim() ? note : null;
}

/**
 * The history as the model reads it: each noted tool result gets its note as
 * a text block of its own, first, and loses the field, so a second pass adds
 * nothing. Returns the same array when nothing carries a note.
 */
export function toolResultNotesForModel<T>(messages: T[]): T[] {
  let changed = false;
  const out = messages.map((message) => {
    const note = readToolResultNote(message);
    if (note === null) {
      return message;
    }
    changed = true;
    const { [TOOL_RESULT_NOTE_FIELD]: _note, ...rest } = message as Record<string, unknown>;
    const content = rest.content;
    const blocks = Array.isArray(content)
      ? content
      : typeof content === "string" && content
        ? [{ type: "text", text: content }]
        : [];
    return { ...rest, content: [{ type: "text", text: note.trimEnd() }, ...blocks] } as T;
  });
  return changed ? out : messages;
}
