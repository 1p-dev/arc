// The compactor. It only compacts.
//
// Text and a model in, a summary out. It knows nothing about the transcript,
// the cut point, the retained trail, markers, citations, persistence, the
// status lifecycle or the session. Every one of those lives in the code around
// it. Mixing them is why the current compaction path is hard to reason about,
// and separating them is most of the value here.
//
// It is HANDED its instruction text; it does not compose it. Prompt
// preparation is a separate module, built after this one, so the mechanics can
// be settled against trivial fixed instructions with nothing to reconcile.
//
// The one thing it insists on: it measures its own work, in the tokens of the
// model it is about to call, and accepts no token count from any caller. Two
// independent calculations of one quantity is what made a live thread
// permanently uncompactable on 2026-08-05 -- the caller offered a prefix sized
// in one model's tokens, the compactor judged it against a budget in another's,
// refused a job it could have done, and had no way to learn otherwise.
//
// Design: planning/compaction/12-self-sizing-compactor.md.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { curatedTokenizerFamily } from "../catalog/curated-models.js";
import { charsPerTokenForFamily } from "../sessions/tokenizer-calibration.js";

/** Reserve for framing the model adds that our character count cannot see. */
const REQUEST_HEADROOM_TOKENS = 1_000;

/**
 * Fraction of a pass budget actually used when slicing.
 *
 * The ratio is an estimate over provisional seeds, so a slice filled to the
 * last token will occasionally overshoot and cost a rejection round trip.
 * Ten percent back is cheap insurance.
 */
const SLICE_FILL = 0.9;

/** Stops a pathological ratio or a tiny window from producing endless passes. */
const MAX_CHUNKS = 32;

export type SummariseCall = (request: {
  instructions: string;
  text: string;
  maxOutputTokens: number;
  signal: AbortSignal;
}) => Promise<string>;

export class SourceUnitTooLargeError extends Error {
  readonly unitIndex: number;
  readonly unitTokens: number;
  readonly budgetTokens: number;
  constructor(params: { unitIndex: number; unitTokens: number; budgetTokens: number }) {
    super(
      `Source unit ${params.unitIndex} needs ${params.unitTokens} tokens; ` +
        `one request can carry ${params.budgetTokens}.`,
    );
    this.name = "SourceUnitTooLargeError";
    this.unitIndex = params.unitIndex;
    this.unitTokens = params.unitTokens; // secret-scan-ok -- token count
    this.budgetTokens = params.budgetTokens; // secret-scan-ok -- token count
  }
}

export type SummariseResult = {
  summary: string;
  /** Provider calls made, including the final combine. */
  passes: number;
  /** Chunks the source was divided into. 1 means it fitted whole. */
  chunks: number;
  /** Estimated tokens of the returned summary. */
  summaryTokens: number;
  /** True when the summary came back longer than the target. Never a failure. */
  overTarget: boolean;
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
  model: NonNullable<ExtensionContext["model"]>;
  /** Instruction text for a single-chunk or per-chunk summary. */
  instructions: string;
  /** Instruction text for combining partial summaries. Defaults to `instructions`. */
  combineInstructions?: string;
  /** Soft target for the summary. Tried for, never enforced. */
  targetTokens: number;
  /** Per-request characters the caller adds beyond instructions and source. */
  fixedOverheadChars?: number;
  /** Overrides `model.contextWindow` when the caller resolved a window itself. */
  contextWindowTokens?: number;
  /**
   * Recognises a provider refusal that halving this chunk could clear.
   *
   * Supplied by the caller because the error type belongs to whatever sends the
   * request, and this module deliberately knows nothing about that. Omitted
   * means never halve, so an unwired caller behaves exactly as before.
   */
  isOverflow?: (error: unknown) => boolean;
  /**
   * Notified whenever a provider refusal forces a chunk to be halved.
   *
   * A silent halving is an invisible cost and an invisible signal: it means the
   * calibrated ratio over-filled, which is exactly what the calibration table
   * wants to know about. Reported rather than logged here so this module keeps
   * no logger of its own.
   */
  onOverflow?: (info: { units: number; unitChars: number; reason: string }) => void;
  /**
   * Notified once, with the division worked out before the first call.
   *
   * The whole point of dividing by calculation is that the cost is knowable up
   * front; reporting it is what makes that visible rather than merely true.
   */
  onPlan?: (info: { units: number; chunks: number; passBudgetTokens: number }) => void;
  signal: AbortSignal;
  call: SummariseCall;
};

