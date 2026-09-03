/**
 * The one name and the one sentence for "Fold cannot embed right now".
 *
 * Fold 0.5.52 (its issue #39) stopped answering a search with a bare 500
 * during an embedding-provider outage and started answering
 * `503 {"error":{"code":"EMBEDDING_UNAVAILABLE", ...}}`, precisely so that a
 * caller can tell a transient dependency failure from a broken index. Every
 * Fold search path in this runtime raises this error for that answer and
 * prints this sentence, each in its own voice.
 *
 * This module deliberately imports NOTHING. The consumers that name the
 * condition are the context_search fan-out and the sandbox search tool, and
 * neither of them should grow an HTTP client in its import graph in order to
 * print one sentence. `FoldClient` is the only place that recognises the wire
 * shape; everything else recognises the name.
 */

/** Fold's error code for the condition, on the 503 body. */
export const FOLD_EMBEDDING_UNAVAILABLE_CODE = "EMBEDDING_UNAVAILABLE";

/** What every surface says. One sentence, no HTTP in it, and it names the
 *  recovery: Fold resumes by itself when the provider comes back. */
export const FOLD_EMBEDDING_UNAVAILABLE_MESSAGE = "Fold's embedding provider is unavailable; retry later";

export class FoldEmbeddingUnavailableError extends Error {
  /** Fold's own words, kept for a log line. Never for an agent-visible
   *  message: it carries provider names and quota text. */
  readonly detail: string | null;

  constructor(detail?: string | null) {
    super(FOLD_EMBEDDING_UNAVAILABLE_MESSAGE);
    this.name = "FoldEmbeddingUnavailableError";
    this.detail = detail?.trim() ? detail.trim() : null;
  }
}

/**
 * Classify by NAME, not by `instanceof`. The context_search fan-out already
 * does this for its gate errors because an error can cross a bundle copy of
 * its own class, and this one travels the same path.
 */
export function isFoldEmbeddingUnavailableError(error: unknown): boolean {
  return (error as { name?: unknown } | null | undefined)?.name === "FoldEmbeddingUnavailableError";
}
