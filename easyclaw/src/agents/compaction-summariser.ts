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
// One pass over everything also produces a better summary than a map-reduce
// over slices, because nothing has to survive a lossy combine. Chunking is the
// fallback, not the mechanism.
//
// Design: planning/compaction/12-self-sizing-compactor.md.

/** Stops a pathological source from producing unbounded partials. */
const MAX_PARTIALS = 32;

export type SummariseCall = (request: {
  instructions: string;
  text: string;
  maxOutputTokens: number;
  signal: AbortSignal;
}) => Promise<string>;

export type SummariseResult = {
  summary: string;
  /** Provider attempts made, including refused ones and the final combine. */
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
  /** Instruction text for combining partial summaries. Defaults to `instructions`. */
  combineInstructions?: string;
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
   * Over-division costs a combine pass. Under-division costs a round trip on a
   * payload we already suspect. Absent means attempt the whole thing.
   */
  conservativeChunkChars?: number;
  signal: AbortSignal;
  call: SummariseCall;
};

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
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Summarise `source`, whatever its size.
 *
 * Attempts the whole thing in one request. Only if that is refused does it
 * halve and try again, recursively, then combine whatever partials came back
 * into the single summary that survives. Partials are internal and never leave
 * this function -- what the two-artefact rule forbids is a second PERSISTED
 * artefact beside the checkpoint, not an internal reduce.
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

  /**
   * Summarise these units, halving them if the request is refused.
   *
   * Terminates on its own: every level halves, and a single unit that still
   * will not fit is the one genuine impossibility here -- there is nothing left
   * to divide, so the refusal is rethrown as the authoritative answer.
   *
   * Returns partials rather than a joined string, so a source that had to split
   * contributes several and the combine below still folds everything into one
   * summary. Joining here would smuggle two checkpoints out as one.
   */
  const summarise = async (chunkUnits: string[]): Promise<string[]> => {
    passes += 1;
    try {
      const text = await params.call({
        instructions: params.instructions,
        text: chunkUnits.join("\n\n"),
        maxOutputTokens: targetTokens, // secret-scan-ok -- token budget
        signal: params.signal,
      });
      return [text.trim()];
    } catch (error) {
      if (!params.isOverflow?.(error) || chunkUnits.length < 2) throw error;
      params.onOverflow?.({
        units: chunkUnits.length,
        unitChars: chunkUnits.reduce((sum, unit) => sum + unit.length, 0),
        reason: error instanceof Error ? error.message : String(error),
      });
      const midpoint = Math.floor(chunkUnits.length / 2);
      return [
        ...(await summarise(chunkUnits.slice(0, midpoint))),
        ...(await summarise(chunkUnits.slice(midpoint))),
      ];
    }
  };

  // Normally ONE group holding everything: nothing divides work the provider
  // has not refused. A conservative plan appears only when a changed catalogue
  // fact means the earlier fit no longer proves anything.
  const groups = params.conservativeChunkChars
    ? packUnits(units, params.conservativeChunkChars)
    : [[...units]];

  const partials: string[] = [];
  for (const group of groups) {
    partials.push(...(await summarise(group)));
  }
  const finish = (summary: string): SummariseResult => ({
    summary,
    passes,
    chunks: partials.length,
    summaryChars: summary.length,
  });

  if (partials.length === 1) return finish(partials[0] ?? "");
  if (partials.length > MAX_PARTIALS) {
    throw new Error(
      `Compactor produced ${partials.length} partials, above the ${MAX_PARTIALS} bound.`,
    );
  }

  // Reduce: one final summary from the partials.
  passes += 1;
  const combined = partials.join("\n\n");
  try {
    const summary = await params.call({
      instructions: params.combineInstructions ?? params.instructions,
      text: combined,
      maxOutputTokens: targetTokens, // secret-scan-ok -- token budget
      signal: params.signal,
    });
    return finish(summary.trim());
  } catch (error) {
    if (!params.isOverflow?.(error)) throw error;
    // Partials that will not fit one combine request are handed back joined.
    // Halving here would produce two summaries rather than one, and a long
    // summary is a diagnostic warning where an absent one loses the
    // conversation.
    return finish(combined);
  }
}