/** Characters per token for the model about to be called. */
export function summariserCharsPerToken(model: NonNullable<ExtensionContext["model"]>): number {
  const provider = model.provider;
  const id = model.id;
  return charsPerTokenForFamily(provider && id ? curatedTokenizerFamily(provider, id) : "");
}

/**
 * Tokens one request can carry as source, after the instructions, the answer we
 * are about to ask for, and framing we cannot measure.
 */
export function resolvePassBudgetTokens(params: {
  model: NonNullable<ExtensionContext["model"]>;
  instructionsChars: number;
  targetTokens: number;
  /**
   * Characters the caller will add to every request that are not the
   * instructions and not the source -- an envelope, a previous summary, a
   * retained trail.
   *
   * This exists because the thing that actually sends the request counts them
   * as fixed input. Leaving them out here would size chunks against a budget
   * the carrier does not have, and every pass would be rejected before it left
   * the machine. Note it is CHARACTERS, not tokens: this module still measures.
   */
  fixedOverheadChars?: number;
  /** Overrides `model.contextWindow` when the caller resolved a window itself. */
  contextWindowTokens?: number;
}): number {
  const charsPerToken = summariserCharsPerToken(params.model); // secret-scan-ok -- token count
  const window = Math.max(
    1,
    Math.floor(params.contextWindowTokens ?? params.model.contextWindow ?? 0),
  );
  const fixedChars = params.instructionsChars + Math.max(0, params.fixedOverheadChars ?? 0);
  const instructionTokens = Math.ceil(fixedChars / charsPerToken); // secret-scan-ok -- token count
  const budget =
    window - instructionTokens - Math.max(0, params.targetTokens) - REQUEST_HEADROOM_TOKENS;
  return Math.max(0, budget);
}

/**
 * Group units into the fewest chunks that each fit the budget.
 *
 * The chunk COUNT is worked out up front from the exchange rate rather than
 * discovered by failing a request, so the number of provider calls is known
 * before the first one and nothing is learned the expensive way. Units are then
 * packed in order, never split, and a chunk closes as soon as the next unit
 * would cross the fill line.
 *
 * Throws when a single unit cannot fit a request at all. That is the one
 * genuine impossibility here: everything else is arithmetic this module can
 * redo.
 */
