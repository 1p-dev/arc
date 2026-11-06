// The compactor. It only compacts.
//
// Text in, a summary out. It knows nothing about the transcript, the cut point,
// the retained trail, markers, citations, persistence, the status lifecycle or
// the session -- and, since it no longer has to size anything, nothing about
// models or tokenisers either. Every one of those lives in the code around it.
// Mixing them is why the current compaction path is hard to reason about, and
// separating them is most of the value here.
//
// It is HANDED its instruction text; it does not compose it.
//
// TRY WHOLE FIRST, DIVIDE ONLY ON REFUSAL. This is the shape the operator
// specified on 2026-08-05, and it overrides the "divide by calculation" sketch
// in plan 12. Two reasons it wins:
//
//   - A compactor request carries no base prompt, no tools and no skills, so the
//     history that just overflowed an agent turn normally fits a compactor turn
//     with room to spare. Dividing up front would chunk work that never needed
//     chunking.
//   - The plan assumed probing costs round trips. It does not: the carrier
//     preflights against its own budget and rejects an oversized request
//     LOCALLY, without calling the provider. So a refused attempt is free, and
//     halving converges in a handful of them.
//
// One pass over everything also produces a better summary than a divided run,
// because nothing has to survive being rewritten. Chunking is the fallback, not
// the mechanism -- and when it happens the pieces are CONCATENATED, never
// re-summarised. See summariseSource for what a combine pass cost us.
//
// Design: private-repo/1p/plans/compaction/sections/05-the-compactor.md.

/**
 * Separates concatenated pieces of a divided summary.
 *
 * Each piece is a self-contained summary of consecutive older history, so the
 * seam is labelled rather than hidden: a continuing model reading repeated
 * headings should see sequential parts, not contradictions.
 */
const SUMMARY_PIECE_SEPARATOR = "\n\n---\n\n";

export type SummariseCall = (request: {
  instructions: string;
  text: string;
  maxOutputTokens: number;
  signal: AbortSignal;
}) => Promise<string>;

export type SummariseResult = {
  summary: string;
  /** Provider attempts made, including refused ones. */
  passes: number;
  /** Pieces the source ended up divided into. 1 means it fitted whole. */
  chunks: number;
  /** Characters of the returned summary. The caller owns token conversion. */
  summaryChars: number;
};

export type SummariseParams = {
  /**
   * Indivisible source units, oldest first.
   *
   * The caller decides what a unit is -- in compaction it is a complete turn.
   * This module never splits one, which is how turn atomicity survives without
   * this module knowing what a turn is.
   */
  source: readonly string[];
  /** Instruction text for a whole-source or per-chunk summary. */
  instructions: string;
  /** Soft target for the answer, passed through as the output allowance. */
  targetTokens: number;
  /**
   * Recognises a refusal that dividing this source could clear.
   *
   * Supplied by the caller because the error type belongs to whatever sends the
   * request, and this module deliberately knows nothing about that. Omitted
   * means never divide, so an unwired caller gets a single attempt.
   */
  isOverflow?: (error: unknown) => boolean;
  /** Notified on every refusal that causes a split, before the split happens. */
  onOverflow?: (info: { units: number; unitChars: number; reason: string }) => void;
  /**
   * Divide up front instead of attempting the whole source.
   *
   * Supplied ONLY when a hardcoded catalogue fact changed -- a different
   * tokeniser family, or a smaller context window -- so the earlier fit no
   * longer proves anything. There, and only there, an estimate earns its place,
   * and it is deliberately over-safe: `chunkChars` should sit well under what
   * the caller believes a request can carry, because we have just established
   * the estimate is untrustworthy in exactly this case.
   *
   * Over-division costs a shorter allowance per piece. Under-division costs a
   * round trip on a payload we already suspect. Absent means attempt the whole
   * thing.
   */
  conservativeChunkChars?: number;
  /**
   * The caller's own arithmetic already says the whole source cannot fit one
   * request. Set it and the FIRST attempt divides on any failure, not only on a
   * refusal we managed to classify.
   *
   * Classification is pattern-matching on provider prose, and prose varies:
   * OpenAI/Codex says "your input exceeds the context window of this model"
   * where the patterns expected "context window ... exceeded", so a 503k-token
   * source on a 372k model failed outright rather than halving. Whenever we can
   * see for ourselves that the source is over the line, an unrecognised failure
   * is far more likely to be that than anything else.
   *
   * Deliberately TOP-LEVEL ONLY. A genuine auth or billing failure then costs
   * two wasted halves and stops, because the halves are no longer the whole
   * source and fall back to needing a classified refusal. Without that bound,
   * one dead credential would fan out into hundreds of doomed requests.
   */
  sourceExceedsOneRequest?: boolean;
  signal: AbortSignal;
  call: SummariseCall;
};

/**
 * How much of a single oversized unit to keep when nothing else can be done.
 *
 * Head and tail, because a turn's beginning says what was asked and its end
 * says how it resolved; the bulk in the middle is usually one enormous tool
 * result. Deliberately a fraction rather than a token count: this runs only
 * after the provider has refused the unit alone, so the budget we thought we
 * had is exactly the thing that turned out to be wrong.
 */
const OVERSIZED_UNIT_KEEP_RATIO = 0.35;
const OVERSIZED_UNIT_MIN_KEEP_CHARS = 2_000;

/**
 * Shrink one unit the provider refused on its own.
 *
 * Returns `undefined` when there is nothing worth cutting, so the caller
 * rethrows rather than looping on a unit it cannot shrink.
 */
