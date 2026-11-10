/**
 * Files pinned to a session (`session-pins.ts`, the `pins` tool, and
 * `teammate` start). The runtime reads them fresh and hands their full text to
 * the model before the session's first model call and again after each
 * compaction, as a typed transcript entry
 * (`agents/pi-embedded-runner/run/attach-pinned-files.ts`), never in the
 * system prompt.
 *
 * This module is the boundary: what a pin may look like before anything is
 * read. A pin is a plain path relative to the session's workspace, written the
 * same way on every host. Nothing is decoded, expanded or resolved here, so a
 * name either passes as written or is refused with the reason; the read
 * (`pinned-file-read.ts`) still confines it to the workspace on disk.
 *
 * A file changes by editing it and telling the session; the next delivery
 * after a compaction reads it again.
 */

/** Files and texts pinned to one session together (operator, 2026-11-10: "make it 20"). */
export const MAX_PINS = 20;
/**
 * The one hard bound on size, and it protects the process, not the context:
 * a pinned file or text past it is never read into memory. The same bound
 * the Memory Space readers keep, for the same reason: a sparse file costs an
 * agent no disk and held the event loop for over a second
 * (`knowledge/memory-space-safe-read.ts`). How much the pins take of a
 * context window is a warning, never a refusal (`session-pins.ts`).
 */
export const MAX_PIN_BYTES = 1024 * 1024;
const MAX_PINNED_PATH_LENGTH = 512;

/** Characters Windows reserves in a name; `:` also opens an NTFS stream (`.env::$DATA`). */
const RESERVED_NAME_CHARACTERS = /[<>:"|?*]/;
/**
 * Characters that hide or reorder what a name shows: line and paragraph
 * separators, bidirectional controls, and zero-width characters.
 */
const INVISIBLE_NAME_CHARACTERS = /[\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

export type PinnedFilesRead = { ok: true; value?: string[] } | { ok: false; message: string };

/**
 * Why a single pin is refused, or undefined when it is a plain workspace path.
 * The rules are lexical, so a refusal never says whether a file exists.
 */
export function pinnedPathRefusal(pin: string): string | undefined {
  if (pin.length === 0) {
    return "is empty";
  }
  if (pin.length > MAX_PINNED_PATH_LENGTH) {
    return `is longer than ${MAX_PINNED_PATH_LENGTH} characters`;
  }
  // Control characters, NUL included: never part of a file a person named.
  // oxlint-disable-next-line no-control-regex -- a control character in a pinned path is what this refuses.
  if (/[\u0000-\u001f\u007f]/.test(pin)) {
    return "contains a control character";
  }
  if (pin.includes("\\")) {
    return "contains a backslash: separate folders with /";
  }
  if (pin.startsWith("/") || /^[A-Za-z]:/.test(pin)) {
    return "is absolute: name it relative to the workspace";
  }
  if (RESERVED_NAME_CHARACTERS.test(pin)) {
    return 'contains one of < > : " | ? *';
  }
  if (INVISIBLE_NAME_CHARACTERS.test(pin)) {
    return "contains an invisible or direction-changing character";
  }
  if (pin.startsWith("~")) {
    return 'starts with "~": name it relative to the workspace';
  }
  // Nothing is decoded, so an encoded name could only mean something else to
  // whoever wrote it; "%2e%2e/" is refused rather than read as a folder.
  if (/%[0-9A-Fa-f]{2}/.test(pin)) {
    return "is percent-encoded: write the name as it is on disk";
  }
  // Compared in compatibility form too, so a full-width "．．" cannot pass as a
  // folder name and mean ".." to some later reader.
  const segments = pin.split("/");
  if (
    segments.some((segment) => [segment, segment.normalize("NFKC")].some((s) => s === "" || s === "." || s === ".."))
  ) {
    return 'has an empty, "." or ".." segment';
  }
  // Windows drops a trailing space or dot, so `.env ` and `.env.` open `.env`.
  if (segments.some((segment) => /[ .]$/.test(segment))) {
    return "has a name ending in a space or a dot";
  }
  if (segments.some(isEnvironmentFileName)) {
    return "names an environment file, which holds secrets";
  }
  return undefined;
}

/**
 * `.env` and its variants (`.env.local`), in any case and under Unicode
 * compatibility folding, so a full-width or differently cased spelling of the
 * same name is refused too. A directive never needs one, and a secret belongs
 * in the Vault. Defence in depth: the read also refuses the runtime's own
 * protected stores by their real path.
 */
function isEnvironmentFileName(segment: string): boolean {
  const folded = segment.normalize("NFKC").toLowerCase();
  return folded === ".env" || folded.startsWith(".env.");
}

/**
 * Validate a creator's `pinnedFiles` at the boundary: an array of plain
 * workspace paths, trimmed, de-duplicated in order, at most `MAX_PINS`.
 * Absent, null and empty mean no pins.
 */
export function readPinnedFiles(raw: unknown): PinnedFilesRead {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "pinnedFiles must be an array of workspace file paths" };
  }
  const pins: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, message: "pinnedFiles must contain only workspace file paths" };
    }
    const pin = item.trim();
    const refusal = pinnedPathRefusal(pin);
    if (refusal) {
      return { ok: false, message: `pinnedFiles: ${JSON.stringify(pin.slice(0, 80))} ${refusal}` };
    }
    if (!pins.includes(pin)) {
      pins.push(pin);
    }
  }
  if (pins.length > MAX_PINS) {
    return { ok: false, message: `pinnedFiles may name at most ${MAX_PINS} files` };
  }
  return pins.length > 0 ? { ok: true, value: pins } : { ok: true };
}
