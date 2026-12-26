import { cleanTagLabel } from "../../sessions/session-label.js";

/**
 * Clean a signed-in person's stored username for text or tool payloads that
 * reach a model:
 * - Take only the part before "@" so an email domain never goes to a provider.
 *   A username without "@" is kept whole; a leading "@" yields no name.
 * - Strip angle/square brackets, control characters and invisible formatters
 *   (`cleanTagLabel`), capping at 80 characters on one line.
 */
export function sanitizeAnswerPersonForModel(rawName: string | undefined): string | undefined {
  const trimmed = rawName?.trim() ?? "";
  if (!trimmed) {
    return undefined;
  }
  const at = trimmed.indexOf("@");
  const beforeAt = at >= 0 ? trimmed.slice(0, at) : trimmed;
  const cleaned = cleanTagLabel(beforeAt.replace(/[<>[\]]+/g, " "));
  return cleaned || undefined;
}

/**
 * Quote a cleaned person name for model prose, matching `quoteSessionName`'s
 * JSON-quoted single-line format without pulling the session-subtree graph
 * into the operator-channel plugin seam. Keeps the name from breaking the line,
 * reading as an instruction, or reading as unquoted "The operator".
 */
export function quoteAnswerPersonForModel(rawName: string | undefined): string | undefined {
  const cleaned = sanitizeAnswerPersonForModel(rawName);
  return cleaned ? JSON.stringify(cleaned) : undefined;
}