export function truncateOversizedUnit(unit: string): string | undefined {
  const keep = Math.max(OVERSIZED_UNIT_MIN_KEEP_CHARS, Math.floor(unit.length * OVERSIZED_UNIT_KEEP_RATIO));
  if (keep >= unit.length) {
    return undefined;
  }
  const half = Math.floor(keep / 2);
  const head = unit.slice(0, half);
  const tail = unit.slice(unit.length - half);
  const omitted = unit.length - head.length - tail.length;
  if (omitted <= 0) {
    return undefined;
  }
  return `${head}\n\n[... ${omitted} characters omitted: this turn was too large for one compaction request ...]\n\n${tail}`;
}

/** Pack units into groups no larger than `chunkChars`, never splitting one. */
function packUnits(units: readonly string[], chunkChars: number): string[][] {
  const limit = Math.max(1, Math.floor(chunkChars));
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentChars = 0;
  for (const unit of units) {
    if (current.length > 0 && currentChars + unit.length > limit) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(unit);
    currentChars += unit.length;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Summarise `source`, whatever its size.
 *
 * Attempts the whole thing in one request. If that is refused it divides and
 * summarises the pieces, then CONCATENATES them. There is no second pass that
 * re-summarises the summaries.
 *
 * That is deliberate, and it is what a combine pass cost us live on 2026-08-05:
 * the fold was handed partial summaries in place of marked-up source, so it had
 * no markers to cite and invented them -- reversed ranges, malformed shapes,
 * an entry id of "untrusted-text" -- and every divided compaction was then
 * thrown away. Concatenating keeps each piece exactly as the model wrote it,
 * in chronological order, and cannot corrupt what it does not rewrite.
 *
 * The per-piece target is the whole target divided by the number of pieces, so
 * three pieces are each asked to be a third as long and the concatenation lands
 * near the target instead of three times it. Compaction has to reduce.
 *
 * `targetTokens` is a target, never a gate: an answer that comes back long is
 * returned, because compaction must not fail on the size of its own reply.
 */
export async function summariseSource(params: SummariseParams): Promise<SummariseResult> {
  const units = params.source.filter((unit) => unit.trim().length > 0);
  const targetTokens = Math.max(1, Math.floor(params.targetTokens));

  if (units.length === 0) {
    return { summary: "", passes: 0, chunks: 0, summaryChars: 0 };
  }

  let passes = 0;
  // Products of an oversized-unit truncation. Bounds the retry to exactly one
  // attempt per unit: if the shrunk text is refused too, the refusal stands.
  const alreadyTruncated = new Set<string>();

  /**
   * Summarise these units, halving them if the request is refused.
   *
   * Terminates on its own: every level halves, and a single unit that still
   * will not fit is the one genuine impossibility here -- there is nothing left
   * to divide, so the refusal is rethrown as the authoritative answer.
   *
   * `pieceTarget` is what one piece may spend, so a chunk that has to split
   * again passes a proportionally smaller allowance down with it.
   */
  const summarise = async (chunkUnits: string[], pieceTarget: number): Promise<string[]> => {
    passes += 1;
    try {
      const text = await params.call({
        instructions: params.instructions,
        text: chunkUnits.join("\n\n"),
        maxOutputTokens: Math.max(1, Math.floor(pieceTarget)), // secret-scan-ok -- token budget
        signal: params.signal,
      });
      return [text.trim()];
    } catch (error) {
      // A refusal we recognised, or -- on the first attempt only -- any failure
      // at all when our own arithmetic already said the source was too big.
      const classified = params.isOverflow?.(error) === true;
      const oversizedFirstAttempt =
        !classified && params.sourceExceedsOneRequest === true && chunkUnits.length === units.length;
      if (!classified && !oversizedFirstAttempt) {
        throw error;
      }
      // One unit left and it still will not fit. Halving cannot help -- units
      // are whole turns and are never split -- so this used to be the end of
      // the road: a single oversized turn threw away the ENTIRE compaction,
      // every other turn included. Cut the turn down and try once more. Losing
      // part of one turn beats losing all of them, and the omission is marked
      // in the text so the checkpoint says so rather than reading as complete.
      if (chunkUnits.length < 2) {
        const only = chunkUnits[0];
        const shrunk = only === undefined ? undefined : truncateOversizedUnit(only);
        if (shrunk === undefined || alreadyTruncated.has(only)) {
          throw error;
        }
        alreadyTruncated.add(shrunk);
        params.onOverflow?.({
          units: 1,
          unitChars: only.length,
          reason: `single oversized unit truncated to ${shrunk.length} chars: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
        return summarise([shrunk], pieceTarget);
      }
      params.onOverflow?.({
        units: chunkUnits.length,
        unitChars: chunkUnits.reduce((sum, unit) => sum + unit.length, 0),
        reason: error instanceof Error ? error.message : String(error),
      });
      const midpoint = Math.floor(chunkUnits.length / 2);
      const half = pieceTarget / 2;
      return [
        ...(await summarise(chunkUnits.slice(0, midpoint), half)),
        ...(await summarise(chunkUnits.slice(midpoint), half)),
      ];
    }
  };

  // Normally ONE group holding everything: nothing divides work the provider
  // has not refused. A conservative plan appears only when a changed catalogue
  // fact means the earlier fit no longer proves anything.
  const groups = params.conservativeChunkChars ? packUnits(units, params.conservativeChunkChars) : [[...units]];

  const partials: string[] = [];
  for (const group of groups) {
    partials.push(...(await summarise(group, targetTokens / groups.length)));
  }

  const kept = partials.filter(Boolean);
  const summary = kept.length > 1 ? kept.join(SUMMARY_PIECE_SEPARATOR) : (kept[0] ?? "");
  return { summary, passes, chunks: kept.length, summaryChars: summary.length };
}
