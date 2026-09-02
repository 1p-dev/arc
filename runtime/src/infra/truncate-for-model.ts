/**
 * Truncating text a model will read, and saying so.
 *
 * Operator rule: **if it is truncated, make sure there is a "this was
 * truncated" message.** A reader that cannot tell text was removed will act on
 * a partial as though it were whole — and a bare ellipsis is not enough,
 * because it reads as the end of a short passage rather than as a cut.
 *
 * And its corollary, also the operator's: *"if the message with the truncation
 * explanation is longer than the text would have been, then just let the text
 * through."* A marker that costs more than the text it replaces is not a saving,
 * it is a second copy of the problem. See {@link truncateForModel}.
 *
 * The marker is one line so it is safe everywhere these sites put it — a prose
 * block, a table cell, a JSON string field, a one-line error. Embedding a
 * newline would break the last three.
 */

export type TruncateForModelOptions = {
  /**
   * What is being cut, for the sentence: "This **excerpt** is truncated…".
   * Defaults to "text". Use the reader's word for the thing, not the variable's.
   */
  what?: string;
  /**
   * How to obtain the whole thing, when it is obtainable. This is the
   * difference between a reader that knows it holds a partial and one that can
   * do something about it, so name the tool and its argument rather than "the
   * file".
   */
  howToGetTheRest?: string;
  /**
   * Length at which truncation starts, when it differs from the cut.
   *
   * Some callers cut shorter than they test (`tools-load.ts` cuts at 137 but
   * only past 140, so the old ellipsis landed it back on 140). Passing `when`
   * preserves that exactly; without it, anything longer than the cut is
   * truncated, which is the ordinary case.
   */
  when?: number;
};

/**
 * Clip `text` to `limit` and say so — unless saying so would cost more than it
 * saves.
 *
 * Returns the input unchanged when it already fits, and also when the clip plus
 * the marker would not be shorter than the original. That second case is not an
 * edge: a 60-character cut carries a ~70-character sentence, so for anything
 * under roughly twice the limit the honest answer is to send the whole thing.
 */
export function truncateForModel(
  text: string,
  limit: number,
  options?: TruncateForModelOptions,
): string {
  if (text.length <= (options?.when ?? limit)) {
    return text;
  }

  const what = options?.what?.trim() || "text";
  const rest = options?.howToGetTheRest?.trim();
  // Two sentences, deliberately. The first is the wording the already-fixed
  // sites shipped with and their tests assert verbatim; keeping it whole means
  // routing them through this helper changes no assertion. The second carries
  // the original length, which is what tells a reader HOW MUCH it is missing.
  const marker =
    `… This ${what} is truncated at ${limit} characters. ` +
    `The original is ${text.length}.` +
    (rest ? ` ${rest}` : "");

  const truncated = `${text.slice(0, limit)}${marker}`;
  // The operator's rule: a marker that makes the result longer than the text it
  // replaced has bought nothing, so let the text through instead.
  return truncated.length < text.length ? truncated : text;
}