export function planChunks(params: {
  source: readonly string[];
  charsPerToken: number;
  passBudgetTokens: number;
}): string[][] {
  const { source, charsPerToken } = params;
  const budget = Math.max(1, Math.floor(params.passBudgetTokens * SLICE_FILL));
  const tokensOf = (text: string) => Math.max(1, Math.ceil(text.length / charsPerToken));

  for (const [index, unit] of source.entries()) {
    const unitTokens = tokensOf(unit); // secret-scan-ok -- token count
    if (unitTokens > params.passBudgetTokens) {
      throw new SourceUnitTooLargeError({
        unitIndex: index,
        unitTokens,
        budgetTokens: params.passBudgetTokens, // secret-scan-ok -- token count
      });
    }
  }

  const chunks: string[][] = [];
  let current: string[] = [];
  let currentTokens = 0;
  for (const unit of source) {
    const unitTokens = tokensOf(unit); // secret-scan-ok -- token count
    if (current.length > 0 && currentTokens + unitTokens > budget) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(unit);
    currentTokens += unitTokens;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Summarise `source`, whatever its size.
 *
 * Fits in one request: one call. Does not: chunk by calculation, summarise each
 * chunk, then combine the partials into one final summary. Partials are
 * internal and never leave this function -- what the two-artefact rule forbids
 * is a second PERSISTED artefact beside the checkpoint, not an internal reduce.
 *
 * `targetTokens` is a target. An oversized answer is returned with `overTarget`
 * set, never rejected: compaction must not fail because its own summary came
 * back long.
 */
export async function summariseSource(params: SummariseParams): Promise<SummariseResult> {
  const units = params.source.filter((unit) => unit.trim().length > 0);
  const charsPerToken = summariserCharsPerToken(params.model); // secret-scan-ok -- token count
  const targetTokens = Math.max(1, Math.floor(params.targetTokens));
  const tokensOf = (text: string) => Math.max(1, Math.ceil(text.length / charsPerToken));

  if (units.length === 0) {
    return { summary: "", passes: 0, chunks: 0, summaryTokens: 0, overTarget: false };
  }

  const passBudgetTokens = resolvePassBudgetTokens({ // secret-scan-ok -- token count
    // secret-scan-ok -- token count
    model: params.model,
    instructionsChars: params.instructions.length,
    targetTokens, // secret-scan-ok -- token target
    fixedOverheadChars: params.fixedOverheadChars,
    contextWindowTokens: params.contextWindowTokens, // secret-scan-ok -- token budget
  });
  const chunks = planChunks({ source: units, charsPerToken, passBudgetTokens });
  params.onPlan?.({
    units: units.length,
    chunks: chunks.length,
    passBudgetTokens, // secret-scan-ok -- token budget
  });
  if (chunks.length > MAX_CHUNKS) {
    throw new SourceUnitTooLargeError({
      unitIndex: -1,
      unitTokens: tokensOf(units.join("\n\n")), // secret-scan-ok -- token count
      budgetTokens: passBudgetTokens * MAX_CHUNKS, // secret-scan-ok -- token count
    });
  }

  let passes = 0;
  const finish = (summary: string, pieces: number): SummariseResult => {
    const summaryTokens = summary ? tokensOf(summary) : 0;
    return {
      summary,
      passes,
      chunks: pieces,
      summaryTokens,
      overTarget: summaryTokens > targetTokens,
    };
  };

  /**
   * Summarise one chunk, halving it if the provider refuses.
   *
   * The exchange rate decides the division; the provider only ever corrects one
   * that was already close, so this is the fallback and not the mechanism. It
   * terminates on its own: each level halves, and a chunk of one unit that
   * still will not fit is the single genuine impossibility here.
   *
   * Returns the partials it produced, so a chunk that had to split contributes
   * several and the combine pass below still folds everything into one summary.
   * Returning a joined string instead would smuggle two checkpoints out as one.
   */
  const summariseChunk = async (chunkUnits: string[]): Promise<string[]> => {
    passes += 1;
    try {
      const text = await params.call({
        instructions: params.instructions,
        text: chunkUnits.join("\n\n"),
        maxOutputTokens: targetTokens, // secret-scan-ok -- token count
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
        ...(await summariseChunk(chunkUnits.slice(0, midpoint))),
        ...(await summariseChunk(chunkUnits.slice(midpoint))),
      ];
    }
  };

  // Map: partials per chunk. Each gets the full target so a chunk is never
  // starved -- the combine pass is what brings the total back to target.
  const partials: string[] = [];
  for (const chunk of chunks) {
    partials.push(...(await summariseChunk(chunk)));
  }

  if (partials.length === 1) {
    return finish(partials[0] ?? "", 1);
  }

  // Reduce: one final summary. If the partials somehow do not fit a request,
  // hand them back joined rather than failing -- a long summary is a diagnostic
  // warning, an absent one loses the conversation.
  const combined = partials.join("\n\n");
  if (tokensOf(combined) > passBudgetTokens) {
    return finish(combined, partials.length);
  }
  passes += 1;
  const summary = await params.call({
    instructions: params.combineInstructions ?? params.instructions,
    text: combined,
    maxOutputTokens: targetTokens, // secret-scan-ok -- token count
    signal: params.signal,
  });
  return finish(summary.trim(), partials.length);
}
