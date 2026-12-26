/**
 * Reading a file that is about to be changed in part and written back.
 *
 * `toString("utf8")` turns every byte that is not UTF-8 into U+FFFD without a
 * word, so an edit of one line in a Latin-1 or binary file used to rewrite the
 * damaged bytes everywhere in it. Whatever reads a file, changes part of it and
 * writes it back decodes it here instead: a file that is not UTF-8 is refused
 * before anything is written, with the reason and the way on. Text that decodes
 * here encodes back to the same bytes, a byte-order mark included.
 *
 * Replacing a whole file does not come through here: nothing of the old file is
 * kept, so nothing of it can be damaged.
 */

export const FILE_NOT_UTF8 = "file_not_utf8";

export class FileNotUtf8Error extends Error {
  readonly code = FILE_NOT_UTF8;
  /** `TOOL_REFUSAL_ERROR_FIELD` (`agents/tools/tool-refusal.ts`), spelled out so infra does not import the agents. */
  readonly platformRefusal = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FileNotUtf8Error";
  }
}

function refusalSentence(shownPath: string): string {
  return (
    `'${shownPath}' was not edited and is unchanged: it is not valid UTF-8 text, and saving an edit would have ` +
    "replaced every byte that is not UTF-8, everywhere in the file. If it is text in another encoding, convert it " +
    "to UTF-8 first (for example with iconv, naming the encoding it is in) and edit it again. Otherwise change it " +
    "with a command that keeps its bytes."
  );
}

/** Read by its code: the plugin loader can evaluate a runtime module twice, which breaks `instanceof`. */
export function isFileNotUtf8Error(error: unknown): error is FileNotUtf8Error {
  return error instanceof Error && (error as { code?: unknown }).code === FILE_NOT_UTF8;
}

// `ignoreBOM: true` keeps a byte-order mark in the text, so it is written back.
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The text of a file about to be edited; throws `FileNotUtf8Error` when its
 * bytes are not UTF-8. `shownPath` is the file as the caller names it, never a
 * host path the caller was not given.
 */
export function decodeUtf8ForEdit(bytes: Uint8Array, shownPath: string): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch (error) {
    // Only bytes that do not decode are this refusal; a file too long for one string, say, is its own fault.
    if ((error as NodeJS.ErrnoException).code !== "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw error;
    }
    throw new FileNotUtf8Error(refusalSentence(shownPath), { cause: error });
  }
}
